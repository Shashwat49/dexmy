import enum
import uuid
from datetime import datetime

from sqlalchemy import Boolean, DateTime, Enum, ForeignKey, Integer, Numeric, String, func
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class PaymentProvider(str, enum.Enum):
    razorpay = "razorpay"
    stripe = "stripe"


class PaymentStatus(str, enum.Enum):
    created = "created"
    paid = "paid"
    failed = "failed"
    refunded = "refunded"


class Payment(Base):
    __tablename__ = "payments"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    booking_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("bookings.id", ondelete="CASCADE"), index=True, nullable=True
    )
    package_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("student_packages.id", ondelete="RESTRICT"), nullable=True, index=True
    )
    package_plan_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("package_plans.id", ondelete="RESTRICT"), nullable=True, index=True
    )
    package_order_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("package_orders.id", ondelete="RESTRICT"), nullable=True, index=True
    )
    is_order_primary: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    # Snapshot the purchased quantity so later plan edits cannot change an existing entitlement.
    package_class_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    selected_subject_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey("subjects.id", ondelete="RESTRICT", name="fk_payments_selected_subject_id_subjects"),
        nullable=True,
        index=True,
    )
    student_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="RESTRICT"), nullable=True, index=True
    )
    payer_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id"), nullable=False)
    amount: Mapped[float] = mapped_column(Numeric(10, 2), nullable=False)
    # Immutable price breakdown captured when the checkout is created.
    original_amount: Mapped[float | None] = mapped_column(Numeric(12, 2), nullable=True)
    discount_amount: Mapped[float | None] = mapped_column(Numeric(12, 2), nullable=True)
    discount_percent: Mapped[float | None] = mapped_column(Numeric(5, 2), nullable=True)
    pricing_snapshot: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    estimated_settlement_amount_inr: Mapped[float | None] = mapped_column(Numeric(12, 2), nullable=True)
    actual_settlement_amount_inr: Mapped[float | None] = mapped_column(Numeric(12, 2), nullable=True)
    settlement_currency: Mapped[str | None] = mapped_column(String(3), nullable=True)
    fx_rate_to_inr: Mapped[float | None] = mapped_column(Numeric(18, 8), nullable=True)
    fx_rate_source: Mapped[str | None] = mapped_column(String(80), nullable=True)
    fx_rate_date: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    currency: Mapped[str] = mapped_column(String(10), nullable=False)
    provider: Mapped[PaymentProvider] = mapped_column(Enum(PaymentProvider, name="payment_provider"), nullable=False)
    provider_order_id: Mapped[str | None] = mapped_column(String(255), index=True)
    provider_payment_id: Mapped[str | None] = mapped_column(String(255), index=True)
    status: Mapped[PaymentStatus] = mapped_column(
        Enum(PaymentStatus, name="payment_status"), default=PaymentStatus.created, index=True
    )
    idempotency_key: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True, unique=True, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
