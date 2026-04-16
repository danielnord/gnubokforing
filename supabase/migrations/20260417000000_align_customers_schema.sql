-- Align `customers` table with the schema the application expects.
-- Previous deployments were missing customer_type, address_line2,
-- vat_number_validated[_at] and default_payment_terms, causing
-- PostgREST "column not found in schema cache" errors on insert
-- from the Bokio (arcim-migration) flow.

ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS customer_type text
    CHECK (customer_type IN ('individual', 'swedish_business', 'eu_business', 'non_eu_business')),
  ADD COLUMN IF NOT EXISTS address_line2 text,
  ADD COLUMN IF NOT EXISTS vat_number_validated boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS vat_number_validated_at timestamptz,
  ADD COLUMN IF NOT EXISTS default_payment_terms integer NOT NULL DEFAULT 30;

-- Backfill customer_type for any pre-existing rows.
UPDATE public.customers
SET customer_type = CASE
  WHEN is_international = true THEN 'non_eu_business'
  WHEN org_number IS NOT NULL THEN 'swedish_business'
  ELSE 'individual'
END
WHERE customer_type IS NULL;
