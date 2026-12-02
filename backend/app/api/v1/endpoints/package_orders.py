import uuid
from decimal import Decimal, ROUND_HALF_UP

from fastapi import APIRouter, Depends, HTTPException, Response, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.dependencies import get_current_user
from app.db.session import get_db
from app.models.package import PackagePlan
from app.models.package_order import PackageOrder
from app.models.payment import Payment, PaymentStatus
from app.models.student import ParentStudentLink
from app.models.teacher import Subject
from app.models.user import User, UserRole
from app.schemas.package_order import PackageOrderCheckoutRequest, PackageOrderCheckoutResponse, PackageOrderRazorpayVerifyRequest
from app.services import razorpay_service
from app.services.invoice_pdf import render_package_order_invoice
from app.services.package_order_service import activate_package_order, create_package_order
from app.services.package_payment_service import activate_package_from_payment


router = APIRouter()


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


def _can_access_order(current_user: User, order: PackageOrder, db: Session) -> bool:
    if order.payer_id == current_user.id:
        return True
    if current_user.role == UserRole.parent:
        return db.get(ParentStudentLink, (current_user.id, order.student_id)) is not None
    return False


def _minor_units(amount) -> int:
    return int((Decimal(str(amount)) * Decimal("100")).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def _order_response(result: dict) -> PackageOrderCheckoutResponse:
    order = result["order"]
    is_razorpay = order.provider == "razorpay"
    return PackageOrderCheckoutResponse(
        order_id=order.id,
        provider=order.provider,
        amount=Decimal(str(order.amount)),
        original_amount=Decimal(str(order.original_amount)),
        discount_amount=Decimal(str(order.discount_amount)),
        discount_percent=Decimal(str(order.discount_percent)),
        currency=order.currency,
        item_count=len(result["payments"]),
        razorpay_order_id=order.provider_order_id if is_razorpay else None,
        razorpay_key_id=settings.RAZORPAY_KEY_ID if is_razorpay else None,
        razorpay_amount=_minor_units(order.amount) if is_razorpay else None,
        stripe_client_secret=result.get("stripe_client_secret"),
        stripe_publishable_key=settings.STRIPE_PUBLISHABLE_KEY if order.provider == "stripe" else None,
        stripe_amount=_minor_units(order.amount) if order.provider == "stripe" else None,
    )


@router.post("/checkout", response_model=PackageOrderCheckoutResponse, status_code=status.HTTP_201_CREATED)
def checkout_package_cart(
    payload: PackageOrderCheckoutRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    student_id = _resolve_student_id(current_user, payload.student_id, db)
    result = create_package_order(
        db,
        payer=current_user,
        student_id=student_id,
        items=payload.items,
        currency=payload.currency,
        provider=payload.provider,
        idempotency_key=payload.idempotency_key,
    )
    return _order_response(result)


@router.post("/{order_id}/razorpay/verify")
def verify_package_order_razorpay(
    order_id: uuid.UUID,
    payload: PackageOrderRazorpayVerifyRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    order = db.execute(select(PackageOrder).where(PackageOrder.id == order_id).with_for_update()).scalar_one_or_none()
    if order is None or not _can_access_order(current_user, order, db):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Package order not found")
    if order.provider != "razorpay":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="This order does not use Razorpay")
    if order.status == "paid":
        return {"status": "already_confirmed", "order_id": str(order.id)}
    if order.provider_order_id != payload.razorpay_order_id:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Razorpay order does not match this package order")

    payment_id = payload.razorpay_payment_id
    signature = payload.razorpay_signature
    if not payment_id or not signature or not razorpay_service.verify_signature(order.provider_order_id, payment_id, signature):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Payment verification failed")

    provider_order = razorpay_service.fetch_order(order.provider_order_id)
    provider_payment = razorpay_service.fetch_payment(payment_id)
    expected_amount = _minor_units(order.amount)
    if (
        provider_order.get("amount") != expected_amount
        or str(provider_order.get("currency", "")).upper() != order.currency.upper()
        or provider_payment.get("order_id") != order.provider_order_id
        or provider_payment.get("status") != "captured"
        or provider_payment.get("amount") != expected_amount
        or str(provider_payment.get("currency", "")).upper() != order.currency.upper()
    ):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Razorpay has not confirmed the full cart payment")

    activated_count = activate_package_order(db, order=order, provider_payment_id=payment_id)
    db.commit()
    return {"status": "confirmed", "order_id": str(order.id), "activated_packages": activated_count}


@router.get("/{order_id}/status")
def get_package_order_status(
    order_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    order = db.get(PackageOrder, order_id)
    if order is None or not _can_access_order(current_user, order, db):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Package order not found")
    payments = db.scalars(select(Payment).where(Payment.package_order_id == order.id)).all()
    return {
        "status": order.status,
        "order_id": str(order.id),
        "package_count": len(payments),
        "activated_packages": sum(1 for payment in payments if payment.status == PaymentStatus.paid and payment.package_id is not None),
    }


@router.get("/{order_id}/invoice.pdf")
def download_package_order_invoice(
    order_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    order = db.get(PackageOrder, order_id)
    if order is None or not _can_access_order(current_user, order, db):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Package order not found")
    if order.status != "paid":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="An invoice is available only after all packages are activated")
    payments = db.scalars(select(Payment).where(Payment.package_order_id == order.id).order_by(Payment.created_at.asc())).all()
    payer = db.get(User, order.payer_id)
    student = db.get(User, order.student_id)
    lines = []
    for payment in payments:
        plan = db.get(PackagePlan, payment.package_plan_id)
        subject = db.get(Subject, payment.selected_subject_id) if payment.selected_subject_id else None
        if plan is None:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="A package in this order is no longer available")
        lines.append({"label": f"{plan.name} · {subject.name if subject else 'Subject not specified'}", "class_count": payment.package_class_count or plan.class_count})
    pdf = render_package_order_invoice(order, payments, payer_name=payer.full_name if payer else "Account holder", student_name=student.full_name if student else None, package_lines=lines)
    return Response(content=pdf, media_type="application/pdf", headers={"Content-Disposition": f'attachment; filename="dexmy-invoice-order-{order.id}.pdf"'})
