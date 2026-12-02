import uuid
from decimal import Decimal

from app.models.admin import AdminAuditLog
from app.models.package import PackagePlan
from app.models.payment import Payment, PaymentStatus
from app.models.purchase_email import PurchaseEmailDelivery
from app.models.teacher import Subject
from app.models.user import User, UserRole


def _user(db_session, role, prefix):
    user = User(
        id=uuid.uuid4(),
        email=f"{prefix}-{uuid.uuid4()}@test.com",
        password_hash="unused",
        role=role,
        full_name=prefix,
        is_active=True,
        email_verified=True,
    )
    db_session.add(user)
    db_session.commit()
    return user


def _paid_payment(db_session, student):
    subject = Subject(name=f"Email Subject {uuid.uuid4()}")
    db_session.add(subject)
    db_session.flush()
    plan = PackagePlan(
        name="Email Package",
        class_count=25,
        price=Decimal("2000.00"),
        currency="INR",
        subjects=[subject],
    )
    db_session.add(plan)
    db_session.flush()
    payment = Payment(
        id=uuid.uuid4(),
        package_plan_id=plan.id,
        package_class_count=25,
        selected_subject_id=subject.id,
        student_id=student.id,
        payer_id=student.id,
        amount=Decimal("50000.00"),
        currency="INR",
        provider="razorpay",
        status=PaymentStatus.paid,
    )
    db_session.add(payment)
    db_session.commit()
    return payment


def test_finance_admin_can_queue_or_resend_purchase_email(client, db_session, auth_headers, monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "PURCHASE_EMAILS_ENABLED", False)
    admin = _user(db_session, UserRole.super_admin, "finance-admin")
    student = _user(db_session, UserRole.student, "finance-student")
    payment = _paid_payment(db_session, student)

    response = client.post(
        f"/api/v1/admin/finance/payments/{payment.id}/resend-email",
        headers=auth_headers(str(admin.id), "super_admin"),
    )
    assert response.status_code == 200, response.text
    assert response.json()["email_delivery_status"] == "pending"
    assert response.json()["worker_enabled"] is False
    delivery = db_session.query(PurchaseEmailDelivery).filter_by(payment_id=payment.id).one()
    assert delivery.status == "pending"
    assert db_session.query(AdminAuditLog).filter_by(
        action="purchase_email_queued",
        resource_id=str(payment.id),
    ).count() == 1

    # Repeated admin requests requeue the same row; they do not duplicate jobs.
    again = client.post(
        f"/api/v1/admin/finance/payments/{payment.id}/resend-email",
        headers=auth_headers(str(admin.id), "super_admin"),
    )
    assert again.status_code == 200
    assert db_session.query(PurchaseEmailDelivery).filter_by(payment_id=payment.id).count() == 1
    assert db_session.query(AdminAuditLog).filter_by(
        action="purchase_email_queued",
        resource_id=str(payment.id),
    ).count() == 2


def test_admin_cannot_queue_purchase_email_for_unpaid_payment(client, db_session, auth_headers):
    admin = _user(db_session, UserRole.super_admin, "finance-admin")
    student = _user(db_session, UserRole.student, "finance-student")
    payment = _paid_payment(db_session, student)
    payment.status = PaymentStatus.created
    db_session.commit()

    response = client.post(
        f"/api/v1/admin/finance/payments/{payment.id}/resend-email",
        headers=auth_headers(str(admin.id), "super_admin"),
    )
    assert response.status_code == 409
    assert db_session.query(PurchaseEmailDelivery).filter_by(payment_id=payment.id).count() == 0
