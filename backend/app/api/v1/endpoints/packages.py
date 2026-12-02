from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.db.session import get_db
from app.models.package import PackagePlan
from app.services.package_pricing_service import calculate_package_pricing, get_fx_rate

router = APIRouter()


def _package_payload(package: PackagePlan, pricing: dict) -> dict:
    return {
        "id": package.id,
        "name": package.name,
        "description": package.description,
        "class_count": pricing["class_count"],
        "price": pricing["unit_price"],
        "currency": pricing["currency"],
        "base_currency": pricing["base_currency"],
        "base_price": pricing["base_unit_price"],
        "fx_rate": pricing["fx_rate"],
        "fx_date": pricing["fx_date"].isoformat() if pricing["fx_date"] else None,
        "fx_source": pricing["fx_source"],
        "estimated_settlement_amount_inr": pricing["estimated_settlement_amount_inr"],
        "is_custom": package.is_custom,
        "is_active": package.is_active,
        "discount_percent": pricing["discount_percent"],
        "original_total": pricing["original_amount"],
        "discount_amount": pricing["discount_amount"],
        "discounted_total": pricing["payable_amount"],
        "custom_min_classes": settings.PACKAGE_CUSTOM_MIN_CLASSES if package.is_custom else None,
        "custom_max_classes": settings.PACKAGE_CUSTOM_MAX_CLASSES if package.is_custom else None,
        "subject_ids": sorted(subject.id for subject in package.subjects),
        "subjects": [{"id": subject.id, "name": subject.name} for subject in package.subjects],
    }


def _international_fx_rates() -> dict:
    rates = {}
    for base, quote in (("USD", "GBP"), ("USD", "EUR"), ("GBP", "INR"), ("EUR", "INR")):
        rates[(base, quote)] = get_fx_rate(base, quote)
    return rates


@router.get("/currencies")
def list_package_currencies():
    currencies = ["INR", "USD"]
    if settings.RAZORPAY_INTERNATIONAL_ENABLED:
        try:
            _international_fx_rates()
            currencies.extend(["GBP", "EUR"])
        except Exception:
            # Never take the domestic catalogue offline when the FX provider is unavailable.
            pass
    return {
        "currencies": currencies,
        "international_enabled": settings.RAZORPAY_INTERNATIONAL_ENABLED and len(currencies) > 2,
        "settlement_currency": "INR",
    }


@router.get("", response_model=list[dict])
def list_public_packages(db: Session = Depends(get_db)):
    packages = db.execute(
        select(PackagePlan)
        .where(PackagePlan.is_active.is_(True))
        .order_by(PackagePlan.class_count.asc(), PackagePlan.currency.asc())
    ).scalars().all()
    results = []
    for package in packages:
        quantity = settings.PACKAGE_CUSTOM_MIN_CLASSES if package.is_custom else None
        pricing = calculate_package_pricing(package, quantity)
        results.append(_package_payload(package, pricing))

    if settings.RAZORPAY_INTERNATIONAL_ENABLED:
        try:
            fx_rates = _international_fx_rates()
            for package in packages:
                if package.currency != "USD":
                    continue
                quantity = settings.PACKAGE_CUSTOM_MIN_CLASSES if package.is_custom else None
                for currency in ("GBP", "EUR"):
                    pricing = calculate_package_pricing(package, quantity, currency=currency, fx_rates=fx_rates)
                    results.append(_package_payload(package, pricing))
        except Exception:
            # Keep INR/USD catalogue usable if an external reference-rate source is unavailable.
            pass

    return results
