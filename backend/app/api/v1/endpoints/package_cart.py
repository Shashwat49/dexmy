import uuid

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from app.core.config import settings
from app.core.dependencies import get_current_user
from app.db.session import get_db
from app.models.package import PackageCart, PackageCartItem, PackagePlan
from app.models.teacher import Subject
from app.models.user import User, UserRole
from app.services.package_payment_service import get_package_plan, validate_package_selection
from app.services.package_pricing_service import resolve_package_class_count

router = APIRouter()


class CartItemInput(BaseModel):
    package_plan_id: uuid.UUID
    selected_subject_id: int = Field(ge=1)
    class_count: int | None = Field(default=None, ge=25, le=500)
    currency: str | None = Field(default=None, pattern="^(INR|USD|GBP|EUR)$")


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
                "class_count": item.class_count_override or (settings.PACKAGE_CUSTOM_MIN_CLASSES if item.package_plan.is_custom else item.package_plan.class_count),
                "is_custom": item.package_plan.is_custom,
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

    incoming: list[tuple[PackagePlan, int, int]] = []
    seen: set[tuple[uuid.UUID, int]] = set()
    requested_currency: str | None = None

    for entry in payload.items:
        key = (entry.package_plan_id, entry.selected_subject_id)
        if key in seen:
            continue
        seen.add(key)
        plan = get_package_plan(db, entry.package_plan_id)
        selected_currency = entry.currency or plan.currency
        validate_package_selection(db, plan, currency=selected_currency, subject_id=entry.selected_subject_id)
        try:
            quantity = resolve_package_class_count(plan, entry.class_count)
        except ValueError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        if db.get(Subject, entry.selected_subject_id) is None:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Selected subject does not exist")
        if requested_currency is None:
            requested_currency = selected_currency
        elif requested_currency != selected_currency:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="A cart can contain packages in one currency only")

        if cart is not None and cart.currency != selected_currency and cart.items:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Your saved cart uses {cart.currency}. Complete or clear that cart before adding {selected_currency} packages.",
            )
        incoming.append((plan, entry.selected_subject_id, quantity))

    if cart is None and incoming:
        cart = PackageCart(owner_id=current_user.id, currency=requested_currency)
        db.add(cart)
        db.flush()
    elif cart is not None and not cart.items and requested_currency:
        cart.currency = requested_currency

    if cart is not None:
        existing_items = {(item.package_plan_id, item.selected_subject_id): item for item in cart.items}
        for plan, subject_id, quantity in incoming:
            key = (plan.id, subject_id)
            if key in existing_items:
                existing_items[key].class_count_override = quantity if plan.is_custom else None
                continue
            if len(existing_items) >= 30:
                raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="A cart can contain at most 30 package selections")
            cart.items.append(PackageCartItem(
                package_plan_id=plan.id,
                selected_subject_id=subject_id,
                class_count_override=quantity if plan.is_custom else None,
            ))
            existing_items[key] = cart.items[-1]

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



@router.put("")
def replace_package_cart(
    payload: CartMergeRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Replace the account cart with the current device cart after initial merge."""
    _ensure_customer(current_user)
    db.execute(select(User.id).where(User.id == current_user.id).with_for_update()).scalar_one()
    cart = db.execute(
        select(PackageCart)
        .options(selectinload(PackageCart.items))
        .where(PackageCart.owner_id == current_user.id)
        .with_for_update()
    ).scalar_one_or_none()

    validated: dict[tuple[uuid.UUID, int], tuple[PackagePlan, int]] = {}
    currencies: set[str] = set()
    for entry in payload.items:
        key = (entry.package_plan_id, entry.selected_subject_id)
        if key in validated:
            continue
        plan = get_package_plan(db, entry.package_plan_id)
        selected_currency = entry.currency or plan.currency
        validate_package_selection(db, plan, currency=selected_currency, subject_id=entry.selected_subject_id)
        try:
            quantity = resolve_package_class_count(plan, entry.class_count)
        except ValueError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        if db.get(Subject, entry.selected_subject_id) is None:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Selected subject does not exist")
        validated[key] = (plan, quantity)
        currencies.add(selected_currency)

    if len(currencies) > 1:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="A cart can contain packages in one currency only")

    if not validated:
        if cart is not None:
            db.delete(cart)
            db.commit()
        return {"items": [], "currency": None}

    if len(validated) > 30:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="A cart can contain at most 30 package selections")

    currency = next(iter(currencies))
    if cart is None:
        cart = PackageCart(owner_id=current_user.id, currency=currency)
        db.add(cart)
        db.flush()
    else:
        cart.currency = currency

    desired = set(validated)
    for item in list(cart.items):
        if (item.package_plan_id, item.selected_subject_id) not in desired:
            cart.items.remove(item)

    existing_items = {(item.package_plan_id, item.selected_subject_id): item for item in cart.items}
    for (plan_id, subject_id), (plan, quantity) in validated.items():
        if (plan_id, subject_id) in existing_items:
            existing_items[(plan_id, subject_id)].class_count_override = quantity if plan.is_custom else None
        else:
            cart.items.append(PackageCartItem(
                package_plan_id=plan_id,
                selected_subject_id=subject_id,
                class_count_override=quantity if plan.is_custom else None,
            ))

    db.commit()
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
