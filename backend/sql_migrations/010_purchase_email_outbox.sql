-- Durable post-purchase email delivery with invoice attachment and retries.
-- The outbox row is created in the same transaction as entitlement activation.
BEGIN;

CREATE TABLE IF NOT EXISTS public.purchase_email_deliveries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    payment_id UUID NOT NULL UNIQUE REFERENCES public.payments(id) ON DELETE RESTRICT,
    status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'dead')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    locked_at TIMESTAMPTZ,
    sent_at TIMESTAMPTZ,
    last_error VARCHAR(1000),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ix_purchase_email_due
    ON public.purchase_email_deliveries(status, next_attempt_at);

CREATE INDEX IF NOT EXISTS ix_purchase_email_payment_id
    ON public.purchase_email_deliveries(payment_id);

ALTER TABLE public.purchase_email_deliveries ENABLE ROW LEVEL SECURITY;

COMMIT;
