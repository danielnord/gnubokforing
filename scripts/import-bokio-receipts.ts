#!/usr/bin/env npx tsx
/**
 * Import Bokio receipt exports and link each file to the matching
 * journal entry by voucher number.
 *
 * Expects a top-level directory containing one subfolder per fiscal year,
 * named like `Kvitton_2024_<date>` or `Kvitton_20182019_<date>`. Each file
 * inside must be named `V<num>.<ext>` or `V<num>_<suffix>.<ext>` where
 * `<num>` is the Bokio verification number. File types supported: pdf,
 * png, jpg, jpeg.
 *
 * Usage: npx tsx scripts/import-bokio-receipts.ts <root-dir> [company_id]
 *   e.g.: npx tsx scripts/import-bokio-receipts.ts bokio/Kvitton
 *
 * The script is idempotent — a receipt already linked to the same journal
 * entry (matched by sha256_hash) is skipped.
 */

import { config as loadEnv } from 'dotenv'
loadEnv({ path: '.env' })
loadEnv({ path: '.env.local' })

import { createClient } from '@supabase/supabase-js'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, extname, basename } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY

if (!supabaseUrl || !serviceRoleKey) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env')
  process.exit(1)
}

const supabase = createClient(supabaseUrl, serviceRoleKey)

const MIME_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
}

const VOUCHER_FILENAME_RE = /^V(\d+)(?:_[^.]+)?\.(pdf|png|jpe?g)$/i

type FiscalPeriod = {
  id: string
  name: string
  period_start: string
  period_end: string
  company_id: string
}

type JournalEntry = {
  id: string
  voucher_number: number
  fiscal_period_id: string
}

