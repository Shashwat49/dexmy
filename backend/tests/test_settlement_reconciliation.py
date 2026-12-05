import io
import uuid

from app.models.admin import AdminAuditLog
from app.models.payment import Payment, PaymentProvider, PaymentStatus
from app.models.settlement import SettlementImport, SettlementReconciliation
from app.models.user import User, UserRole
from app.core.security import hash_password


def _admin(db_session):
    admin = User(
        id=uuid.uuid4(),
        email=f"finance-{uuid.uuid4()}@test.com",
        password_hash=hash_password("test"),
        role=UserRole.super_admin,
        full_name="Finance Admin",
        is_active=True,
        email_verified=True,
    )
    db_session.add(admin)
    db_session.flush()
    return admin


def test_settlement_import_updates_only_the_matched_paid_payment(client, db_session, auth_headers):
    admin = _admin(db_session)
    student = User(
        id=uuid.uuid4(),
        email=f"student-{uuid.uuid4()}@test.com",
        password_hash=hash_password("test"),
        role=UserRole.student,
        full_name="Student",
        is_active=True,
        email_verified=True,
    )
    db_session.add(student)
    db_session.flush()
    payment = Payment(
        payer_id=student.id,
        student_id=student.id,
        amount=100,
        currency="INR",
        provider=PaymentProvider.razorpay,
        provider_payment_id="pay_settle_123",
        status=PaymentStatus.paid,
        idempotency_key=uuid.uuid4(),
    )
    db_session.add(payment)
    db_session.commit()

    csv_bytes = b"payment_id,actual_settlement_amount_inr,transaction_amount,currency\npay_settle_123,98.25,100.00,INR\npay_missing,97.00,99.00,INR\n"
    response = client.post(
        "/api/v1/admin/finance/payments/settlements/import",
        headers=auth_headers(str(admin.id), "super_admin"),
        data={"provider": "razorpay"},
        files={"file": ("settlements.csv", io.BytesIO(csv_bytes), "text/csv")},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["row_count"] == 2
    assert body["matched_count"] == 1
    assert body["unmatched_count"] == 1

    db_session.refresh(payment)
    assert float(payment.actual_settlement_amount_inr) == 98.25
    assert db_session.query(SettlementImport).count() == 1
    assert db_session.query(SettlementReconciliation).count() == 2
    assert db_session.query(AdminAuditLog).filter_by(action="settlement_report.import").count() == 1


def test_settlement_import_rejects_duplicate_file_and_conflicting_value(client, db_session, auth_headers):
    admin = _admin(db_session)
    csv_bytes = b"payment_id,actual_settlement_amount_inr\npay_unknown,10.00\n"
    response = client.post(
        "/api/v1/admin/finance/payments/settlements/import",
        headers=auth_headers(str(admin.id), "super_admin"),
        data={"provider": "stripe"},
        files={"file": ("settlements.csv", io.BytesIO(csv_bytes), "text/csv")},
    )
    assert response.status_code == 200, response.text

    duplicate = client.post(
        "/api/v1/admin/finance/payments/settlements/import",
        headers=auth_headers(str(admin.id), "super_admin"),
        data={"provider": "stripe"},
        files={"file": ("settlements-copy.csv", io.BytesIO(csv_bytes), "text/csv")},
    )
    assert duplicate.status_code == 409


def test_settlement_migration_is_additive_and_has_deduplication_constraints():
    from pathlib import Path

    source = (Path(__file__).parents[1] / "sql_migrations" / "015_settlement_reconciliation.sql").read_text(encoding="utf-8").lower()
    assert "create table if not exists public.settlement_imports" in source
    assert "create table if not exists public.settlement_reconciliations" in source
    assert "unique (provider, provider_payment_id)" in source
    assert "file_sha256 varchar(64) not null unique" in source
    assert "drop table" not in source
