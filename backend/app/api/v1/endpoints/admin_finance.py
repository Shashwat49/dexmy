import uuid

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.dependencies import require_permission
from app.db.session import get_db
from app.models.admin import AdminAuditLog
from app.models.package import PackagePlan
from app.models.payment import Payment, PaymentStatus
from app.models.purchase_email import PurchaseEmailDelivery
from app.models.payout import TeacherPayout
from app.models.user import User
from app.schemas.admin_finance import FinanceSummary
from app.services.invoice_pdf import render_payment_invoice
from datetime import datetime, timedelta, timezone

router = APIRouter()


@router.get("/summary", response_model=FinanceSummary)
def finance_summary(
    current_user: User = Depends(require_permission("payment.read")),
    db: Session = Depends(get_db),
):
    totals = db.execute(
        select(
            func.coalesce(func.sum(Payment.amount).filter((Payment.status == PaymentStatus.paid) & (Payment.currency == "INR")), 0),
            func.coalesce(func.sum(Payment.amount).filter((Payment.status == PaymentStatus.refunded) & (Payment.currency == "INR")), 0),
            func.count(Payment.id).filter(Payment.status == PaymentStatus.created),
            func.count(Payment.id).filter(Payment.status == PaymentStatus.failed),
            func.count(Payment.id).filter(Payment.status == PaymentStatus.paid),
            func.count(Payment.id).filter(Payment.status == PaymentStatus.refunded),
        )
    ).one()

    currency_rows = db.execute(
        select(
            Payment.currency,
            func.coalesce(func.sum(Payment.amount).filter(Payment.status == PaymentStatus.paid), 0),
            func.coalesce(func.sum(Payment.amount).filter(Payment.status == PaymentStatus.refunded), 0),
        ).group_by(Payment.currency).order_by(Payment.currency)
    ).all()
    estimated_settlement_inr = db.scalar(
        select(func.coalesce(func.sum(Payment.estimated_settlement_amount_inr), 0))
        .where(Payment.status == PaymentStatus.paid)
    ) or 0
    actual_settlement_inr = db.scalar(
        select(func.coalesce(func.sum(Payment.actual_settlement_amount_inr), 0))
        .where(Payment.status == PaymentStatus.paid)
    ) or 0

    payout_counts = db.execute(
        select(
            func.count(TeacherPayout.id).filter(TeacherPayout.status == "draft"),
            func.count(TeacherPayout.id).filter(TeacherPayout.status == "approved"),
            func.count(TeacherPayout.id).filter(TeacherPayout.status == "held"),
            func.count(TeacherPayout.id).filter(TeacherPayout.status == "paid"),
            func.coalesce(
                func.sum(TeacherPayout.net_amount).filter(
                    TeacherPayout.status.in_(["draft", "approved", "processing", "held"])
                ),
                0,
            ),
        )
    ).one()

    return FinanceSummary(
        total_paid=totals[0],
        total_refunded=totals[1],
        created_payments=totals[2],
        failed_payments=totals[3],
        paid_payments=totals[4],
        refunded_payments=totals[5],
        draft_payouts=payout_counts[0],
        approved_payouts=payout_counts[1],
        held_payouts=payout_counts[2],
        paid_payouts=payout_counts[3],
        outstanding_payout_amount=payout_counts[4],
        estimated_settlement_inr=estimated_settlement_inr,
        actual_settlement_inr=actual_settlement_inr,
        currency_totals=[
            {"currency": row[0], "paid_amount": row[1], "refunded_amount": row[2]}
            for row in currency_rows
        ],
    )


