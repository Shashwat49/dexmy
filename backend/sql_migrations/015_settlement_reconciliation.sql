-- Safe provider settlement-report import and reconciliation.
-- This migration does not estimate or convert settlement values. It records
-- only explicit actual INR settlement amounts supplied in an uploaded report.
BEGIN;

CREATE TABLE IF NOT EXISTS public.settlement_imports (
    id UUID PRIMARY KEY,
    provider VARCHAR(20) NOT NULL CHECK (provider IN ('razorpay', 'stripe')),
    filename VARCHAR(255) NOT NULL,
    file_sha256 VARCHAR(64) NOT NULL UNIQUE,
    status VARCHAR(20) NOT NULL DEFAULT 'completed',
    row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
    matched_count INTEGER NOT NULL DEFAULT 0 CHECK (matched_count >= 0),
    unmatched_count INTEGER NOT NULL DEFAULT 0 CHECK (unmatched_count >= 0),
    imported_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_settlement_imports_provider ON public.settlement_imports(provider);
CREATE INDEX IF NOT EXISTS ix_settlement_imports_imported_by ON public.settlement_imports(imported_by);

CREATE TABLE IF NOT EXISTS public.settlement_reconciliations (
    id UUID PRIMARY KEY,
    import_id UUID NOT NULL REFERENCES public.settlement_imports(id) ON DELETE RESTRICT,
    payment_id UUID REFERENCES public.payments(id) ON DELETE RESTRICT,
    provider VARCHAR(20) NOT NULL CHECK (provider IN ('razorpay', 'stripe')),
    provider_payment_id VARCHAR(255) NOT NULL,
    transaction_currency VARCHAR(3),
    transaction_amount NUMERIC(12, 2),
    actual_settlement_amount_inr NUMERIC(12, 2) NOT NULL CHECK (actual_settlement_amount_inr >= 0),
    source_row JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_settlement_provider_payment UNIQUE (provider, provider_payment_id)
);

CREATE INDEX IF NOT EXISTS ix_settlement_reconciliations_import_id ON public.settlement_reconciliations(import_id);
CREATE INDEX IF NOT EXISTS ix_settlement_reconciliations_payment_id ON public.settlement_reconciliations(payment_id);
CREATE INDEX IF NOT EXISTS ix_settlement_reconciliations_provider_payment_id ON public.settlement_reconciliations(provider_payment_id);

COMMIT;
