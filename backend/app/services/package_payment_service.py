import uuid
from datetime import datetime, timezone
from decimal import Decimal

import requests

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.package import PackageCreditLedger, PackagePlan, StudentPackage
from app.models.payment import Payment, PaymentStatus
from app.services.purchase_email_service import enqueue_purchase_email
from app.models.teacher import Subject
from app.services.package_pricing_service import calculate_package_pricing


def validate_package_selection(db: Session, package_plan: PackagePlan, *, currency: str | None, subject_id: int | None) -> None:
    if currency is not None and currency != package_plan.currency:
        if not (
            package_plan.currency == "USD"
            and currency in {"GBP", "EUR"}
            and settings.RAZORPAY_INTERNATIONAL_ENABLED
        ):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Selected currency does not match the package currency or is not enabled")
    if subject_id is None:
        return
    if db.get(Subject, subject_id) is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Selected subject does not exist")
    if package_plan.subjects and subject_id not in {subject.id for subject in package_plan.subjects}:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Package is not available for the selected subject")


def get_package_plan(db: Session, package_plan_id: uuid.UUID) -> PackagePlan:
    plan = db.get(PackagePlan, package_plan_id)
    if plan is None or not plan.is_active:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Package plan not found or inactive")
    if not plan.is_custom and plan.class_count < 25:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Package plan violates minimum class requirement")
    return plan


def get_or_create_payment(
    db: Session,
    *,
    payer_id: uuid.UUID,
    student_id: uuid.UUID,
    package_plan: PackagePlan,
    provider: str,
    idempotency_key: uuid.UUID,
    selected_subject_id: int | None = None,
    class_count: int | None = None,
    currency: str | None = None,
) -> Payment:
    try:
        pricing = calculate_package_pricing(package_plan, class_count, currency=currency)
    except ValueError as exc:
        message = str(exc)
        error_status = status.HTTP_503_SERVICE_UNAVAILABLE if "FX" in message or "reference" in message.lower() else status.HTTP_400_BAD_REQUEST
        raise HTTPException(status_code=error_status, detail=message) from exc
    except requests.RequestException as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="Live FX rates are temporarily unavailable. Please retry shortly.") from exc

    selected_currency = pricing["currency"]
    if provider == "razorpay" and selected_currency not in {"INR", "GBP", "EUR"}:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Razorpay package checkout is not configured for this currency")
    if provider == "razorpay" and selected_currency in {"GBP", "EUR"} and not settings.RAZORPAY_INTERNATIONAL_ENABLED:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="International Razorpay payments are not enabled on this merchant account")
    if provider == "stripe" and selected_currency != "USD":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Stripe package checkout requires a USD package")

    snapshot = {
        "version": pricing["pricing_version"],
        "currency": pricing["currency"],
        "base_currency": pricing["base_currency"],
        "class_count": pricing["class_count"],
        "base_unit_price": str(pricing["base_unit_price"]),
        "unit_price": str(pricing["unit_price"]),
        "fx_rate": str(pricing["fx_rate"]),
        "fx_date": pricing["fx_date"].isoformat() if pricing["fx_date"] else None,
        "fx_rate_to_inr": str(pricing["fx_rate_to_inr"]) if pricing["fx_rate_to_inr"] is not None else None,
        "fx_rate_to_inr_date": pricing["fx_rate_to_inr_date"].isoformat() if pricing["fx_rate_to_inr_date"] else None,
        "fx_source": pricing["fx_source"],
        "estimated_settlement_amount_inr": str(pricing["estimated_settlement_amount_inr"]) if pricing["estimated_settlement_amount_inr"] is not None else None,
        "original_amount": str(pricing["original_amount"]),
        "discount_percent": str(pricing["discount_percent"]),
        "discount_amount": str(pricing["discount_amount"]),
        "payable_amount": str(pricing["payable_amount"]),
    }

    existing = db.execute(select(Payment).where(Payment.idempotency_key == idempotency_key)).scalar_one_or_none()
    if existing is not None:
        existing_provider = getattr(existing.provider, "value", existing.provider)
        if (
            existing.payer_id != payer_id
            or existing.student_id != student_id
            or existing.package_plan_id != package_plan.id
            or existing_provider != provider
            or existing.selected_subject_id != selected_subject_id
            or existing.currency != selected_currency
        ):
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Idempotency key is already associated with a different payment")
        same_quote = (
            existing.package_class_count == pricing["class_count"]
            and existing.amount == pricing["payable_amount"]
            and existing.original_amount == pricing["original_amount"]
            and existing.discount_amount == pricing["discount_amount"]
            and existing.discount_percent == pricing["discount_percent"]
            and existing.pricing_snapshot == snapshot
        )
        if not same_quote:
            if existing.provider_order_id:
                raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="This checkout was created with a previous price. Start a new checkout.")
            if existing.status != PaymentStatus.created:
                raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="This payment cannot be repriced")
            existing.amount = pricing["payable_amount"]
            existing.currency = selected_currency
            existing.original_amount = pricing["original_amount"]
            existing.discount_amount = pricing["discount_amount"]
            existing.discount_percent = pricing["discount_percent"]
            existing.package_class_count = pricing["class_count"]
            existing.pricing_snapshot = snapshot
            existing.estimated_settlement_amount_inr = pricing["estimated_settlement_amount_inr"]
            existing.settlement_currency = "INR"
            existing.fx_rate_to_inr = pricing["fx_rate_to_inr"]
            existing.fx_rate_source = pricing["fx_source"]
            existing.fx_rate_date = datetime.combine(pricing["fx_rate_to_inr_date"], datetime.min.time(), tzinfo=timezone.utc) if pricing["fx_rate_to_inr_date"] else None
            db.flush()
        return existing

    payment = Payment(
        booking_id=None,
        package_id=None,
        package_plan_id=package_plan.id,
        student_id=student_id,
        payer_id=payer_id,
        amount=pricing["payable_amount"],
        original_amount=pricing["original_amount"],
        discount_amount=pricing["discount_amount"],
        discount_percent=pricing["discount_percent"],
        pricing_snapshot=snapshot,
        estimated_settlement_amount_inr=pricing["estimated_settlement_amount_inr"],
        settlement_currency="INR",
        fx_rate_to_inr=pricing["fx_rate_to_inr"],
        fx_rate_source=pricing["fx_source"],
        fx_rate_date=datetime.combine(pricing["fx_rate_to_inr_date"], datetime.min.time(), tzinfo=timezone.utc) if pricing["fx_rate_to_inr_date"] else None,
        package_class_count=pricing["class_count"],
        selected_subject_id=selected_subject_id,
        currency=selected_currency,
        provider=provider,
        status=PaymentStatus.created,
        idempotency_key=idempotency_key,
    )
    try:
        with db.begin_nested():
            db.add(payment)
            db.flush()
    except IntegrityError:
        existing = db.execute(
            select(Payment).where(Payment.idempotency_key == idempotency_key)
        ).scalar_one_or_none()
        if existing is None:
            raise
        existing_provider = getattr(existing.provider, "value", existing.provider)
        if (
            existing.payer_id != payer_id
            or existing.student_id != student_id
            or existing.package_plan_id != package_plan.id
            or existing_provider != provider
            or existing.selected_subject_id != selected_subject_id
            or existing.currency != selected_currency
            or existing.package_class_count != pricing["class_count"]
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Idempotency key is already associated with a different payment",
            )
        return existing
    return payment