@router.get("/payments")
def list_payments(
    page: int = 1,
    page_size: int = 50,
    status_filter: PaymentStatus | None = None,
    current_user: User = Depends(require_permission("payment.read")),
    db: Session = Depends(get_db),
):
    query = (
        select(
            Payment,
            User.full_name.label("student_name"),
            PackagePlan.name.label("package_name"),
            PurchaseEmailDelivery.status.label("email_status"),
        )
        .outerjoin(User, Payment.student_id == User.id)
        .outerjoin(PackagePlan, Payment.package_plan_id == PackagePlan.id)
        .outerjoin(PurchaseEmailDelivery, PurchaseEmailDelivery.payment_id == Payment.id)
        .order_by(Payment.created_at.desc())
    )
    if status_filter:
        query = query.where(Payment.status == status_filter)

    total = db.scalar(select(func.count()).select_from(query.subquery()))
    results = db.execute(query.offset((page - 1) * page_size).limit(page_size)).all()

    items = []
    for payment, student_name, package_name, email_status in results:
        items.append({
            "id": str(payment.id),
            "student_id": str(payment.student_id) if payment.student_id else None,
            "student_name": student_name,
            "package_id": str(payment.package_id) if payment.package_id else None,
            "package_plan_id": str(payment.package_plan_id) if payment.package_plan_id else None,
            "package_name": package_name,
            "invoice_available": payment.package_plan_id is not None and payment.status == PaymentStatus.paid,
            "email_delivery_status": email_status,
            "amount": float(payment.amount),
            "original_amount": float(payment.original_amount) if payment.original_amount is not None else float(payment.amount),
            "discount_amount": float(payment.discount_amount) if payment.discount_amount is not None else 0.0,
            "discount_percent": float(payment.discount_percent) if payment.discount_percent is not None else 0.0,
            "package_class_count": payment.package_class_count,
            "estimated_settlement_amount_inr": float(payment.estimated_settlement_amount_inr) if payment.estimated_settlement_amount_inr is not None else None,
            "actual_settlement_amount_inr": float(payment.actual_settlement_amount_inr) if payment.actual_settlement_amount_inr is not None else None,
            "fx_rate_to_inr": float(payment.fx_rate_to_inr) if payment.fx_rate_to_inr is not None else None,
            "fx_rate_source": payment.fx_rate_source,
            "fx_rate_date": payment.fx_rate_date.isoformat() if payment.fx_rate_date else None,
            "currency": payment.currency,
            "provider": payment.provider.value if hasattr(payment.provider, "value") else str(payment.provider),
            "provider_order_id": payment.provider_order_id,
            "provider_payment_id": payment.provider_payment_id,
            "status": payment.status.value if hasattr(payment.status, "value") else str(payment.status),
            "created_at": payment.created_at.isoformat() if payment.created_at else None,
        })

    return {"items": items, "total": total or 0, "page": page, "page_size": page_size}



@router.get("/payments/{payment_id}/invoice.pdf")
def download_admin_package_invoice(
    payment_id: uuid.UUID,
    current_user: User = Depends(require_permission("payment.read")),
    db: Session = Depends(get_db),
):
    """Allow finance-authorized admins to download a confirmed package invoice."""
    payment = db.get(Payment, payment_id)
    if payment is None or payment.package_plan_id is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Package payment not found")
    if payment.status != PaymentStatus.paid:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="An invoice is available only for a confirmed payment")

    payer = db.get(User, payment.payer_id)
    student = db.get(User, payment.student_id) if payment.student_id else None
    pdf = render_payment_invoice(
        payment,
        payer_name=payer.full_name if payer else "Account holder",
        student_name=student.full_name if student else None,
    )
    return Response(
        content=pdf,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="dexmy-invoice-{payment.id}.pdf"'},
    )


@router.post("/payments/{payment_id}/resend-email")
def resend_purchase_email(
    payment_id: uuid.UUID,
    request: Request,
    current_user: User = Depends(require_permission("payment.read")),
    db: Session = Depends(get_db),
):
    """Queue/requeue the purchase confirmation email without touching payment state."""
    payment = db.get(Payment, payment_id)
    if payment is None or payment.package_plan_id is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Package payment not found")
    if payment.status != PaymentStatus.paid:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Purchase emails can be queued only for confirmed payments")

    delivery = db.execute(
        select(PurchaseEmailDelivery)
        .where(PurchaseEmailDelivery.payment_id == payment.id)
        .with_for_update()
    ).scalar_one_or_none()
    old_status = delivery.status if delivery else None
    now = datetime.now(timezone.utc)

    if delivery is not None and delivery.status == "sending" and delivery.locked_at is not None:
        if now - delivery.locked_at < timedelta(minutes=15):
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="The purchase email is currently being delivered; try again shortly")
    if delivery is None:
        delivery = PurchaseEmailDelivery(payment_id=payment.id, status="pending", attempts=0)
        db.add(delivery)
    else:
        delivery.status = "pending"
        delivery.attempts = 0
        delivery.next_attempt_at = now
        delivery.locked_at = None
        delivery.sent_at = None
        delivery.last_error = None

    db.add(AdminAuditLog(
        admin_user_id=current_user.id,
        action="purchase_email_queued",
        resource_type="payment",
        resource_id=str(payment.id),
        old_values={"email_delivery_status": old_status},
        new_values={"email_delivery_status": "pending"},
        reason="Admin requested purchase confirmation email delivery",
        ip_address=request.client.host if request.client else None,
        user_agent=request.headers.get("user-agent"),
    ))
    db.commit()
    return {
        "payment_id": str(payment.id),
        "email_delivery_status": "pending",
        "worker_enabled": settings.PURCHASE_EMAILS_ENABLED,
        "message": "Purchase email queued" if settings.PURCHASE_EMAILS_ENABLED else "Purchase email queued; delivery worker is currently disabled",
    }
