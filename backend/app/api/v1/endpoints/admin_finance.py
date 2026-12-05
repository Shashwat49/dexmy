import csv
import hashlib
import io
import uuid
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, Response, UploadFile, status
from sqlalchemy import String, func, select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.dependencies import require_permission
from app.db.session import get_db
from app.models.admin import AdminAuditLog
from app.models.package import PackagePlan
from app.models.payment import Payment, PaymentStatus
from app.models.teacher import Subject
from app.models.purchase_email import PurchaseEmailDelivery
from app.models.payout import TeacherPayout
from app.models.settlement import SettlementImport, SettlementReconciliation
from app.models.package_order import PackageOrder
from app.models.user import User
from app.schemas.admin_finance import FinanceSummary
from app.services.invoice_pdf import render_payment_invoice, render_package_order_invoice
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
    search: str | None = None,
    currency: str | None = None,
    provider: str | None = None,
    date_from: datetime | None = None,
    date_to: datetime | None = None,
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
    if currency:
        query = query.where(Payment.currency == currency.upper())
    if provider:
        provider_normalized = provider.lower()
        if provider_normalized not in {"razorpay", "stripe"}:
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Unsupported payment provider")
        query = query.where(Payment.provider == provider_normalized)
    if date_from:
        query = query.where(Payment.created_at >= date_from)
    if date_to:
        query = query.where(Payment.created_at <= date_to)
    if search:
        term = f"%{search.strip()}%"
        if term != "%%":
            query = query.where(
                func.coalesce(User.full_name, "").ilike(term)
                | func.coalesce(Payment.provider_payment_id, "").ilike(term)
                | func.coalesce(Payment.provider_order_id, "").ilike(term)
                | Payment.id.cast(String).ilike(term)
                | func.coalesce(PackagePlan.name, "").ilike(term)
            )

    total = db.scalar(select(func.count()).select_from(query.subquery()))
    results = db.execute(query.offset((page - 1) * page_size).limit(page_size)).all()

    items = []
    for payment, student_name, package_name, email_status in results:
        items.append({
            "id": str(payment.id),
            "package_order_id": str(payment.package_order_id) if payment.package_order_id else None,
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


def _normal_csv_key(key: str) -> str:
    return " ".join(str(key or "").strip().lower().replace("_", " ").replace("-", " ").split())


def _csv_decimal(value: str | None) -> Decimal | None:
    if value is None:
        return None
    cleaned = str(value).strip().replace(",", "").replace("₹", "").replace("$", "")
    if not cleaned:
        return None
    try:
        amount = Decimal(cleaned).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    except InvalidOperation:
        return None
    return amount if amount >= 0 else None


@router.post("/payments/settlements/import")
def import_settlement_report(
    provider: str = Form(...),
    file: UploadFile = File(...),
    current_user: User = Depends(require_permission("payment.read")),
    db: Session = Depends(get_db),
):
    """Import an explicit INR settlement report without estimating FX or balances."""
    provider = provider.strip().lower()
    if provider not in {"razorpay", "stripe"}:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Provider must be razorpay or stripe")

    data = file.file.read(5 * 1024 * 1024 + 1)
    if len(data) > 5 * 1024 * 1024:
        raise HTTPException(status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, detail="Settlement report exceeds 5 MB")
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Settlement report must be UTF-8 CSV") from exc

    digest = hashlib.sha256(data).hexdigest()
    if db.execute(select(SettlementImport).where(SettlementImport.file_sha256 == digest)).scalar_one_or_none():
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="This settlement report has already been imported")

    reader = csv.DictReader(io.StringIO(text))
    if not reader.fieldnames:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Settlement CSV is missing a header row")

    id_keys = {
        "provider payment id", "payment id", "payment_id", "payment", "charge id", "charge id",
        "charge", "transaction id", "txn id", "razorpay payment id", "stripe payment id",
    }
    inr_amount_keys = {
        "actual settlement amount inr", "settlement amount inr", "settled amount inr",
        "net settlement amount inr", "net amount inr",
    }
    transaction_amount_keys = {"transaction amount", "settlement amount", "settled amount", "net amount", "net", "amount"}

    prepared = []
    row_count = 0
    for line_number, raw_row in enumerate(reader, start=2):
        row_count += 1
        normalized = {_normal_csv_key(key): value for key, value in raw_row.items()}
        provider_payment_id = next(
            (str(normalized[key]).strip() for key in normalized if _normal_csv_key(key) in id_keys and normalized[key]),
            "",
        )
        if not provider_payment_id:
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=f"CSV row {line_number} is missing a provider payment ID")

        actual_inr = None
        for key in normalized:
            if key in inr_amount_keys:
                actual_inr = _csv_decimal(normalized[key])
                if actual_inr is not None:
                    break

        transaction_amount = None
        for key in normalized:
            if key in transaction_amount_keys:
                transaction_amount = _csv_decimal(normalized[key])
                if transaction_amount is not None:
                    break
        transaction_currency = next(
            (str(normalized[key]).strip().upper() for key in normalized if key in {"currency", "transaction currency", "settlement currency"} and normalized[key]),
            None,
        )

        if actual_inr is None:
            if transaction_currency == "INR" and transaction_amount is not None:
                actual_inr = transaction_amount
            else:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail=f"CSV row {line_number} needs an explicit actual INR settlement column or an INR settlement amount",
                )

        prepared.append({
            "provider_payment_id": provider_payment_id,
            "actual_inr": actual_inr,
            "transaction_amount": transaction_amount,
            "transaction_currency": transaction_currency,
            "source_row": dict(raw_row),
        })

    if row_count == 0:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Settlement CSV contains no data rows")

    import_row = SettlementImport(
        provider=provider,
        filename=(file.filename or "settlement.csv")[:255],
        file_sha256=digest,
        status="completed",
        row_count=row_count,
        matched_count=0,
        unmatched_count=0,
        imported_by=current_user.id,
    )
    db.add(import_row)
    db.flush()

    matched_count = 0
    unmatched_count = 0
    for item in prepared:
        payment = db.execute(
            select(Payment).where(
                Payment.provider == provider,
                Payment.provider_payment_id == item["provider_payment_id"],
            ).with_for_update()
        ).scalar_one_or_none()

        existing = db.execute(
            select(SettlementReconciliation).where(
                SettlementReconciliation.provider == provider,
                SettlementReconciliation.provider_payment_id == item["provider_payment_id"],
            ).with_for_update()
        ).scalar_one_or_none()
        if existing is not None:
            if Decimal(str(existing.actual_settlement_amount_inr)) != item["actual_inr"]:
                db.rollback()
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Settlement value for {item['provider_payment_id']} conflicts with an earlier reconciliation",
                )
            if existing.payment_id is not None:
                matched_count += 1
            else:
                unmatched_count += 1
            continue

        if payment is not None and payment.actual_settlement_amount_inr is not None:
            if Decimal(str(payment.actual_settlement_amount_inr)) != item["actual_inr"]:
                db.rollback()
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Actual settlement for {item['provider_payment_id']} conflicts with the saved payment record",
                )

        reconciliation = SettlementReconciliation(
            import_id=import_row.id,
            payment_id=payment.id if payment is not None else None,
            provider=provider,
            provider_payment_id=item["provider_payment_id"],
            transaction_currency=item["transaction_currency"],
            transaction_amount=item["transaction_amount"],
            actual_settlement_amount_inr=item["actual_inr"],
            source_row=item["source_row"],
        )
        db.add(reconciliation)
        if payment is not None:
            payment.actual_settlement_amount_inr = item["actual_inr"]
            matched_count += 1
        else:
            unmatched_count += 1

    import_row.matched_count = matched_count
    import_row.unmatched_count = unmatched_count
    db.add(AdminAuditLog(
        admin_user_id=current_user.id,
        action="settlement_report.import",
        resource_type="settlement_import",
        resource_id=str(import_row.id),
        new_values={
            "provider": provider,
            "filename": import_row.filename,
            "row_count": row_count,
            "matched_count": matched_count,
            "unmatched_count": unmatched_count,
            "file_sha256": digest,
        },
    ))
    db.commit()
    db.refresh(import_row)
    return {
        "import_id": str(import_row.id),
        "provider": provider,
        "row_count": row_count,
        "matched_count": matched_count,
        "unmatched_count": unmatched_count,
        "message": "Settlement report imported safely",
    }


