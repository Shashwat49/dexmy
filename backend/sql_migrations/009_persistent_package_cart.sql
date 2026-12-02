-- Authenticated, server-side package cart persistence.
-- Safe additive migration; existing browser carts are not modified.
BEGIN;

CREATE TABLE IF NOT EXISTS public.package_carts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id UUID NOT NULL UNIQUE REFERENCES public.users(id) ON DELETE CASCADE,
    currency VARCHAR(3) NOT NULL CHECK (currency IN ('INR', 'USD')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ix_package_carts_owner_id
    ON public.package_carts(owner_id);

CREATE TABLE IF NOT EXISTS public.package_cart_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    cart_id UUID NOT NULL REFERENCES public.package_carts(id) ON DELETE CASCADE,
    package_plan_id UUID NOT NULL REFERENCES public.package_plans(id) ON DELETE RESTRICT,
    selected_subject_id INTEGER NOT NULL REFERENCES public.subjects(id) ON DELETE RESTRICT,
    added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_package_cart_plan_subject
        UNIQUE (cart_id, package_plan_id, selected_subject_id)
);

CREATE INDEX IF NOT EXISTS ix_package_cart_items_cart_id
    ON public.package_cart_items(cart_id);

-- These tables are accessed only through the authenticated FastAPI backend.
-- Keep them inaccessible through the Supabase Data API by default.
ALTER TABLE public.package_carts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.package_cart_items ENABLE ROW LEVEL SECURITY;

COMMIT;
