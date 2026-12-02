import uuid
from decimal import Decimal, ROUND_HALF_UP

from fastapi import APIRouter, Depends, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.db.session import get_db
from app.models.package_order import PackageOrder
from app.models.payment import Payment, PaymentStatus
from app.services import razorpay_service
from app.services.package_order_service import activate_package_order
from app.services.package_payment_service import activate_package_from_payment

router = APIRouter()


def _minor_units(amount) -> int:
    return int((Decimal(str(amount)) * Decimal("100")).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


@router.post("/razorpay/webhook")
async def razorpay_package_webhook(request: Request, db: Session = Depends(get_db)):
    body = await request.body()
    signature = request.headers.get("x-razorpay-signature")
    if not signature or not settings.RAZORPAY_WEBHOOK_SECRET:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Razorpay webhook is not configured")
    if not razorpay_service.verify_webhook_signature(body, signature):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid Razorpay webhook signature")
    try:
        event = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid webhook payload") from exc

    event_type = event.get("event")
    if event_type not in {"payment.captured", "order.paid", "payment.failed"}:
        return {"received": True}

    payment_entity = event.get("payload", {}).get("payment", {}).get("entity", {})
    order_entity = event.get("payload", {}).get("order", {}).get("entity", {})
    provider_order_id = payment_entity.get("order_id") or order_entity.get("id")
    provider_payment_id = payment_entity.get("id")
    if not provider_order_id:
        return {"received": True}

    package_order = db.execute(
        select(PackageOrder).where(PackageOrder.provider_order_id == provider_order_id).with_for_update()
    ).scalar_one_or_none()
    payment = db.execute(
        select(Payment).where(Payment.provider_order_id == provider_order_id).with_for_update()
    ).scalar_one_or_none()

    # Handle provider webhook delivery racing the provider-order-ID DB update.
    # Consolidated order receipts are order UUIDs; legacy checkout receipts are payment UUIDs.
    if package_order is None and payment is None:
        provider_order = razorpay_service.fetch_order(provider_order_id)
        try:
            receipt_id = uuid.UUID(str(provider_order.get("receipt")))
        except (TypeError, ValueError):
            receipt_id = None
        if receipt_id is not None:
            package_order = db.execute(
                select(PackageOrder).where(PackageOrder.id == receipt_id).with_for_update()
            ).scalar_one_or_none()
            if package_order is not None:
                if package_order.provider_order_id not in (None, provider_order_id):
                    raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Razorpay order does not match the package order")
                package_order.provider_order_id = provider_order_id
            else:
                payment = db.execute(
                    select(Payment).where(Payment.id == receipt_id).with_for_update()
                ).scalar_one_or_none()
                if payment is None:
                    raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="Package payment record is not committed yet")
                if payment.provider_order_id not in (None, provider_order_id):
                    raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Razorpay order does not match the package payment")
                payment.provider_order_id = provider_order_id

    if package_order is not None:
        if package_order.provider != "razorpay":
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Payment provider mismatch")
        if event_type == "payment.failed":
            if package_order.status == "created":
                package_order.status = "failed"
                for line in db.scalars(select(Payment).where(Payment.package_order_id == package_order.id).with_for_update()).all():
                    if line.status != PaymentStatus.paid:
                        line.status = PaymentStatus.failed
                db.commit()
            return {"received": True}

        provider_order = razorpay_service.fetch_order(provider_order_id)
        expected_amount = _minor_units(package_order.amount)
        if provider_order.get("amount") != expected_amount or str(provider_order.get("currency", "")).upper() != package_order.currency.upper():
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Razorpay order amount or currency mismatch")
        if event_type == "payment.captured":
            if (
                payment_entity.get("status") != "captured"
                or payment_entity.get("amount") != expected_amount
                or str(payment_entity.get("currency", "")).upper() != package_order.currency.upper()
            ):
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Razorpay captured payment details do not match")
        elif provider_order.get("status") != "paid" or provider_order.get("amount_paid") != expected_amount:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Razorpay order is not fully paid")
        if not provider_payment_id:
            raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="Razorpay has not supplied the captured payment reference yet")
        activate_package_order(db, order=package_order, provider_payment_id=provider_payment_id)
        db.commit()
        return {"received": True}

    if payment is None:
        return {"received": True}
    if getattr(payment.provider, "value", payment.provider) != "razorpay":
        return {"received": True}
    if payment.status == PaymentStatus.paid:
        return {"received": True}

    if event_type == "payment.failed":
        payment.status = PaymentStatus.failed
        db.commit()
        return {"received": True}

    provider_order = razorpay_service.fetch_order(provider_order_id)
    expected_amount = _minor_units(payment.amount)
    if provider_order.get("amount") != expected_amount or str(provider_order.get("currency", "")).upper() != payment.currency.upper():
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Razorpay payment amount or currency mismatch")
    if event_type == "payment.captured":
        if (
            payment_entity.get("status") != "captured"
            or payment_entity.get("amount") != expected_amount
            or str(payment_entity.get("currency", "")).upper() != payment.currency.upper()
        ):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Razorpay captured payment details do not match")
    elif provider_order.get("status") != "paid" or provider_order.get("amount_paid") != expected_amount:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Razorpay order is not fully paid")

    try:
        activate_package_from_payment(db, payment_id=payment.id, provider_payment_id=provider_payment_id)
    except HTTPException as exc:
        if exc.status_code == status.HTTP_409_CONFLICT and "previous per-class checkout amount" in str(exc.detail):
            payment.status = PaymentStatus.failed
            db.commit()
            return {"received": True}
        raise
    db.commit()
    return {"received": True}
