import uuid
from decimal import ROUND_HALF_UP, Decimal

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.dependencies import get_current_user
from app.db.session import get_db
from app.models.booking import Booking, BookingStatus
from app.models.external_class_record import ExternalClassRecord
from app.models.package import PackagePlan, StudentPackage
from app.models.package_order import PackageOrder
from app.models.payment import Payment, PaymentStatus
from app.models.student import ParentStudentLink
from app.models.teacher import Subject
from app.models.user import User, UserRole
from app.schemas.package_payment import (
    PackageCheckoutRequest,
    PackageCheckoutResponse,
    PackageRazorpayVerifyRequest,
)
from app.services import razorpay_service, stripe_service
from app.services.invoice_pdf import render_payment_invoice
from app.services.package_order_service import activate_package_order
from app.services.package_payment_service import (
    activate_package_from_payment,
    get_or_create_payment,
    get_package_plan,
    validate_package_selection,
)

router = APIRouter()


def _minor_units(amount) -> int:
    return int((Decimal(str(amount)) * Decimal("100")).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def _payment_provider(payment: Payment) -> str:
    provider = payment.provider
    return provider.value if hasattr(provider, "value") else str(provider)


def _resolve_student_id(current_user: User, requested_student_id: uuid.UUID | None, db: Session) -> uuid.UUID:
    if current_user.role == UserRole.student:
        if requested_student_id is not None and requested_student_id != current_user.id:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Students can only purchase packages for themselves")
        return current_user.id
    if current_user.role == UserRole.parent:
        if requested_student_id is None:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="student_id is required for a parent purchase")
        if db.get(ParentStudentLink, (current_user.id, requested_student_id)) is None:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="You are not linked to this student")
        return requested_student_id
    raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Only students or parents can purchase packages")


def _can_access_payment(current_user: User, payment: Payment, db: Session) -> bool:
    if payment.payer_id == current_user.id:
        return True
    if current_user.role == UserRole.parent and payment.student_id is not None:
        return db.get(ParentStudentLink, (current_user.id, payment.student_id)) is not None
    return False


def _response_for_payment(payment: Payment, plan, *, razorpay_order_id=None, stripe_client_secret=None, razorpay_amount=None, stripe_amount=None):
    return PackageCheckoutResponse(
        payment_id=payment.id,
        package_plan_id=plan.id,
        provider=_payment_provider(payment),
        amount=Decimal(str(payment.amount)),
        original_amount=Decimal(str(payment.original_amount)) if payment.original_amount is not None else None,
        discount_amount=Decimal(str(payment.discount_amount)) if payment.discount_amount is not None else None,
        discount_percent=Decimal(str(payment.discount_percent)) if payment.discount_percent is not None else None,
        estimated_settlement_amount_inr=Decimal(str(payment.estimated_settlement_amount_inr)) if payment.estimated_settlement_amount_inr is not None else None,
        fx_rate_to_inr=Decimal(str(payment.fx_rate_to_inr)) if payment.fx_rate_to_inr is not None else None,
        fx_rate_source=payment.fx_rate_source,
        fx_rate_date=payment.fx_rate_date.isoformat() if payment.fx_rate_date else None,
        currency=payment.currency,
        razorpay_order_id=razorpay_order_id,
        razorpay_key_id=settings.RAZORPAY_KEY_ID if razorpay_order_id else None,
        razorpay_amount=razorpay_amount,
        stripe_client_secret=stripe_client_secret,
        stripe_publishable_key=settings.STRIPE_PUBLISHABLE_KEY if stripe_client_secret else None,
        stripe_amount=stripe_amount,
    )


