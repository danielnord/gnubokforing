-- Align `invoice_items` with the application schema. The application
-- expects per-line `vat_rate` and `vat_amount` for mixed-rate support
-- (see types/index.ts InvoiceItem). Missing in the original core schema
-- migration and first surfaced by the Bokio (arcim-migration) importer.

ALTER TABLE public.invoice_items
  ADD COLUMN IF NOT EXISTS vat_rate numeric NOT NULL DEFAULT 25,
  ADD COLUMN IF NOT EXISTS vat_amount numeric NOT NULL DEFAULT 0;
