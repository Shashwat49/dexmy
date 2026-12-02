import uuid
from decimal import Decimal

import pytest
from fastapi import HTTPException

from app.models.package import PackageCreditLedger, PackagePlan, StudentPackage
from app.models.payment import Payment, PaymentStatus
from app.services.package_payment_service import activate_package_from_payment, get_or_create_payment
from app.services.package_pricing_service import calculate_package_pricing


def test_package_checkout_stores_total_and_snapshots_class_count(db_session, seed_data):
    student = seed_data["student"]
    plan = PackagePlan(
        id=uuid.uuid4(),
        name="50 Classes Package",
        class_count=50,
        price=Decimal("1950.00"),
        currency="INR",
        is_active=True,
    )
    db_session.add(plan)
    db_session.flush()

    payment = get_or_create_payment(
        db_session,
        payer_id=student.id,
        student_id=student.id,
        package_plan=plan,
        provider="razorpay",
        idempotency_key=uuid.uuid4(),
    )

    assert payment.amount == Decimal("73125.00")
    assert payment.package_class_count == 50

    # An admin changing the plan after checkout must not alter the paid entitlement.
    plan.class_count = 100
    package = activate_package_from_payment(db_session, payment_id=payment.id, provider_payment_id="pay_test")
    db_session.commit()

    assert package.total_classes == 50
    assert package.classes_used == 0
    assert payment.status == PaymentStatus.paid

    from app.services.package_credit_service import PackageCreditService
    assert PackageCreditService.get_class_price(db_session, package) == Decimal("1462.50")

    purchase_ledger = db_session.query(PackageCreditLedger).filter_by(
        student_package_id=package.id,
        reason="purchase",
    ).one()
    assert purchase_ledger.delta == 50



def test_first_package_checkout_response_accepts_provider_string_from_new_payment(
    db_session, seed_data, monkeypatch
):
    from app.api.v1.endpoints.package_payments import package_checkout
    from app.schemas.package_payment import PackageCheckoutRequest

    student = seed_data["student"]
    plan = PackagePlan(
        name="Checkout response package",
        class_count=25,
        price=Decimal("2000.00"),
        currency="INR",
    )
    db_session.add(plan)
    db_session.flush()
    monkeypatch.setattr(
        "app.api.v1.endpoints.package_payments.razorpay_service.create_order",
        lambda amount, currency, receipt: {"id": "order_checkout_test"},
    )
    response = package_checkout(
        PackageCheckoutRequest(
            package_plan_id=plan.id,
            provider="razorpay",
            idempotency_key=uuid.uuid4(),
            currency="INR",
        ),
        current_user=student,
        db=db_session,
    )

    assert response.provider == "razorpay"
    assert response.amount == Decimal("37500.00")
    assert response.razorpay_amount == 3_750_000


def test_idempotency_key_cannot_change_selected_subject(db_session, seed_data):
    from app.models.teacher import Subject
    from app.services.package_payment_service import get_or_create_payment

    student = seed_data["student"]
    math = seed_data["subject"]
    science = Subject(name="Payment Science")
    plan = PackagePlan(
        name="Choice package",
        class_count=25,
        price=Decimal("2000.00"),
        currency="INR",
    )
    db_session.add_all([math, science, plan])
    db_session.flush()
    idempotency_key = uuid.uuid4()
    payment = get_or_create_payment(
        db_session,
        payer_id=student.id,
        student_id=student.id,
        package_plan=plan,
        provider="razorpay",
        idempotency_key=idempotency_key,
        selected_subject_id=math.id,
    )
    db_session.flush()

    with pytest.raises(HTTPException) as error:
        get_or_create_payment(
            db_session,
            payer_id=student.id,
            student_id=student.id,
            package_plan=plan,
            provider="razorpay",
            idempotency_key=idempotency_key,
            selected_subject_id=science.id,
        )

    assert error.value.status_code == 409
    assert payment.selected_subject_id == math.id