@router.post("/checkout", response_model=PackageCheckoutResponse, status_code=status.HTTP_201_CREATED)
def package_checkout(
    payload: PackageCheckoutRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    student_id = _resolve_student_id(current_user, payload.student_id, db)
    plan = get_package_plan(db, payload.package_plan_id)
    validate_package_selection(db, plan, currency=payload.currency, subject_id=payload.selected_subject_id)

    payment = get_or_create_payment(
        db,
        payer_id=current_user.id,
        student_id=student_id,
        package_plan=plan,
        provider=payload.provider,
        idempotency_key=payload.idempotency_key,
        selected_subject_id=payload.selected_subject_id,
        class_count=payload.class_count,
        currency=payload.currency,
    )

    if payment.status == PaymentStatus.paid:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="This package payment has already been completed")

    if payment.provider_order_id:
        if _payment_provider(payment) == "razorpay":
            return _response_for_payment(
                payment,
                plan,
                razorpay_order_id=payment.provider_order_id,
                razorpay_amount=_minor_units(payment.amount),
            )
        intent = stripe_service.retrieve_payment_intent(payment.provider_order_id)
        return _response_for_payment(
            payment,
            plan,
            stripe_client_secret=intent.client_secret,
            stripe_amount=_minor_units(payment.amount),
        )

    try:
        if payload.provider == "razorpay":
            amount_paise = _minor_units(payment.amount)
            order = razorpay_service.create_order(amount_paise, payment.currency, receipt=str(payment.id))
            payment.provider_order_id = order["id"]
            db.commit()
            return _response_for_payment(
                payment,
                plan,
                razorpay_order_id=order["id"],
                razorpay_amount=amount_paise,
            )

        amount_cents = _minor_units(payment.amount)
        intent = stripe_service.create_payment_intent(
            amount_cents,
            "usd",
            metadata={
                "payment_id": str(payment.id),
                "package_plan_id": str(plan.id),
                "student_id": str(student_id),
            },
            idempotency_key=str(payload.idempotency_key),
        )
        payment.provider_order_id = intent.id
        db.commit()
        return _response_for_payment(
            payment,
            plan,
            stripe_client_secret=intent.client_secret,
            stripe_amount=amount_cents,
        )
    except Exception:
        db.rollback()
        payment = db.get(Payment, payment.id)
        if payment is not None and payment.status == PaymentStatus.created:
            payment.status = PaymentStatus.failed
            db.commit()
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Unable to create payment with the selected provider")


@router.post("/razorpay/verify")
def verify_package_razorpay(
    payload: PackageRazorpayVerifyRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    payment = db.get(Payment, payload.payment_id)
    if (
        payment is None
        or _payment_provider(payment) != "razorpay"
        or not _can_access_payment(current_user, payment, db)
    ):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Payment not found")
    if payment.status == PaymentStatus.paid:
        return {"status": "already_confirmed"}
    if payment.provider_order_id != payload.razorpay_order_id:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Order does not match payment")
    if not razorpay_service.verify_signature(payload.razorpay_order_id, payload.razorpay_payment_id, payload.razorpay_signature):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Payment verification failed")

    order = razorpay_service.fetch_order(payload.razorpay_order_id)
    provider_payment = razorpay_service.fetch_payment(payload.razorpay_payment_id)
    expected_amount = _minor_units(payment.amount)
    if order.get("amount") != expected_amount or str(order.get("currency", "")).upper() != payment.currency.upper():
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Payment amount or currency does not match the package")
    if provider_payment.get("order_id") != payload.razorpay_order_id or provider_payment.get("status") != "captured" or provider_payment.get("amount") != expected_amount or str(provider_payment.get("currency", "")).upper() != payment.currency.upper():
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Razorpay has not confirmed a captured payment for this order")

    activate_package_from_payment(db, payment_id=payment.id, provider_payment_id=payload.razorpay_payment_id)
    db.commit()
    return {"status": "confirmed"}


@router.post("/stripe/webhook")
async def package_stripe_webhook(request: Request, db: Session = Depends(get_db)):
    payload = await request.body()
    signature = request.headers.get("stripe-signature")
    if not signature or not settings.STRIPE_WEBHOOK_SECRET:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Stripe webhook is not configured")
    try:
        event = stripe_service.construct_webhook_event(payload, signature)
    except Exception:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid webhook signature")

    if event["type"] in ("payment_intent.succeeded", "payment_intent.payment_failed"):
        intent = event["data"]["object"]
        metadata = intent.get("metadata") or {}
        if metadata.get("package_order_id"):
            try:
                order_uuid = uuid.UUID(metadata["package_order_id"])
            except (TypeError, ValueError):
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid package order metadata")
            package_order = db.execute(
                select(PackageOrder).where(PackageOrder.id == order_uuid).with_for_update()
            ).scalar_one_or_none()
            if package_order is None:
                raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="Package order is not committed yet")
            if package_order.provider != "stripe" or package_order.provider_order_id not in (None, intent["id"]):
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="PaymentIntent does not match the package order")
            package_order.provider_order_id = intent["id"]
            if event["type"] == "payment_intent.payment_failed":
                if package_order.status == "created":
                    package_order.status = "failed"
                    for line in db.scalars(select(Payment).where(Payment.package_order_id == package_order.id)).all():
                        if line.status != PaymentStatus.paid:
                            line.status = PaymentStatus.failed
                    db.commit()
                return {"received": True}
            expected_amount = _minor_units(package_order.amount)
            if intent.get("amount") != expected_amount or intent.get("currency") != package_order.currency.lower():
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Payment amount or currency mismatch")
            activate_package_order(db, order=package_order, provider_payment_id=intent["id"])
            db.commit()
            return {"received": True}

        payment = db.execute(
            select(Payment).where(Payment.provider_order_id == intent["id"]).with_for_update()
        ).scalar_one_or_none()

        # Stripe can deliver the webhook before checkout commits provider_order_id.
        # Resolve the pre-created payment by the signed PaymentIntent metadata so
        # the event is not acknowledged and lost during that short race.
        if payment is None and metadata.get("payment_id"):
            try:
                metadata_payment_id = uuid.UUID(metadata["payment_id"])
            except (TypeError, ValueError):
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid payment metadata")
            payment = db.execute(
                select(Payment).where(Payment.id == metadata_payment_id).with_for_update()
            ).scalar_one_or_none()
            if payment is None:
                raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="Package payment record is not committed yet")
            if payment.provider_order_id not in (None, intent["id"]):
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="PaymentIntent does not match the package payment")
            payment.provider_order_id = intent["id"]

        if payment is None:
            return {"received": True}
        if _payment_provider(payment) != "stripe":
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Payment provider mismatch")
        if metadata.get("payment_id") and metadata["payment_id"] != str(payment.id):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Payment metadata mismatch")

        if payment.status != PaymentStatus.paid:
            if event["type"] == "payment_intent.payment_failed":
                payment.status = PaymentStatus.failed
                db.commit()
                return {"received": True}
                
            expected_amount = _minor_units(payment.amount)
            if intent.get("amount") != expected_amount or intent.get("currency") != payment.currency.lower():
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Payment amount or currency mismatch")
            try:
                activate_package_from_payment(db, payment_id=payment.id, provider_payment_id=intent["id"])
            except HTTPException as exc:
                if exc.status_code == status.HTTP_409_CONFLICT and "previous per-class checkout amount" in str(exc.detail):
                    payment.status = PaymentStatus.failed
                    db.commit()
                    return {"received": True}
                raise
            db.commit()

    return {"received": True}


