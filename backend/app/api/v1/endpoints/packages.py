from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.db.session import get_db
from app.models.package import PackagePlan
from app.services.package_pricing_service import calculate_package_pricing

router = APIRouter()


@router.get("", response_model=list[dict])
def list_public_packages(db: Session = Depends(get_db)):
    packages = db.execute(
        select(PackagePlan)
        .where(PackagePlan.is_active.is_(True))
        .order_by(PackagePlan.class_count.asc(), PackagePlan.currency.asc())
    ).scalars().all()
    results = []
    for package in packages:
        pricing = calculate_package_pricing(package, settings.PACKAGE_CUSTOM_MIN_CLASSES if package.is_custom else None)
        results.append({
            "id": package.id,
            "name": package.name,
            "description": package.description,
            "class_count": pricing["class_count"],
            "price": package.price,
            "currency": package.currency,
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
        })
    return results
