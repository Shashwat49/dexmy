from __future__ import annotations

import base64
import json
import logging
import smtplib
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage
from email.utils import formataddr
from html import escape
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from sqlalchemy import or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert

from app.core.config import settings
from app.db.session import SessionLocal
from app.models.package_order import PackageOrder
from app.models.payment import Payment, PaymentStatus
from app.models.purchase_email import PurchaseEmailDelivery
from app.models.user import User
from app.models.package import PackagePlan
from app.models.teacher import Subject
from app.services.invoice_pdf import render_package_order_invoice, render_payment_invoice

logger = logging.getLogger(__name__)
MAX_ATTEMPTS = 5
BATCH_SIZE = 10
STALE_LOCK_MINUTES = 15


def enqueue_purchase_email(db, payment: Payment) -> None:
    """Create one durable email job inside the payment activation transaction."""
    statement = (
        pg_insert(PurchaseEmailDelivery)
        .values(payment_id=payment.id, status="pending", attempts=0)
        .on_conflict_do_nothing(index_elements=["payment_id"])
    )
    db.execute(statement)


def _send_purchase_email(recipient: str, subject: str, plain_text: str, html_body: str, invoice_pdf: bytes, invoice_name: str) -> None:
    sender = settings.RESEND_FROM_EMAIL.strip() or formataddr(
        (settings.SMTP_FROM_NAME, settings.SMTP_FROM_EMAIL)
    )
    if settings.RESEND_API_KEY:
        payload = json.dumps({
            "from": sender,
            "to": [recipient],
            "subject": subject,
            "text": plain_text,
            "html": html_body,
            "attachments": [{
                "filename": invoice_name,
                "content": base64.b64encode(invoice_pdf).decode("ascii"),
            }],
        }).encode("utf-8")
        request = Request(
            "https://api.resend.com/emails",
            data=payload,
            headers={
                "Authorization": f"Bearer {settings.RESEND_API_KEY}",
                "Content-Type": "application/json",
                "User-Agent": "Dexmy/1.0",
            },
            method="POST",
        )
        try:
            with urlopen(request, timeout=25) as response:
                if response.status < 200 or response.status >= 300:
                    raise RuntimeError(f"Resend returned HTTP {response.status}")
            return
        except HTTPError as exc:
            detail = exc.read(1000).decode("utf-8", errors="replace")
            logger.error("Resend purchase email rejected (HTTP %s): %s", exc.code, detail)
            raise RuntimeError(f"Resend rejected purchase email (HTTP {exc.code})") from exc
        except URLError as exc:
            raise RuntimeError("Unable to reach Resend for purchase email") from exc

    if not settings.SMTP_PASSWORD:
        raise RuntimeError("Purchase email delivery is enabled but no Resend or SMTP credentials are configured")

    message = EmailMessage()
    message["Subject"] = subject
    message["From"] = sender
    message["To"] = recipient
    message.set_content(plain_text)
    message.add_alternative(html_body, subtype="html")
    message.add_attachment(invoice_pdf, maintype="application", subtype="pdf", filename=invoice_name)

    if settings.SMTP_PORT == 465:
        with smtplib.SMTP_SSL(settings.SMTP_HOST, settings.SMTP_PORT, timeout=25) as smtp:
            smtp.login(settings.SMTP_USERNAME, settings.SMTP_PASSWORD)
            smtp.send_message(message)
    else:
        with smtplib.SMTP(settings.SMTP_HOST, settings.SMTP_PORT, timeout=25) as smtp:
            if settings.SMTP_USE_TLS:
                smtp.starttls()
            smtp.login(settings.SMTP_USERNAME, settings.SMTP_PASSWORD)
            smtp.send_message(message)


