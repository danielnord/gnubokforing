-- Align `company_settings` with the application schema.
-- Missing columns caused `PUT /api/settings` to 500 ("trade_name" column
-- not found). Also closes drift for bank details, preliminary tax,
-- default invoice notes and voucher series.

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS trade_name text,
  ADD COLUMN IF NOT EXISTS preliminary_tax_monthly numeric,
  ADD COLUMN IF NOT EXISTS bank_name text,
  ADD COLUMN IF NOT EXISTS clearing_number text,
  ADD COLUMN IF NOT EXISTS account_number text,
  ADD COLUMN IF NOT EXISTS invoice_default_notes text,
  ADD COLUMN IF NOT EXISTS default_voucher_series text NOT NULL DEFAULT 'A'
    CHECK (default_voucher_series ~ '^[A-Z]$');
