from datetime import date
from functools import lru_cache
from decimal import Decimal, ROUND_HALF_UP

import requests

from app.core.config import settings


CENT = Decimal("0.01")
SUPPORTED_CURRENCIES = {"INR", "USD", "GBP", "EUR"}


def get_fx_rate(base_currency: str, quote_currency: str) -> tuple[Decimal, date]:
    return _get_fx_rate(base_currency.upper(), quote_currency.upper(), date.today())


@lru_cache(maxsize=64)
def _get_fx_rate(base: str, quote: str, cache_date: date) -> tuple[Decimal, date]:
    """Fetch a dated reference FX rate; cache it once per day and fail closed when stale."""
    if base == quote:
        return Decimal("1"), date.today()

    response = requests.get(
        f"{settings.FX_API_BASE_URL.rstrip('/')}/rate/{base.lower()}/{quote.lower()}",
        timeout=5,
    )
    response.raise_for_status()
    payload = response.json()
    if payload.get("base", "").upper() != base or payload.get("quote", "").upper() != quote:
        raise ValueError("FX provider returned a mismatched currency pair")

    rate = Decimal(str(payload.get("rate")))
    rate_date = date.fromisoformat(payload["date"])
    if rate <= 0:
        raise ValueError("FX provider returned an invalid exchange rate")
    if (date.today() - rate_date).days > settings.FX_RATE_MAX_AGE_DAYS:
        raise ValueError("The latest reference FX rate is too old to create a checkout quote")
    return rate, rate_date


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


def calculate_package_pricing(
    package_plan,
    class_count: int | None = None,
    *,
    currency: str | None = None,
    fx_rates: dict | None = None,
) -> dict:
    """Calculate a server-owned price and retain the dated FX inputs used for it."""
    quantity = resolve_package_class_count(package_plan, class_count)
    target_currency = (currency or package_plan.currency).upper()
    base_currency = package_plan.currency.upper()
    if target_currency not in SUPPORTED_CURRENCIES:
        raise ValueError("This package currency is not supported")

    if target_currency == base_currency:
        price_rate = Decimal("1")
        price_rate_date = None
    elif base_currency == "USD" and target_currency in {"GBP", "EUR"}:
        if not settings.RAZORPAY_INTERNATIONAL_ENABLED:
            raise ValueError("International package payments are not enabled on this Dexmy account yet")
        price_rate, price_rate_date = (fx_rates or {}).get(
            (base_currency, target_currency),
            (None, None),
        )
        if price_rate is None:
            price_rate, price_rate_date = get_fx_rate(base_currency, target_currency)
    else:
        raise ValueError("The selected currency is not available for this package")

    original_unit_price = Decimal(str(package_plan.price))
    unit_price = (original_unit_price * price_rate).quantize(CENT, rounding=ROUND_HALF_UP)
    original_amount = (original_unit_price * quantity * price_rate).quantize(CENT, rounding=ROUND_HALF_UP)
    discount_percent = Decimal(str(settings.PACKAGE_DISCOUNT_PERCENT))
    if discount_percent < 0 or discount_percent > 100:
        raise ValueError("PACKAGE_DISCOUNT_PERCENT must be between 0 and 100")
    discount_amount = (original_amount * discount_percent / Decimal("100")).quantize(CENT, rounding=ROUND_HALF_UP)
    payable_amount = (original_amount - discount_amount).quantize(CENT, rounding=ROUND_HALF_UP)

    if target_currency == "INR":
        settlement_rate = Decimal("1")
        settlement_rate_date = date.today()
        estimated_settlement_inr = payable_amount
    else:
        settlement_rate, settlement_rate_date = (fx_rates or {}).get(
            (target_currency, "INR"),
            (None, None),
        )
        if settlement_rate is None and settings.ENVIRONMENT != "test":
            try:
                settlement_rate, settlement_rate_date = get_fx_rate(target_currency, "INR")
            except (requests.RequestException, ValueError):
                # Settlement estimate is informative only; do not block an otherwise valid checkout.
                settlement_rate, settlement_rate_date = None, None
        estimated_settlement_inr = (
            (payable_amount * settlement_rate).quantize(CENT, rounding=ROUND_HALF_UP)
            if settlement_rate is not None else None
        )

    return {
        "class_count": quantity,
        "currency": target_currency,
        "base_currency": base_currency,
        "base_unit_price": original_unit_price.quantize(CENT, rounding=ROUND_HALF_UP),
        "unit_price": unit_price,
        "fx_rate": price_rate,
        "fx_date": price_rate_date,
        "fx_rate_to_inr": settlement_rate,
        "fx_rate_to_inr_date": settlement_rate_date,
        "fx_source": "Frankfurter daily reference rates" if target_currency != base_currency or target_currency != "INR" else "identity",
        "estimated_settlement_amount_inr": estimated_settlement_inr,
        "original_amount": original_amount,
        "discount_percent": discount_percent,
        "discount_amount": discount_amount,
        "payable_amount": payable_amount,
        "pricing_version": "2026-12-02-v2",
    }
