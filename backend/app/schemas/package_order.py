import uuid
from decimal import Decimal
from typing import Literal

from pydantic import BaseModel, Field


class PackageOrderItemInput(BaseModel):
    package_plan_id: uuid.UUID
    selected_subject_id: int = Field(ge=1)
    class_count: int | None = Field(default=None, ge=25, le=500)


class PackageOrderCheckoutRequest(BaseModel):
    items: list[PackageOrderItemInput] = Field(min_length=2, max_length=30)
    currency: Literal["INR", "USD", "GBP", "EUR"]
    provider: Literal["razorpay", "stripe"]
    idempotency_key: uuid.UUID
    student_id: uuid.UUID | None = None


class PackageOrderCheckoutResponse(BaseModel):
    order_id: uuid.UUID
    provider: str
    amount: Decimal
    original_amount: Decimal
    discount_amount: Decimal
    discount_percent: Decimal
    currency: str
    item_count: int
    razorpay_order_id: str | None = None
    razorpay_key_id: str | None = None
    razorpay_amount: int | None = None
    stripe_client_secret: str | None = None
    stripe_publishable_key: str | None = None
    stripe_amount: int | None = None


class PackageOrderRazorpayVerifyRequest(BaseModel):
    razorpay_order_id: str = Field(min_length=1, max_length=255)
    razorpay_payment_id: str = Field(min_length=1, max_length=255)
    razorpay_signature: str = Field(min_length=1, max_length=512)