def test_legacy_underpriced_payment_cannot_activate_full_package(db_session, seed_data):
    student = seed_data["student"]
    plan = PackagePlan(
        id=uuid.uuid4(),
        name="Legacy 25 Classes Package",
        class_count=25,
        price=Decimal("2000.00"),
        currency="INR",
        is_active=True,
    )
    db_session.add(plan)
    payment = Payment(
        id=uuid.uuid4(),
        package_plan_id=plan.id,
        student_id=student.id,
        payer_id=student.id,
        amount=Decimal("2000.00"),
        currency="INR",
        provider="razorpay",
        status=PaymentStatus.created,
        package_class_count=None,
    )
    db_session.add(payment)
    db_session.commit()

    with pytest.raises(HTTPException) as error:
        activate_package_from_payment(db_session, payment_id=payment.id, provider_payment_id="pay_legacy")

    assert error.value.status_code == 409
    assert db_session.query(StudentPackage).filter_by(payment_id=payment.id).count() == 0



def test_package_pricing_applies_25_percent_to_each_fixed_tier():
    expected = {
        25: Decimal("37500.00"),
        50: Decimal("73125.00"),
        75: Decimal("106875.00"),
        100: Decimal("138750.00"),
    }
    for class_count, payable in expected.items():
        plan = PackagePlan(
            name=f"{class_count} Classes",
            class_count=class_count,
            price=Decimal("2000.00") if class_count == 25 else Decimal("1950.00") if class_count == 50 else Decimal("1900.00") if class_count == 75 else Decimal("1850.00"),
            currency="INR",
            is_active=True,
        )
        assert calculate_package_pricing(plan)["payable_amount"] == payable


def test_custom_package_quantity_is_snapshotted_and_discounted(db_session, seed_data):
    student = seed_data["student"]
    plan = PackagePlan(
        name="Customize Your Package",
        class_count=25,
        price=Decimal("2000.00"),
        currency="INR",
        is_custom=True,
        is_active=True,
    )
    db_session.add(plan)
    db_session.flush()

    payment = get_or_create_payment(
        db_session,
        payer_id=student.id,
        student_id=student.id,
        package_plan=plan,
        provider="razorpay",
        idempotency_key=uuid.uuid4(),
        class_count=40,
    )
    assert payment.package_class_count == 40
    assert payment.original_amount == Decimal("80000.00")
    assert payment.discount_amount == Decimal("20000.00")
    assert payment.amount == Decimal("60000.00")

    package = activate_package_from_payment(db_session, payment_id=payment.id, provider_payment_id="pay_custom")
    db_session.commit()
    assert package.total_classes == 40


def test_fixed_package_rejects_custom_quantity(db_session, seed_data):
    student = seed_data["student"]
    plan = PackagePlan(
        name="Fixed 25 Classes",
        class_count=25,
        price=Decimal("2000.00"),
        currency="INR",
        is_custom=False,
        is_active=True,
    )
    db_session.add(plan)
    db_session.flush()

    with pytest.raises(HTTPException) as error:
        get_or_create_payment(
            db_session,
            payer_id=student.id,
            student_id=student.id,
            package_plan=plan,
            provider="razorpay",
            idempotency_key=uuid.uuid4(),
            class_count=40,
        )
    assert error.value.status_code == 400



def test_gbp_checkout_uses_dated_fx_and_records_inr_estimate(db_session, seed_data, monkeypatch):
    from datetime import date

    monkeypatch.setattr("app.core.config.settings.RAZORPAY_INTERNATIONAL_ENABLED", True)
    monkeypatch.setattr("app.core.config.settings.ENVIRONMENT", "production")

    def fake_fx(base, quote):
        rates = {
            ("USD", "GBP"): Decimal("0.80"),
            ("GBP", "INR"): Decimal("110.00"),
        }
        return rates[(base, quote)], date(2026, 12, 2)

    monkeypatch.setattr("app.services.package_pricing_service.get_fx_rate", fake_fx)

    student = seed_data["student"]
    plan = PackagePlan(
        name="USD base package",
        class_count=25,
        price=Decimal("20.00"),
        currency="USD",
        is_active=True,
    )
    db_session.add(plan)
    db_session.flush()

    payment = get_or_create_payment(
        db_session,
        payer_id=student.id,
        student_id=student.id,
        package_plan=plan,
        provider="razorpay",
        idempotency_key=uuid.uuid4(),
        currency="GBP",
    )

    assert payment.currency == "GBP"
    assert payment.original_amount == Decimal("400.00")
    assert payment.discount_amount == Decimal("100.00")
    assert payment.amount == Decimal("300.00")
    assert payment.estimated_settlement_amount_inr == Decimal("33000.00")
    assert payment.fx_rate_to_inr == Decimal("110.00000000")
    assert Decimal(payment.pricing_snapshot["fx_rate"]) == Decimal("0.80")
    assert payment.pricing_snapshot["fx_source"] == "Frankfurter daily reference rates"


