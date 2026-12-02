import uuid
from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP

import requests

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.package_order import PackageOrder
from app.models.payment import Payment, PaymentStatus
from app.models.user import User
from app.services import razorpay_service, stripe_service
from app.services.package_payment_service import activate_package_from_payment, get_package_plan, validate_package_selection
from app.services.package_pricing_service import resolve_package_class_count
from app.services.package_pricing_service import calculate_package_pricing


def _minor_units(amount: Decimal) -> int:
    return int((Decimal(str(amount)) * Decimal("100")).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def create_package_order(
    db: Session,
    *,
    payer: User,
    student_id: uuid.UUID,
    items: list,
    currency: str,
    provider: str,
    idempotency_key: uuid.UUID,
) -> dict:
    if provider == "stripe" and currency != "USD":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Stripe package orders require USD")
    if provider == "razorpay" and currency not in {"INR", "GBP", "EUR"}:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Razorpay package orders require INR, GBP or EUR")
    if currency in {"GBP", "EUR"} and not settings.RAZORPAY_INTERNATIONAL_ENABLED:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="International Razorpay payments are not enabled on this merchant account")

    # Reuse a previously priced order before consulting live FX. A retry after
    # checkout creation must not fail merely because the FX service is offline.
    existing_order = db.execute(
        select(PackageOrder).where(PackageOrder.idempotency_key == idempotency_key).with_for_update()
    ).scalar_one_or_none()
    if existing_order is not None and existing_order.provider_order_id:
        requested_signature = []
        for entry in items:
            plan = get_package_plan(db, entry.package_plan_id)
            validate_package_selection(db, plan, currency=currency, subject_id=entry.selected_subject_id)
            try:
                quantity = resolve_package_class_count(plan, entry.class_count)
            except ValueError as exc:
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
            requested_signature.append((str(plan.id), entry.selected_subject_id, quantity))
        stored_signature = sorted(
            (item.get("package_plan_id"), item.get("selected_subject_id"), item.get("class_count"))
            for item in (existing_order.pricing_snapshot or {}).get("items", [])
        )
        if (
            existing_order.payer_id != payer.id
            or existing_order.student_id != student_id
            or existing_order.currency != currency
            or existing_order.provider != provider
            or stored_signature != sorted(requested_signature)
        ):
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="This cart checkout key is already associated with a different order")
        if existing_order.status != "created":
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="This cart order can no longer be checked out")
        existing_payments = db.scalars(
            select(Payment).where(Payment.package_order_id == existing_order.id).order_by(Payment.is_order_primary.desc(), Payment.created_at.asc())
        ).all()
        client_secret = stripe_service.retrieve_payment_intent(existing_order.provider_order_id).client_secret if provider == "stripe" else None
        return {"order": existing_order, "payments": existing_payments, "stripe_client_secret": client_secret}

    seen: set[tuple[uuid.UUID, int]] = set()
    priced_items = []
    for entry in items:
        key = (entry.package_plan_id, entry.selected_subject_id)
        if key in seen:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="A package and subject can appear only once in an order")
        seen.add(key)
        plan = get_package_plan(db, entry.package_plan_id)
        validate_package_selection(db, plan, currency=currency, subject_id=entry.selected_subject_id)
        try:
            pricing = calculate_package_pricing(plan, entry.class_count, currency=currency)
        except requests.RequestException as exc:
            raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="Live FX rates are temporarily unavailable. Please retry shortly.") from exc
        except ValueError as exc:
            error_status = status.HTTP_503_SERVICE_UNAVAILABLE if "FX" in str(exc) or "reference" in str(exc).lower() else status.HTTP_400_BAD_REQUEST
            raise HTTPException(status_code=error_status, detail=str(exc)) from exc
        priced_items.append((plan, entry.selected_subject_id, pricing))

    original_total = sum((item[2]["original_amount"] for item in priced_items), Decimal("0.00"))
    discount_total = sum((item[2]["discount_amount"] for item in priced_items), Decimal("0.00"))
    payable_total = sum((item[2]["payable_amount"] for item in priced_items), Decimal("0.00"))
    discount_percent = Decimal(str(settings.PACKAGE_DISCOUNT_PERCENT))

    snapshot_items = [
        {
            "package_plan_id": str(plan.id),
            "package_name": plan.name,
            "selected_subject_id": subject_id,
            "class_count": pricing["class_count"],
            "currency": pricing["currency"],
            "base_currency": pricing["base_currency"],
            "base_unit_price": str(pricing["base_unit_price"]),
            "unit_price": str(pricing["unit_price"]),
            "fx_rate": str(pricing["fx_rate"]),
            "fx_date": pricing["fx_date"].isoformat() if pricing["fx_date"] else None,
            "fx_rate_to_inr": str(pricing["fx_rate_to_inr"]) if pricing["fx_rate_to_inr"] is not None else None,
            "fx_rate_to_inr_date": pricing["fx_rate_to_inr_date"].isoformat() if pricing["fx_rate_to_inr_date"] else None,
            "fx_source": pricing["fx_source"],
            "estimated_settlement_amount_inr": str(pricing["estimated_settlement_amount_inr"]) if pricing["estimated_settlement_amount_inr"] is not None else None,
            "original_amount": str(pricing["original_amount"]),
            "discount_amount": str(pricing["discount_amount"]),
            "discount_percent": str(pricing["discount_percent"]),
            "payable_amount": str(pricing["payable_amount"]),
            "pricing_version": pricing["pricing_version"],
        }
        for plan, subject_id, pricing in priced_items
    ]
    order_snapshot = {
        "version": "package-order-v1",
        "currency": currency,
        "items": snapshot_items,
        "original_amount": str(original_total),
        "discount_amount": str(discount_total),
        "discount_percent": str(discount_percent),
        "payable_amount": str(payable_total),
    }

    order = db.execute(
        select(PackageOrder).where(PackageOrder.idempotency_key == idempotency_key).with_for_update()
    ).scalar_one_or_none()
    if order is not None:
        stored_signature = sorted(
            (item.get("package_plan_id"), item.get("selected_subject_id"), item.get("class_count"))
            for item in (order.pricing_snapshot or {}).get("items", [])
        )
        requested_signature = sorted(
            (str(plan.id), subject_id, pricing["class_count"])
            for plan, subject_id, pricing in priced_items
        )
        if (
            order.payer_id != payer.id
            or order.student_id != student_id
            or order.currency != currency
            or order.provider != provider
            or stored_signature != requested_signature
        ):
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="This cart checkout key is already associated with a different order")
        if order.status != "created":
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="This cart order can no longer be checked out")
        if order.provider_order_id:
            existing_payments = db.scalars(
                select(Payment).where(Payment.package_order_id == order.id).order_by(Payment.is_order_primary.desc(), Payment.created_at.asc())
            ).all()
            client_secret = None
            if provider == "stripe":
                client_secret = stripe_service.retrieve_payment_intent(order.provider_order_id).client_secret
            return {"order": order, "payments": existing_payments, "stripe_client_secret": client_secret}
    else:
        order = PackageOrder(
            payer_id=payer.id,
            student_id=student_id,
            currency=currency,
            provider=provider,
            status="created",
            amount=payable_total,
            original_amount=original_total,
            discount_amount=discount_total,
            discount_percent=discount_percent,
            pricing_snapshot=order_snapshot,
            idempotency_key=idempotency_key,
        )
        db.add(order)
        db.flush()

        payments = []
        for index, (plan, subject_id, pricing) in enumerate(priced_items):
            line_key = uuid.uuid5(order.id, f"{plan.id}:{subject_id}:{index}")
            payment_snapshot = {
                "version": pricing["pricing_version"],
                **snapshot_items[index],
            }
            payment = Payment(
                booking_id=None,
                package_id=None,
                package_plan_id=plan.id,
                package_order_id=order.id,
                is_order_primary=(index == 0),
                student_id=student_id,
                payer_id=payer.id,
                amount=pricing["payable_amount"],
                original_amount=pricing["original_amount"],
                discount_amount=pricing["discount_amount"],
                discount_percent=pricing["discount_percent"],
                pricing_snapshot=payment_snapshot,
                estimated_settlement_amount_inr=pricing["estimated_settlement_amount_inr"],
                settlement_currency="INR",
                fx_rate_to_inr=pricing["fx_rate_to_inr"],
                fx_rate_source=pricing["fx_source"],
                fx_rate_date=datetime.combine(pricing["fx_rate_to_inr_date"], datetime.min.time(), tzinfo=timezone.utc) if pricing["fx_rate_to_inr_date"] else None,
                package_class_count=pricing["class_count"],
                selected_subject_id=subject_id,
                currency=currency,
                provider=provider,
                status=PaymentStatus.created,
                idempotency_key=line_key,
            )
            db.add(payment)
            payments.append(payment)
        db.commit()
        db.refresh(order)

    payments = db.scalars(
        select(Payment).where(Payment.package_order_id == order.id).order_by(Payment.is_order_primary.desc(), Payment.created_at.asc())
    ).all()
    try:
        if provider == "razorpay":
            provider_order = razorpay_service.create_order(_minor_units(order.amount), currency, receipt=str(order.id))
            provider_order_id = provider_order["id"]
            stripe_client_secret = None
        else:
            intent = stripe_service.create_payment_intent(
                _minor_units(order.amount),
                currency.lower(),
                metadata={
                    "package_order_id": str(order.id),
                    "student_id": str(student_id),
                },
                idempotency_key=str(order.idempotency_key),
            )
            provider_order_id = intent.id
            stripe_client_secret = intent.client_secret

        order.provider_order_id = provider_order_id
        for payment in payments:
            payment.provider_order_id = provider_order_id
        db.commit()
        db.refresh(order)
        return {"order": order, "payments": payments, "stripe_client_secret": stripe_client_secret}
    except Exception as exc:
        db.rollback()
        order = db.get(PackageOrder, order.id)
        if order is not None and order.status == "created":
            order.status = "failed"
            for payment in db.scalars(select(Payment).where(Payment.package_order_id == order.id)).all():
                payment.status = PaymentStatus.failed
            db.commit()
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Unable to create consolidated payment with the selected provider") from exc


def activate_package_order(db: Session, *, order: PackageOrder, provider_payment_id: str) -> int:
    """Activate every entitlement in a paid cart in the same database transaction."""
    order = db.execute(
        select(PackageOrder).where(PackageOrder.id == order.id).with_for_update()
    ).scalar_one()
    payments = db.scalars(
        select(Payment).where(Payment.package_order_id == order.id).order_by(Payment.created_at.asc()).with_for_update()
    ).all()
    if not payments:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Package order has no purchase lines")
    if sum((Decimal(str(payment.amount)) for payment in payments), Decimal("0.00")) != Decimal(str(order.amount)):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Package order line totals do not match the order total")
    if order.status == "paid":
        return len(payments)
    if order.status != "created":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Package order is not awaiting payment")
    for payment in payments:
        activate_package_from_payment(db, payment_id=payment.id, provider_payment_id=provider_payment_id)
    order.status = "paid"
    order.provider_payment_id = provider_payment_id
    db.flush()
    return len(payments)
