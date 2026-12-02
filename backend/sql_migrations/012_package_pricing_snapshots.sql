-- Immutable package pricing snapshots and custom cart quantities.
-- Additive only: existing payments retain NULL pricing snapshots and their
-- recorded amount; existing cart lines continue to use the package plan quantity.
BEGIN;

ALTER TABLE public.payments
    ADD COLUMN IF NOT EXISTS original_amount NUMERIC(12, 2),
    ADD COLUMN IF NOT EXISTS discount_amount NUMERIC(12, 2),
    ADD COLUMN IF NOT EXISTS discount_percent NUMERIC(5, 2),
    ADD COLUMN IF NOT EXISTS pricing_snapshot JSONB;

ALTER TABLE public.package_cart_items
    ADD COLUMN IF NOT EXISTS class_count_override INTEGER;

ALTER TABLE public.package_cart_items
    DROP CONSTRAINT IF EXISTS ck_package_cart_items_class_count_override;

ALTER TABLE public.package_cart_items
    ADD CONSTRAINT ck_package_cart_items_class_count_override
    CHECK (class_count_override IS NULL OR class_count_override BETWEEN 25 AND 500);

COMMIT;
