-- Add the invoices.journal_entry_id column the code has assumed all along.
--
-- Five call sites (send, mark-sent, credit note creation, pending-operations
-- commit ×2) run `.update({ journal_entry_id })` on invoices after booking the
-- registration/credit-note entry — but the column never existed, so every one
-- of those updates has failed silently since the writes are non-blocking.
-- Reports were unaffected (they resolve entries via journal_entries.source_id)
-- but the direct invoice → verifikation link was always null-by-absence.
--
-- Semantics: the journal entry that BOOKED the invoice (source_type
-- 'invoice_created' for invoices, 'credit_note' for credit notes). Payment
-- entries are not stored here (matches the code's behavior).

ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS journal_entry_id uuid REFERENCES public.journal_entries(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_invoices_journal_entry_id
  ON public.invoices (journal_entry_id);

-- Backfill from journal_entries: latest posted registration/credit-note entry
-- per invoice.
UPDATE public.invoices i
SET journal_entry_id = je.id
FROM (
  SELECT DISTINCT ON (source_id) source_id, id
  FROM public.journal_entries
  WHERE source_type IN ('invoice_created', 'credit_note')
    AND status = 'posted'
  ORDER BY source_id, created_at DESC
) je
WHERE i.journal_entry_id IS NULL
  AND je.source_id = i.id;

NOTIFY pgrst, 'reload schema';
