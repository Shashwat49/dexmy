import uuid
from decimal import Decimal

from app.models.package import PackagePlan
from app.models.payment import Payment, PaymentStatus
from app.models.user import User, UserRole


def _user(db_session, role, label):
    user = User(
        id=uuid.uuid4(),
        email=f"{label}-{uuid.uuid4()}@test.com",
        password_hash="unused",
        role=role,
        full_name=label.replace("-", " ").title(),
        is_active=True,
        email_verified=True,
    )
    db_session.add(user)
    db_session.flush()
    return user


def test_finance_admin_can_download_paid_package_invoice(client, db_session, auth_headers):
    admin = _user(db_session, UserRole.super_admin, "invoice-admin")
    student = _user(db_session, UserRole.student, "invoice-student")
    plan = PackagePlan(
        name="Foundation",
        class_count=25,
        price=Decimal("2000.00"),
        currency="INR",
        is_active=True,
    )
    db_session.add(plan)
    db_session.flush()
    payment = Payment(
        id=uuid.uuid4(),
        package_plan_id=plan.id,
        package_class_count=25,
        student_id=student.id,
        payer_id=student.id,
        amount=Decimal("50000.00"),
        currency="INR",
        provider="razorpay",
        status=PaymentStatus.paid,
        provider_payment_id="pay_invoice_test",
    )
    db_session.add(payment)
    db_session.commit()

    response = client.get(
        f"/api/v1/admin/finance/payments/{payment.id}/invoice.pdf",
        headers=auth_headers(str(admin.id), "super_admin"),
    )

    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("application/pdf")
    assert response.content.startswith(b"%PDF")
