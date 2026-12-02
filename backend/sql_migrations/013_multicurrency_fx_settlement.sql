-- Native-currency checkout and settlement reconciliation snapshots.
-- Existing payment rows are preserved; actual settlement remains NULL until
-- reconciled from the payment provider's settlement data.
BEGIN;

ALTER TABLE public.payments
    ADD COLUMN IF NOT EXISTS estimated_settlement_amount_inr NUMERIC(12, 2),
    ADD COLUMN IF NOT EXISTS actual_settlement_amount_inr NUMERIC(12, 2),
    ADD COLUMN IF NOT EXISTS settlement_currency VARCHAR(3),
    ADD COLUMN IF NOT EXISTS fx_rate_to_inr NUMERIC(18, 8),
    ADD COLUMN IF NOT EXISTS fx_rate_source VARCHAR(80),
    ADD COLUMN IF NOT EXISTS fx_rate_date TIMESTAMPTZ;

ALTER TABLE public.package_carts
    DROP CONSTRAINT IF EXISTS package_carts_currency_check;

ALTER TABLE public.package_carts
    ADD CONSTRAINT package_carts_currency_check
    CHECK (currency IN ('INR', 'USD', 'GBP', 'EUR'));

COMMENT ON COLUMN public.payments.estimated_settlement_amount_inr IS
    'Indicative INR amount from the recorded reference FX rate; not a provider settlement statement.';
COMMENT ON COLUMN public.payments.actual_settlement_amount_inr IS
    'Actual INR settlement amount imported from provider settlement reconciliation.';

COMMIT;
