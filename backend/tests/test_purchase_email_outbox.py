import uuid
from decimal import Decimal

from app.models.package import PackagePlan, StudentPackage
from app.models.payment import Payment, PaymentStatus
from app.models.purchase_email import PurchaseEmailDelivery
from app.models.teacher import Subject
from app.models.user import User, UserRole
from app.services.package_payment_service import activate_package_from_payment


def test_verified_package_activation_enqueues_one_purchase_email(db_session):
    student = User(
        id=uuid.uuid4(),
        email=f"purchase-mail-{uuid.uuid4()}@test.com",
        password_hash="unused",
        role=UserRole.student,
        full_name="Purchase Email Student",
        is_active=True,
        email_verified=True,
    )
    subject = Subject(name="Purchase Email Math")
    db_session.add_all([student, subject])
    db_session.flush()

    plan = PackagePlan(
        name="Purchase Email Package",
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
        status=PaymentStatus.created,
    )
    db_session.add(payment)
    db_session.commit()

    package = activate_package_from_payment(
        db_session,
        payment_id=payment.id,
        provider_payment_id="pay_purchase_email",
    )
    db_session.commit()

    assert package.status == "active"
    assert db_session.query(StudentPackage).filter_by(payment_id=payment.id).count() == 1
    assert db_session.query(PurchaseEmailDelivery).filter_by(payment_id=payment.id).count() == 1
    delivery = db_session.query(PurchaseEmailDelivery).filter_by(payment_id=payment.id).one()
    assert delivery.status == "pending"
    assert delivery.attempts == 0

    # A repeated verified-payment callback must not create a second email job.
    activate_package_from_payment(db_session, payment_id=payment.id, provider_payment_id="pay_purchase_email")
    db_session.commit()
    assert db_session.query(PurchaseEmailDelivery).filter_by(payment_id=payment.id).count() == 1


def test_purchase_email_worker_is_disabled_by_default(monkeypatch):
    from app.core.config import settings
    from app.services.purchase_email_service import process_due_purchase_emails

    monkeypatch.setattr(settings, "PURCHASE_EMAILS_ENABLED", False)
    assert process_due_purchase_emails() == 0


def test_purchase_email_migration_is_additive_and_rls_protected():
    from pathlib import Path

    migration = Path(__file__).parents[1] / "sql_migrations" / "010_purchase_email_outbox.sql"
    source = migration.read_text(encoding="utf-8").lower()
    assert "create table if not exists public.purchase_email_deliveries" in source
    assert "unique references public.payments(id) on delete restrict" in source
    assert "enable row level security" in source
    assert "drop table" not in source
    assert "delete from public.payments" not in source
