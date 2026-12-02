from decimal import Decimal, ROUND_HALF_UP

from app.core.config import settings


CENT = Decimal("0.01")


def resolve_package_class_count(package_plan, requested_count: int | None = None) -> int:
    """Resolve a requested quantity without allowing clients to resize fixed plans."""
    if not package_plan.is_custom:
        if requested_count is not None and requested_count != package_plan.class_count:
            raise ValueError("Class quantity cannot be changed for this package")
        return package_plan.class_count

    count = settings.PACKAGE_CUSTOM_MIN_CLASSES if requested_count is None else requested_count
    minimum = settings.PACKAGE_CUSTOM_MIN_CLASSES
    maximum = settings.PACKAGE_CUSTOM_MAX_CLASSES
    if count < minimum or count > maximum:
        raise ValueError(f"Custom packages must contain between {minimum} and {maximum} classes")
    return count


def calculate_package_pricing(package_plan, class_count: int | None = None) -> dict:
    """Calculate a reproducible package price from the server-owned per-class rate."""
    quantity = resolve_package_class_count(package_plan, class_count)
    original_amount = (Decimal(str(package_plan.price)) * quantity).quantize(CENT, rounding=ROUND_HALF_UP)
    discount_percent = Decimal(str(settings.PACKAGE_DISCOUNT_PERCENT))
    if discount_percent < 0 or discount_percent > 100:
        raise ValueError("PACKAGE_DISCOUNT_PERCENT must be between 0 and 100")
    discount_amount = (original_amount * discount_percent / Decimal("100")).quantize(CENT, rounding=ROUND_HALF_UP)
    payable_amount = (original_amount - discount_amount).quantize(CENT, rounding=ROUND_HALF_UP)
    return {
        "class_count": quantity,
        "currency": package_plan.currency,
        "unit_price": Decimal(str(package_plan.price)).quantize(CENT, rounding=ROUND_HALF_UP),
        "original_amount": original_amount,
        "discount_percent": discount_percent,
        "discount_amount": discount_amount,
        "payable_amount": payable_amount,
        "pricing_version": "2026-12-02-v1",
    }
