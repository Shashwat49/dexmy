import uuid
from decimal import Decimal

from pydantic import BaseModel, Field


class PackageCheckoutRequest(BaseModel):
    package_plan_id: uuid.UUID
    provider: str = Field(pattern="^(razorpay|stripe)$")
    idempotency_key: uuid.UUID
    student_id: uuid.UUID | None = None
    currency: str | None = Field(default=None, pattern="^(INR|USD|GBP|EUR)$")
    selected_subject_id: int | None = Field(default=None, ge=1)
    class_count: int | None = Field(default=None, ge=25, le=500)


class PackageCheckoutResponse(BaseModel):
    payment_id: uuid.UUID
    package_plan_id: uuid.UUID
    provider: str
    amount: Decimal
    original_amount: Decimal | None = None
    discount_amount: Decimal | None = None
    discount_percent: Decimal | None = None
    estimated_settlement_amount_inr: Decimal | None = None
    fx_rate_to_inr: Decimal | None = None
    fx_rate_source: str | None = None
    fx_rate_date: str | None = None
    currency: str
    razorpay_order_id: str | None = None
    razorpay_key_id: str | None = None
    razorpay_amount: int | None = None
    stripe_client_secret: str | None = None
    stripe_publishable_key: str | None = None
    stripe_amount: int | None = None


class PackageRazorpayVerifyRequest(BaseModel):
    payment_id: uuid.UUID
    razorpay_order_id: str
    razorpay_payment_id: str
    razorpay_signature: str
