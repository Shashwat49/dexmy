import uuid

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from app.core.dependencies import get_current_user
from app.db.session import get_db
from app.models.package import PackageCart, PackageCartItem, PackagePlan
from app.models.teacher import Subject
from app.models.user import User, UserRole
from app.services.package_payment_service import get_package_plan, validate_package_selection

router = APIRouter()


class CartItemInput(BaseModel):
    package_plan_id: uuid.UUID
    selected_subject_id: int = Field(ge=1)


class CartMergeRequest(BaseModel):
    items: list[CartItemInput] = Field(default_factory=list, max_length=30)


def _ensure_customer(user: User) -> None:
    if user.role not in (UserRole.student, UserRole.parent):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Only students and parents can use a package cart")


def _cart_payload(cart: PackageCart | None) -> dict:
    if cart is None:
        return {"items": [], "currency": None}
    return {
        "currency": cart.currency,
        "items": [
            {
                "key": f"{item.package_plan_id}:{item.selected_subject_id}:{cart.currency}",
                "package_plan_id": str(item.package_plan_id),
                "subject_id": item.selected_subject_id,
                "currency": cart.currency,
                "package_name": item.package_plan.name,
                "class_count": item.package_plan.class_count,
                "price": str(item.package_plan.price),
                "added_at": item.added_at.isoformat() if item.added_at else None,
            }
            for item in cart.items
        ],
    }


@router.get("")
def get_package_cart(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    _ensure_customer(current_user)
    cart = db.execute(
        select(PackageCart)
        .options(
            selectinload(PackageCart.items).selectinload(PackageCartItem.package_plan),
            selectinload(PackageCart.items).selectinload(PackageCartItem.subject),
        )
        .where(PackageCart.owner_id == current_user.id)
    ).scalar_one_or_none()
    return _cart_payload(cart)


@router.put("/merge")
def merge_package_cart(
    payload: CartMergeRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Merge a device cart into the account cart after authentication.

    The owner row serializes first-cart creation and merge operations for the
    same account. Package and subject eligibility is revalidated server-side.
    """
    _ensure_customer(current_user)

    # Serialize concurrent cart creation/merge requests for this account.
    db.execute(select(User.id).where(User.id == current_user.id).with_for_update()).scalar_one()

    cart = db.execute(
        select(PackageCart)
        .options(selectinload(PackageCart.items))
        .where(PackageCart.owner_id == current_user.id)
        .with_for_update()
    ).scalar_one_or_none()

    incoming: list[tuple[PackagePlan, int]] = []
    seen: set[tuple[uuid.UUID, int]] = set()
    requested_currency: str | None = None

    for entry in payload.items:
        key = (entry.package_plan_id, entry.selected_subject_id)
        if key in seen:
            continue
        seen.add(key)
        plan = get_package_plan(db, entry.package_plan_id)
        validate_package_selection(db, plan, currency=plan.currency, subject_id=entry.selected_subject_id)
        if db.get(Subject, entry.selected_subject_id) is None:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Selected subject does not exist")
        if requested_currency is None:
            requested_currency = plan.currency
        elif requested_currency != plan.currency:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="A cart can contain packages in one currency only")

        if cart is not None and cart.currency != plan.currency and cart.items:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Your saved cart uses {cart.currency}. Complete or clear that cart before adding {plan.currency} packages.",
            )
        incoming.append((plan, entry.selected_subject_id))

    if cart is None and incoming:
        cart = PackageCart(owner_id=current_user.id, currency=requested_currency)
        db.add(cart)
        db.flush()
    elif cart is not None and not cart.items and requested_currency:
        cart.currency = requested_currency

    if cart is not None:
        existing = {(item.package_plan_id, item.selected_subject_id) for item in cart.items}
        for plan, subject_id in incoming:
            key = (plan.id, subject_id)
            if key in existing:
                continue
            if len(existing) >= 30:
                raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="A cart can contain at most 30 package selections")
            cart.items.append(PackageCartItem(package_plan_id=plan.id, selected_subject_id=subject_id))
            existing.add(key)

    db.commit()
    if cart is None:
        return {"items": [], "currency": None}

    refreshed = db.execute(
        select(PackageCart)
        .options(
            selectinload(PackageCart.items).selectinload(PackageCartItem.package_plan),
            selectinload(PackageCart.items).selectinload(PackageCartItem.subject),
        )
        .where(PackageCart.id == cart.id)
    ).scalar_one()
    return _cart_payload(refreshed)


@router.delete("")
def clear_package_cart(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    _ensure_customer(current_user)
    cart = db.execute(
        select(PackageCart).where(PackageCart.owner_id == current_user.id).with_for_update()
    ).scalar_one_or_none()
    if cart is not None:
        db.delete(cart)
        db.commit()
    return {"items": [], "currency": None}
