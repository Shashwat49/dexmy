-- Consolidated cart orders. Each order has one provider transaction and one
-- Payment row per purchased package line, preserving the existing one-payment /
-- one-entitlement invariant.
BEGIN;

CREATE TABLE IF NOT EXISTS public.package_orders (
    id UUID PRIMARY KEY,
    payer_id UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    student_id UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    currency VARCHAR(3) NOT NULL CHECK (currency IN ('INR', 'USD', 'GBP', 'EUR')),
    provider VARCHAR(20) NOT NULL CHECK (provider IN ('razorpay', 'stripe')),
    status VARCHAR(20) NOT NULL DEFAULT 'created',
    amount NUMERIC(12, 2) NOT NULL CHECK (amount >= 0),
    original_amount NUMERIC(12, 2) NOT NULL CHECK (original_amount >= 0),
    discount_amount NUMERIC(12, 2) NOT NULL CHECK (discount_amount >= 0),
    discount_percent NUMERIC(5, 2) NOT NULL CHECK (discount_percent BETWEEN 0 AND 100),
    pricing_snapshot JSONB NOT NULL,
    provider_order_id VARCHAR(255),
    provider_payment_id VARCHAR(255),
    idempotency_key UUID NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_package_orders_payer_id ON public.package_orders(payer_id);
CREATE INDEX IF NOT EXISTS ix_package_orders_student_id ON public.package_orders(student_id);
CREATE INDEX IF NOT EXISTS ix_package_orders_status ON public.package_orders(status);
CREATE INDEX IF NOT EXISTS ix_package_orders_provider_order_id ON public.package_orders(provider_order_id);
CREATE INDEX IF NOT EXISTS ix_package_orders_provider_payment_id ON public.package_orders(provider_payment_id);

ALTER TABLE public.payments
    ADD COLUMN IF NOT EXISTS package_order_id UUID REFERENCES public.package_orders(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS is_order_primary BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS ix_payments_package_order_id ON public.payments(package_order_id);

COMMIT;
