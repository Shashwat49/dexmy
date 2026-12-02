import uuid
from decimal import Decimal
from types import SimpleNamespace

from app.models.package import PackagePlan, StudentPackage
from app.models.package_order import PackageOrder
from app.models.payment import Payment, PaymentProvider, PaymentStatus
from app.services.package_order_service import activate_package_order
from app.services.invoice_pdf import render_package_order_invoice


def test_consolidated_order_activates_every_line_once(db_session, seed_data, monkeypatch):
    student = seed_data["student"]
    order = PackageOrder(
        payer_id=student.id,
        student_id=student.id,
        currency="INR",
        provider="razorpay",
        status="created",
        amount=Decimal("80.00"),
        original_amount=Decimal("100.00"),
        discount_amount=Decimal("20.00"),
        discount_percent=Decimal("20.00"),
        pricing_snapshot={"version": "test", "items": []},
        idempotency_key=uuid.uuid4(),
    )
    plan = PackagePlan(name="Order test plan", class_count=25, price=Decimal("40.00"), currency="INR", is_active=True)
    db_session.add_all([order, plan])
    db_session.flush()

    lines = [
        Payment(
            payer_id=student.id,
            student_id=student.id,
            amount=Decimal("30.00") if index == 0 else Decimal("50.00"),
            original_amount=Decimal("40.00"),
            discount_amount=Decimal("10.00"),
            discount_percent=Decimal("25.00"),
            currency="INR",
            provider=PaymentProvider.razorpay,
            status=PaymentStatus.created,
            idempotency_key=uuid.uuid4(),
            package_order_id=order.id,
            package_plan_id=plan.id,
            package_class_count=25,
            is_order_primary=index == 0,
        )
        for index in range(2)
    ]
    db_session.add_all(lines)
    db_session.flush()

    calls = []

    def fake_activate(db, *, payment_id, provider_payment_id):
        payment = db.get(Payment, payment_id)
        payment.status = PaymentStatus.paid
        payment.provider_payment_id = provider_payment_id
        package = StudentPackage(student_id=student.id, package_plan_id=plan.id, payment_id=payment.id, total_classes=25, classes_used=0, status="active")
        db.add(package)
        db.flush()
        payment.package_id = package.id
        calls.append(payment_id)

    monkeypatch.setattr("app.services.package_order_service.activate_package_from_payment", fake_activate)

    activated = activate_package_order(db_session, order=order, provider_payment_id="pay_order_test")
    db_session.commit()

    assert activated == 2
    assert len(calls) == 2
    assert order.status == "paid"
    assert order.provider_payment_id == "pay_order_test"
    assert all(line.status == PaymentStatus.paid and line.package_id for line in lines)

    # A duplicate webhook must not create or activate the package lines again.
    activated_again = activate_package_order(db_session, order=order, provider_payment_id="pay_order_test")
    db_session.commit()
    assert activated_again == 2
    assert len(calls) == 2


def test_consolidated_invoice_renders_persisted_order_totals():
    order = SimpleNamespace(
        id=uuid.uuid4(),
        created_at=None,
        status="paid",
        currency="INR",
        original_amount=Decimal("100.00"),
        discount_amount=Decimal("25.00"),
        discount_percent=Decimal("25.00"),
        amount=Decimal("75.00"),
    )
    pdf = render_package_order_invoice(
        order,
        [],
        payer_name="Test Parent",
        student_name="Test Student",
        package_lines=[
            {"label": "Mathematics · SAT Math", "class_count": 25},
            {"label": "Mathematics · AP Calculus AB", "class_count": 50},
        ],
    )
    assert pdf.startswith(b"%PDF")
    assert len(pdf) > 1000