@router.get("/{payment_id}/invoice.pdf")
def download_package_invoice(
    payment_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    payment = db.get(Payment, payment_id)
    if payment is None or payment.package_plan_id is None or not _can_access_payment(current_user, payment, db):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Payment not found")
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


@router.get("/{payment_id}/status")
def get_package_payment_status(
    payment_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    payment = db.get(Payment, payment_id)
    if payment is None or payment.package_plan_id is None or not _can_access_payment(current_user, payment, db):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Payment not found")
    package = db.get(StudentPackage, payment.package_id) if payment.package_id else None
    return {
        "status": payment.status.value,
        "package_active": bool(package and package.status == "active"),
        "payment_id": str(payment.id),
    }


@router.get("/entitlements")
def list_package_entitlements(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Return itemized package balances for a student or their linked parent."""
    if current_user.role == UserRole.student:
        student_ids = [current_user.id]
    elif current_user.role == UserRole.parent:
        student_ids = db.scalars(
            select(ParentStudentLink.student_id).where(ParentStudentLink.parent_id == current_user.id)
        ).all()
    else:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only students and parents can view package entitlements",
        )

    if not student_ids:
        return {"items": []}

    rows = db.execute(
        select(StudentPackage, PackagePlan, User.full_name, User.email, Payment)
        .join(PackagePlan, PackagePlan.id == StudentPackage.package_plan_id)
        .join(User, User.id == StudentPackage.student_id)
        .outerjoin(Payment, Payment.id == StudentPackage.payment_id)
        .where(StudentPackage.student_id.in_(student_ids))
        .order_by(StudentPackage.purchased_at.desc(), StudentPackage.id.asc())
    ).all()

    items = []
    for package, plan, student_name, student_email, payment in rows:
        selected_subject = db.get(Subject, package.selected_subject_id) if package.selected_subject_id is not None else None
        subject_ids = sorted({subject.id for subject in plan.subjects} | ({package.selected_subject_id} if package.selected_subject_id is not None else set()))
        subject_map = {subject.id: {"id": subject.id, "name": subject.name} for subject in plan.subjects}
        if selected_subject is not None:
            subject_map[selected_subject.id] = {"id": selected_subject.id, "name": selected_subject.name}
        subjects = sorted(subject_map.values(), key=lambda subject: subject["name"].casefold())
        scheduled_classes = db.scalar(
            select(func.count(Booking.id)).where(
                Booking.student_package_id == package.id,
                Booking.status.in_([BookingStatus.pending, BookingStatus.confirmed]),
            )
        ) or 0
        classes_scheduled_total = db.scalar(
            select(func.count(Booking.id)).where(
                Booking.student_package_id == package.id,
                Booking.status.in_([
                    BookingStatus.pending,
                    BookingStatus.confirmed,
                    BookingStatus.completed,
                    BookingStatus.no_show,
                ]),
            )
        ) or 0
        record_rows = db.execute(
            select(ExternalClassRecord, User.full_name)
            .join(User, User.id == ExternalClassRecord.teacher_id)
            .where(ExternalClassRecord.student_package_id == package.id)
            .order_by(ExternalClassRecord.started_at.desc())
            .limit(100)
        ).all()
        class_records = [
            {
                "id": str(record.id),
                "subject": record.subject,
                "topic": record.topic,
                "started_at": record.started_at.isoformat() if record.started_at else None,
                "ended_at": record.ended_at.isoformat() if record.ended_at else None,
                "duration_minutes": record.duration_minutes,
                "status": record.status,
                "teacher_name": teacher_name,
                "teacher_notes": record.teacher_notes,
                "homework": record.homework,
            }
            for record, teacher_name in record_rows
        ]
        completed_classes = db.scalar(
            select(func.count(ExternalClassRecord.id)).where(
                ExternalClassRecord.student_package_id == package.id,
                ExternalClassRecord.status == "completed",
            )
        ) or 0

        items.append({
            "id": str(package.id),
            "student_id": str(package.student_id),
            "student_name": student_name,
            "student_email": student_email,
            "payment_id": str(package.payment_id) if package.payment_id else None,
            "package_plan_id": str(package.package_plan_id),
            "package_name": plan.name,
            "selected_subject_id": package.selected_subject_id,
            "selected_subject_name": selected_subject.name if selected_subject else None,
            "subject_ids": subject_ids,
            "subjects": subjects,
            "total_classes": package.total_classes,
            "classes_used": package.classes_used,
            "completed_classes": completed_classes,
            "scheduled_classes": scheduled_classes,
            "classes_scheduled_total": classes_scheduled_total,
            "class_records": class_records,
            "classes_remaining": (
                None if package.is_unlimited else max(0, package.total_classes - package.classes_used)
            ),
            "is_unlimited": package.is_unlimited,
            "progress_percent": (
                None
                if package.is_unlimited or package.total_classes <= 0
                else min(100, round(package.classes_used * 100 / package.total_classes, 1))
            ),
            "status": package.status,
            "purchased_at": package.purchased_at.isoformat() if package.purchased_at else None,
            "expires_at": package.expires_at.isoformat() if package.expires_at else None,
            "amount": str(payment.amount) if payment else None,
            "currency": payment.currency if payment else plan.currency,
        })

    return {"items": items}


@router.get("/history")
def get_payment_history(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if current_user.role not in (UserRole.student, UserRole.parent):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Only students and parents can view payment history")

    query = (
        select(Payment, PackagePlan.name.label("package_name"))
        .outerjoin(PackagePlan, Payment.package_plan_id == PackagePlan.id)
        .order_by(Payment.created_at.desc())
    )

    if current_user.role == UserRole.student:
        query = query.where(
            (Payment.student_id == current_user.id) | (Payment.payer_id == current_user.id)
        )
    else:
        linked_student_ids = db.scalars(
            select(ParentStudentLink.student_id).where(ParentStudentLink.parent_id == current_user.id)
        ).all()
        query = query.where(
            (Payment.payer_id == current_user.id) | (Payment.student_id.in_(linked_student_ids))
        )

    results = db.execute(query).all()
    items = []
    for payment, package_name in results:
        items.append({
            "id": str(payment.id),
            "package_name": package_name or ("Class Booking" if payment.booking_id else "Tutoring Package"),
            "amount": float(payment.amount),
            "original_amount": float(payment.original_amount) if payment.original_amount is not None else float(payment.amount),
            "discount_amount": float(payment.discount_amount) if payment.discount_amount is not None else 0.0,
            "discount_percent": float(payment.discount_percent) if payment.discount_percent is not None else 0.0,
            "package_class_count": payment.package_class_count,
            "currency": payment.currency,
            "provider": payment.provider.value if hasattr(payment.provider, "value") else str(payment.provider),
            "provider_payment_id": payment.provider_payment_id or payment.provider_order_id,
            "status": payment.status.value if hasattr(payment.status, "value") else str(payment.status),
            "invoice_available": payment.package_plan_id is not None and payment.status == PaymentStatus.paid,
            "created_at": payment.created_at.isoformat() if payment.created_at else None,
        })
    return items