def _render_purchase_message(*, payer_name: str, student_name: str, package_name: str, class_count: int, amount: str, currency: str, payment_id: str):
    dashboard_url = f"{settings.FRONTEND_ORIGIN.rstrip('/')}/dashboard"
    greeting = escape(payer_name or "there")
    student = escape(student_name or "the student")
    package = escape(package_name or "Tutoring package")
    plain = (
        f"Hi {payer_name or 'there'},\n\n"
        "Thank you for your purchase from Dexmy. Your payment has been confirmed and your package is active.\n\n"
        f"Student: {student_name or 'the student'}\n"
        f"Package: {package_name}\nClasses: {class_count}\n"
        f"Amount paid: {currency} {amount}\nPayment reference: {payment_id}\n\n"
        "Your invoice is attached. Sign in to your Dexmy dashboard to view your learning package and contact our team to schedule classes.\n\n"
        "Team Dexmy\nLearn better. Achieve more."
    )
    html = f"""<!doctype html><html><body style="margin:0;padding:28px;background:#0B0B0C;color:#F5F5F5;font-family:Arial,Helvetica,sans-serif">
<div style="max-width:600px;margin:auto;padding:30px;background:#151518;border:1px solid #303036;border-radius:16px">
<p style="color:#D9AD48;font-weight:bold;letter-spacing:2px">DEXMY</p>
<h1 style="font-size:24px">Your package is confirmed</h1>
<p>Hi {greeting},</p>
<p style="color:#C4C4CC;line-height:1.7">Thank you for your purchase. Your payment has been confirmed and the learning package is active.</p>
<div style="padding:18px;background:#0F0F12;border-radius:12px;line-height:1.9">
<strong>{package}</strong><br>Student: {student}<br>Classes: {class_count}<br>Amount paid: {escape(currency)} {escape(amount)}<br>Payment reference: {escape(payment_id)}
</div>
<p style="color:#C4C4CC;line-height:1.7">Your invoice is attached. Sign in to your dashboard to view your package and contact the Dexmy team to schedule your classes.</p>
<p><a href="{escape(dashboard_url, quote=True)}" style="display:inline-block;padding:13px 20px;background:#D9AD48;color:#201707;text-decoration:none;border-radius:8px;font-weight:bold">Open my Dexmy dashboard</a></p>
<p style="color:#8F8F9A;font-size:12px">Team Dexmy · Learn better. Achieve more.</p>
</div></body></html>"""
    return plain, html


