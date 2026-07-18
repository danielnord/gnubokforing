-- Invoice PDF completeness: dröjsmålsränta setting + per-company customer numbers.
--
-- 1. company_settings.invoice_late_interest — late payment interest (% p.a.)
--    shown on invoices ("Dröjsmålsränta: X %"). NULL = don't show.
-- 2. customers.customer_number — sequential per-company customer number shown
--    on invoices ("Kundnummer"). Backfilled by creation order; assigned
--    automatically on insert via trigger (serialized per company with an
--    advisory xact lock so concurrent inserts can't collide).

-- 1. Late interest setting
ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS invoice_late_interest numeric;

-- 2. Customer number
ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS customer_number integer;

-- Backfill existing customers in creation order per company
WITH numbered AS (
  SELECT id, row_number() OVER (PARTITION BY company_id ORDER BY created_at, id) AS rn
  FROM public.customers
)
UPDATE public.customers c
SET customer_number = n.rn
FROM numbered n
WHERE c.id = n.id AND c.customer_number IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_company_customer_number
  ON public.customers (company_id, customer_number);

CREATE OR REPLACE FUNCTION public.assign_customer_number()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.customer_number IS NULL THEN
    -- Serialize per company so concurrent inserts get distinct numbers
    PERFORM pg_advisory_xact_lock(hashtext('customer_number:' || NEW.company_id::text));
    SELECT coalesce(max(customer_number), 0) + 1
    INTO NEW.customer_number
    FROM public.customers
    WHERE company_id = NEW.company_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS assign_customer_number_trigger ON public.customers;
CREATE TRIGGER assign_customer_number_trigger
  BEFORE INSERT ON public.customers
  FOR EACH ROW EXECUTE FUNCTION public.assign_customer_number();

NOTIFY pgrst, 'reload schema';