def _enqueue_order_purchase_email(db: Session, payment: Payment) -> None:
    if payment.package_order_id is None or payment.is_order_primary:
        enqueue_purchase_email(db, payment)


def activate_package_from_payment(db: Session, *, payment_id: uuid.UUID, provider_payment_id: str | None = None) -> StudentPackage:
    payment = db.execute(select(Payment).where(Payment.id == payment_id).with_for_update()).scalar_one_or_none()
    if payment is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Payment not found")

    if payment.status == PaymentStatus.paid:
        if payment.package_id is not None:
            package = db.get(StudentPackage, payment.package_id)
            if package is not None:
                _enqueue_order_purchase_email(db, payment)
                return package
        existing_package = db.execute(select(StudentPackage).where(StudentPackage.payment_id == payment.id)).scalar_one_or_none()
        if existing_package is not None:
            payment.package_id = existing_package.id
            _enqueue_order_purchase_email(db, payment)
            db.flush()
            return existing_package

    if payment.package_plan_id is None or payment.student_id is None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Payment is missing package purchase metadata")

    plan = db.get(PackagePlan, payment.package_plan_id)
    if plan is None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Package plan no longer exists")
    if payment.package_class_count is None:
        legacy_expected_total = (plan.price * plan.class_count).quantize(Decimal("0.01"))
        if payment.amount != legacy_expected_total:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="This payment was created with the previous per-class checkout amount and cannot activate a full package. Contact Dexmy support for reconciliation.")

    payment.status = PaymentStatus.paid
    if provider_payment_id:
        payment.provider_payment_id = provider_payment_id

    existing_package = db.execute(select(StudentPackage).where(StudentPackage.payment_id == payment.id).with_for_update()).scalar_one_or_none()
    if existing_package is not None:
        payment.package_id = existing_package.id
        db.flush()
        return existing_package

    package = StudentPackage(
        student_id=payment.student_id,
        package_plan_id=plan.id,
        payment_id=payment.id,
        selected_subject_id=payment.selected_subject_id,
        total_classes=payment.package_class_count or plan.class_count,
        classes_used=0,
        status="active",
    )
    try:
        with db.begin_nested():
            db.add(package)
            db.flush()
    except IntegrityError:
        existing_package = db.execute(
            select(StudentPackage).where(StudentPackage.payment_id == payment.id)
        ).scalar_one_or_none()
        if existing_package is not None:
            payment.package_id = existing_package.id
            db.flush()
            return existing_package
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Concurrent package activation detected. Please retry or wait.")

    db.add(PackageCreditLedger(
        student_package_id=package.id,
        booking_id=None,
        delta=payment.package_class_count or plan.class_count,
        reason="purchase",
        created_by=None,
    ))
    payment.package_id = package.id
    _enqueue_order_purchase_email(db, payment)
    db.flush()
    return package