def process_due_purchase_emails() -> int:
    """Deliver queued purchase emails with invoice attachments and bounded retries."""
    if not settings.PURCHASE_EMAILS_ENABLED:
        return 0
    if not settings.RESEND_API_KEY and not settings.SMTP_PASSWORD:
        logger.warning("Purchase email worker is enabled but no email provider credentials are configured")
        return 0

    now = datetime.now(timezone.utc)
    stale_before = now - timedelta(minutes=STALE_LOCK_MINUTES)
    delivered = 0

    with SessionLocal() as db:
        # A worker may crash on the final allowed attempt. Close that stale
        # lease as terminal instead of retrying beyond the configured cap.
        db.execute(
            update(PurchaseEmailDelivery)
            .where(
                PurchaseEmailDelivery.status == "sending",
                PurchaseEmailDelivery.locked_at < stale_before,
                PurchaseEmailDelivery.attempts >= MAX_ATTEMPTS,
            )
            .values(status="dead", locked_at=None, last_error="Worker lease expired after maximum delivery attempts")
        )
        db.commit()
        jobs = db.execute(
            select(PurchaseEmailDelivery)
            .where(
                or_(
                    PurchaseEmailDelivery.status == "pending",
                    (PurchaseEmailDelivery.status == "failed") & (PurchaseEmailDelivery.attempts < MAX_ATTEMPTS) & (PurchaseEmailDelivery.next_attempt_at <= now),
                    (PurchaseEmailDelivery.status == "sending") & (PurchaseEmailDelivery.locked_at < stale_before) & (PurchaseEmailDelivery.attempts < MAX_ATTEMPTS),
                )
            )
            .order_by(PurchaseEmailDelivery.created_at.asc())
            .limit(BATCH_SIZE)
            .with_for_update(skip_locked=True)
        ).scalars().all()

        for job in jobs:
            job.status = "sending"
            job.attempts += 1
            job.locked_at = now
        db.commit()

        for job in jobs:
            try:
                payment = db.get(Payment, job.payment_id)
                if payment is None or payment.status != PaymentStatus.paid or payment.package_plan_id is None:
                    raise RuntimeError("Confirmed package payment is unavailable for purchase email")
                payer = db.get(User, payment.payer_id)
                student = db.get(User, payment.student_id) if payment.student_id else None
                plan = db.get(PackagePlan, payment.package_plan_id)
                if payer is None or not payer.email or plan is None:
                    raise RuntimeError("Purchase email recipient or package details are unavailable")

                if payment.package_order_id is not None:
                    package_order = db.get(PackageOrder, payment.package_order_id)
                    order_payments = db.scalars(
                        select(Payment).where(Payment.package_order_id == payment.package_order_id).order_by(Payment.created_at.asc())
                    ).all()
                    if package_order is None or package_order.status != "paid" or not order_payments:
                        raise RuntimeError("Confirmed consolidated package order is unavailable for purchase email")
                    package_lines = []
                    total_classes = 0
                    for order_payment in order_payments:
                        order_plan = db.get(PackagePlan, order_payment.package_plan_id)
                        if order_plan is None:
                            raise RuntimeError("A package in the consolidated order no longer exists")
                        count = order_payment.package_class_count or order_plan.class_count
                        total_classes += count
                        package_lines.append({
                            "label": f"{order_plan.name} · {(db.get(Subject, order_payment.selected_subject_id).name if order_payment.selected_subject_id and db.get(Subject, order_payment.selected_subject_id) else 'Subject')}",
                            "class_count": count,
                        })
                    invoice_pdf = render_package_order_invoice(
                        package_order,
                        order_payments,
                        payer_name=payer.full_name,
                        student_name=student.full_name if student else None,
                        package_lines=package_lines,
                    )
                    email_package_name = f"{len(order_payments)} learning packages"
                    email_class_count = total_classes
                    email_amount = str(package_order.amount)
                    email_currency = package_order.currency
                    email_reference = str(package_order.id)
                    invoice_name = f"dexmy-invoice-order-{package_order.id}.pdf"
                else:
                    invoice_pdf = render_payment_invoice(
                        payment,
                        payer_name=payer.full_name,
                        student_name=student.full_name if student else None,
                    )
                    email_package_name = plan.name
                    email_class_count = payment.package_class_count or plan.class_count
                    email_amount = str(payment.amount)
                    email_currency = payment.currency
                    email_reference = str(payment.id)
                    invoice_name = f"dexmy-invoice-{payment.id}.pdf"
                plain, html = _render_purchase_message(
                    payer_name=payer.full_name,
                    student_name=student.full_name if student else "the student",
                    package_name=email_package_name,
                    class_count=email_class_count,
                    amount=email_amount,
                    currency=email_currency,
                    payment_id=email_reference,
                )
                _send_purchase_email(
                    payer.email,
                    "Your Dexmy package purchase is confirmed",
                    plain,
                    html,
                    invoice_pdf,
                    invoice_name,
                )
                job.status = "sent"
                job.sent_at = datetime.now(timezone.utc)
                job.last_error = None
                job.locked_at = None
                db.commit()
                delivered += 1
            except Exception as exc:
                db.rollback()
                job = db.get(PurchaseEmailDelivery, job.id)
                if job is not None:
                    job.status = "dead" if job.attempts >= MAX_ATTEMPTS else "failed"
                    job.next_attempt_at = datetime.now(timezone.utc) + timedelta(minutes=min(360, 5 * (2 ** max(0, job.attempts - 1))))
                    job.last_error = str(exc)[:1000]
                    job.locked_at = None
                    db.commit()
                logger.exception("Purchase email delivery failed for payment %s", job.payment_id if job else "unknown")

    return delivered