def test_international_currency_is_rejected_until_merchant_flag_is_enabled(monkeypatch):
    from app.services.package_pricing_service import calculate_package_pricing

    monkeypatch.setattr("app.core.config.settings.RAZORPAY_INTERNATIONAL_ENABLED", False)
    plan = PackagePlan(
        name="USD base package",
        class_count=25,
        price=Decimal("20.00"),
        currency="USD",
        is_active=True,
    )

    with pytest.raises(ValueError, match="not enabled"):
        calculate_package_pricing(plan, currency="GBP")



def test_gbp_checkout_creates_razorpay_order_in_native_currency(db_session, seed_data, monkeypatch):
    from datetime import date
    from app.api.v1.endpoints.package_payments import package_checkout
    from app.schemas.package_payment import PackageCheckoutRequest

    monkeypatch.setattr("app.core.config.settings.RAZORPAY_INTERNATIONAL_ENABLED", True)
    monkeypatch.setattr("app.core.config.settings.ENVIRONMENT", "production")

    def fake_fx(base, quote):
        return {
            ("USD", "GBP"): Decimal("0.80"),
            ("GBP", "INR"): Decimal("110.00"),
        }[(base, quote)], date(2026, 12, 2)

    monkeypatch.setattr("app.services.package_pricing_service.get_fx_rate", fake_fx)
    captured = {}
    monkeypatch.setattr(
        "app.api.v1.endpoints.package_payments.razorpay_service.create_order",
        lambda amount, currency, receipt: captured.update(amount=amount, currency=currency, receipt=receipt) or {"id": "order_gbp_test"},
    )

    student = seed_data["student"]
    plan = PackagePlan(
        name="GBP checkout package",
        class_count=25,
        price=Decimal("20.00"),
        currency="USD",
        is_active=True,
    )
    db_session.add(plan)
    db_session.flush()

    response = package_checkout(
        PackageCheckoutRequest(
            package_plan_id=plan.id,
            provider="razorpay",
            idempotency_key=uuid.uuid4(),
            currency="GBP",
        ),
        current_user=student,
        db=db_session,
    )

    assert response.currency == "GBP"
    assert response.amount == Decimal("300.00")
    assert response.razorpay_amount == 30_000
    assert captured["currency"] == "GBP"
    assert captured["amount"] == 30_000



def test_package_currency_list_hides_international_until_enabled(monkeypatch):
    from app.api.v1.endpoints.packages import list_package_currencies

    monkeypatch.setattr("app.core.config.settings.RAZORPAY_INTERNATIONAL_ENABLED", False)
    assert list_package_currencies()["currencies"] == ["INR", "USD"]

    monkeypatch.setattr("app.core.config.settings.RAZORPAY_INTERNATIONAL_ENABLED", True)
    monkeypatch.setattr("app.api.v1.endpoints.packages._international_fx_rates", lambda: {
        ("USD", "GBP"): (Decimal("0.80"), None),
        ("USD", "EUR"): (Decimal("0.90"), None),
        ("GBP", "INR"): (Decimal("110.00"), None),
        ("EUR", "INR"): (Decimal("100.00"), None),
    })
    assert list_package_currencies()["currencies"] == ["INR", "USD", "GBP", "EUR"]