async function sha256OfFile(content: Buffer): Promise<string> {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * Parse a Bokio year slug (`20182019`, `2020`, ...) into a candidate year range.
 * Returns the pair of calendar years the folder is meant to cover.
 */
function parseYearSlug(slug: string): { start: number; end: number } | null {
  if (/^\d{4}$/.test(slug)) {
    const y = parseInt(slug, 10)
    return { start: y, end: y }
  }
  if (/^\d{8}$/.test(slug)) {
    const start = parseInt(slug.substring(0, 4), 10)
    const end = parseInt(slug.substring(4, 8), 10)
    return { start, end }
  }
  return null
}

function findFiscalPeriodFor(
  periods: FiscalPeriod[],
  year: { start: number; end: number },
): FiscalPeriod | null {
  return (
    periods.find(p => {
      const ps = new Date(p.period_start).getUTCFullYear()
      const pe = new Date(p.period_end).getUTCFullYear()
      return ps === year.start && pe === year.end
    }) ?? null
  )
}

async function resolveCompany(companyIdArg: string | undefined): Promise<{ companyId: string; userId: string }> {
  if (companyIdArg) {
    const { data, error } = await supabase
      .from('company_members')
      .select('user_id')
      .eq('company_id', companyIdArg)
      .limit(1)
      .single()
    if (error || !data) throw new Error(`No member found for company ${companyIdArg}: ${error?.message}`)
    return { companyId: companyIdArg, userId: data.user_id }
  }

  const { data, error } = await supabase
    .from('companies')
    .select('id, company_members(user_id)')
    .limit(2)
  if (error) throw new Error(`Failed to list companies: ${error.message}`)
  if (!data || data.length === 0) throw new Error('No companies found')
  if (data.length > 1) {
    throw new Error('Multiple companies — pass a company_id as the second argument')
  }
  const members = (data[0].company_members as { user_id: string }[]) ?? []
  if (members.length === 0) throw new Error(`Company ${data[0].id} has no members`)
  return { companyId: data[0].id, userId: members[0].user_id }
}

async function main() {
  const rootDir = process.argv[2]
  const companyIdArg = process.argv[3]
  if (!rootDir) {
    console.error('Usage: npx tsx scripts/import-bokio-receipts.ts <root-dir> [company_id]')
    process.exit(1)
  }

  const { companyId, userId } = await resolveCompany(companyIdArg)
  console.log(`Company: ${companyId}  User: ${userId}`)

  const { data: periods, error: periodErr } = await supabase
    .from('fiscal_periods')
    .select('id, name, period_start, period_end, company_id')
    .eq('company_id', companyId)
    .order('period_start')
  if (periodErr || !periods) throw new Error(`Failed to load fiscal periods: ${periodErr?.message}`)

  const entries = await readdir(rootDir, { withFileTypes: true })
  const yearDirs = entries.filter(e => e.isDirectory() && e.name.startsWith('Kvitton_'))
  if (yearDirs.length === 0) {
    console.error(`No Kvitton_<year>_* subdirectories found in ${rootDir}`)
    process.exit(1)
  }

  console.log(`Found ${yearDirs.length} year folders`)

  let totalFiles = 0
  let linked = 0
  let skippedDuplicate = 0
  let skippedNoEntry = 0
  let skippedUnparseable = 0

  for (const dir of yearDirs) {
    const slugMatch = dir.name.match(/^Kvitton_(\d+)_/)
    if (!slugMatch) {
      console.log(`  [${dir.name}] unparseable folder name — skipping`)
      continue
    }
    const years = parseYearSlug(slugMatch[1])
    if (!years) {
      console.log(`  [${dir.name}] could not parse year slug "${slugMatch[1]}" — skipping`)
      continue
    }

    const fp = findFiscalPeriodFor(periods, years)
    if (!fp) {
      console.log(`  [${dir.name}] no fiscal period matches ${years.start}–${years.end} — skipping`)
      continue
    }

    const { data: journalEntries, error: jeErr } = await supabase
      .from('journal_entries')
      .select('id, voucher_number, fiscal_period_id')
      .eq('company_id', companyId)
      .eq('fiscal_period_id', fp.id)
      .eq('status', 'posted')
    if (jeErr || !journalEntries) {
      console.log(`  [${dir.name}] failed to load journal entries: ${jeErr?.message}`)
      continue
    }
    const byVoucher = new Map<number, JournalEntry>()
    for (const je of journalEntries) byVoucher.set(je.voucher_number, je as JournalEntry)

    console.log(`\n[${dir.name}] → ${fp.name} (${byVoucher.size} verifications)`)

    const files = await readdir(join(rootDir, dir.name))
    for (const file of files) {
      if (file.startsWith('.')) continue
      totalFiles++

      const m = file.match(VOUCHER_FILENAME_RE)
      if (!m) {
        console.log(`    ✗ ${file}: unparseable filename`)
        skippedUnparseable++
        continue
      }
      const voucherNum = parseInt(m[1], 10)
      const je = byVoucher.get(voucherNum)
      if (!je) {
        console.log(`    ✗ ${file}: no V${voucherNum} in ${fp.name}`)
        skippedNoEntry++
        continue
      }

      const filePath = join(rootDir, dir.name, file)
      const content = await readFile(filePath)
      const hash = await sha256OfFile(content)

      const { data: existing } = await supabase
        .from('document_attachments')
        .select('id')
        .eq('user_id', userId)
        .eq('journal_entry_id', je.id)
        .eq('sha256_hash', hash)
        .limit(1)
      if (existing && existing.length > 0) {
        console.log(`    · ${file} → V${voucherNum}: already attached (skipped)`)
        skippedDuplicate++
        continue
      }

      const ext = extname(file).slice(1).toLowerCase()
      const mime = MIME_TYPES[ext] ?? 'application/octet-stream'
      const attachmentId = randomUUID()
      const storagePath = `documents/${userId}/${attachmentId}.${ext}`
      const sizeBytes = (await stat(filePath)).size

      const { error: uploadErr } = await supabase.storage
        .from('documents')
        .upload(storagePath, content, { contentType: mime, upsert: false })
      if (uploadErr) {
        console.log(`    ✗ ${file}: storage upload failed — ${uploadErr.message}`)
        continue
      }

      const { error: insertErr } = await supabase.from('document_attachments').insert({
        id: attachmentId,
        user_id: userId,
        company_id: companyId,
        storage_path: storagePath,
        file_name: basename(file),
        file_size_bytes: sizeBytes,
        mime_type: mime,
        sha256_hash: hash,
        upload_source: 'api',
        uploaded_by: userId,
        journal_entry_id: je.id,
      })
      if (insertErr) {
        console.log(`    ✗ ${file}: DB insert failed — ${insertErr.message}`)
        await supabase.storage.from('documents').remove([storagePath])
        continue
      }

      console.log(`    ✓ ${file} → V${voucherNum}`)
      linked++
    }
  }

  console.log(`\nSummary: ${linked}/${totalFiles} linked, ${skippedDuplicate} already attached, ${skippedNoEntry} no matching verification, ${skippedUnparseable} unparseable filenames`)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
