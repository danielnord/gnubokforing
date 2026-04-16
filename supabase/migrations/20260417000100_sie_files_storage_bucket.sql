-- Private storage bucket for archived SIE files (BFL 7 kap 1-2§ retention).
-- Upload path: `{company_id}/{import_id}.se`. Written by the SIE import
-- API route using the caller's authenticated Supabase client.

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'sie-files',
  'sie-files',
  false,
  52428800, -- 50 MB
  NULL
)
ON CONFLICT (id) DO NOTHING;

-- INSERT: authenticated members of the company folder can upload
CREATE POLICY "sie_files_insert_own"
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'sie-files'
    AND (
      (storage.foldername(name))[1]::uuid IN (SELECT public.user_company_ids())
    )
  );

-- SELECT: same
CREATE POLICY "sie_files_select_own"
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'sie-files'
    AND (
      (storage.foldername(name))[1]::uuid IN (SELECT public.user_company_ids())
    )
  );

-- No UPDATE or DELETE policies — WORM retention.