@router.get("/payments/settlements/imports")
def list_settlement_imports(
    page: int = 1,
    page_size: int = 50,
    current_user: User = Depends(require_permission("payment.read")),
    db: Session = Depends(get_db),
):
    page = max(1, page)
    page_size = min(100, max(1, page_size))
    query = select(SettlementImport).order_by(SettlementImport.created_at.desc())
    total = db.scalar(select(func.count()).select_from(query.subquery())) or 0
    imports = db.execute(query.offset((page - 1) * page_size).limit(page_size)).scalars().all()
    return {
        "items": [
            {
                "id": str(item.id),
                "provider": item.provider,
                "filename": item.filename,
                "status": item.status,
                "row_count": item.row_count,
                "matched_count": item.matched_count,
                "unmatched_count": item.unmatched_count,
                "created_at": item.created_at.isoformat() if item.created_at else None,
            }
            for item in imports
        ],
        "total": total,
        "page": page,
        "page_size": page_size,
    }


@router.get("/orders/{order_id}/invoice.pdf")
def download_admin_consolidated_invoice(
    order_id: uuid.UUID,
    current_user: User = Depends(require_permission("payment.read")),
    db: Session = Depends(get_db),
):
    order = db.get(PackageOrder, order_id)
    if order is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Package order not found")
    if order.status != "paid":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="A consolidated invoice is available only for a confirmed order")

    payments = db.scalars(
        select(Payment).where(Payment.package_order_id == order.id).order_by(Payment.created_at.asc())
    ).all()
    payer = db.get(User, order.payer_id)
    student = db.get(User, order.student_id)
    lines = []
    for payment in payments:
        plan = db.get(PackagePlan, payment.package_plan_id)
        subject = db.get(Subject, payment.selected_subject_id) if payment.selected_subject_id else None
        if plan is None:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="A package in this order is no longer available")
        lines.append({
            "label": f"{plan.name} · {subject.name if subject else 'Subject not specified'}",
            "class_count": payment.package_class_count or plan.class_count,
        })
    pdf = render_package_order_invoice(
        order,
        payments,
        payer_name=payer.full_name if payer else "Account holder",
        student_name=student.full_name if student else None,
        package_lines=lines,
    )
    return Response(
        content=pdf,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="dexmy-invoice-order-{order.id}.pdf"'},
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
