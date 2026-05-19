#!/usr/bin/env npx tsx
/**
 * Import suppliers exported from Bokio into the gnubok `suppliers` table.
 *
 * Input is the JSON file Bokio produces, with shape `{ Data: [...], Success: true, ... }`
 * where each entry has PascalCase fields (Name, OrgNumber, TaxRegistrationNumber,
 * Address.{Street1,Street2,City,PostalCode,Country}, Email, Phone).
 *
 * Usage: npx tsx scripts/import-bokio-suppliers.ts <json-path> [company_id]
 *   e.g.: npx tsx scripts/import-bokio-suppliers.ts suppliers.json
 *
 * Idempotent — a supplier with the same (company_id, org_number) or
 * (company_id, name) when org_number is null is skipped.
 */

import { config as loadEnv } from 'dotenv'
loadEnv({ path: '.env' })
loadEnv({ path: '.env.local' })

import { createClient } from '@supabase/supabase-js'
import { readFile } from 'node:fs/promises'

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY

if (!supabaseUrl || !serviceRoleKey) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env')
  process.exit(1)
}

const supabase = createClient(supabaseUrl, serviceRoleKey)

type BokioAddress = {
  Street1: string | null
  Street2: string | null
  City: string | null
  PostalCode: string | null
  Country: string | null
  AddressString?: string | null
}

type BokioSupplier = {
  Id: string
  Name: string
  OrgNumber: string | null
  TaxRegistrationNumber: string | null
  Address: BokioAddress | null
  Email: string | null
  Phone: string | null
}

type BokioPayload = {
  Data: BokioSupplier[]
  Success: boolean
}

function normalizeCountry(raw: string | null | undefined): string {
  if (!raw) return 'SE'
  const v = raw.trim().toLowerCase()
  if (v === 'sverige' || v === 'sweden' || v === 'se') return 'SE'
  return raw.trim().toUpperCase().slice(0, 2)
}

function nullIfBlank(v: string | null | undefined): string | null {
  if (v == null) return null
  const t = v.trim()
  return t.length > 0 ? t : null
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
  const jsonPath = process.argv[2]
  const companyIdArg = process.argv[3]
  if (!jsonPath) {
    console.error('Usage: npx tsx scripts/import-bokio-suppliers.ts <json-path> [company_id]')
    process.exit(1)
  }

  const { companyId, userId } = await resolveCompany(companyIdArg)
  console.log(`Company: ${companyId}  User: ${userId}`)

  const raw = await readFile(jsonPath, 'utf-8')
  const payload = JSON.parse(raw) as BokioPayload
  if (!payload.Data || !Array.isArray(payload.Data)) {
    throw new Error('Expected top-level { Data: [...] } in JSON file')
  }
  console.log(`Found ${payload.Data.length} suppliers in ${jsonPath}`)

  const { data: existing, error: existingErr } = await supabase
    .from('suppliers')
    .select('id, name, org_number')
    .eq('company_id', companyId)
  if (existingErr) throw new Error(`Failed to load existing suppliers: ${existingErr.message}`)

  const byOrg = new Map<string, { id: string; name: string }>()
  const byName = new Map<string, { id: string; name: string }>()
  for (const s of existing ?? []) {
    if (s.org_number) byOrg.set(s.org_number, { id: s.id, name: s.name })
    byName.set(s.name.trim().toLowerCase(), { id: s.id, name: s.name })
  }

  let inserted = 0
  let skippedDuplicate = 0
  let failed = 0

  for (const sup of payload.Data) {
    const name = nullIfBlank(sup.Name)
    if (!name) {
      console.log(`  ✗ <missing name> (id ${sup.Id}) — skipped`)
      failed++
      continue
    }

    const orgNumber = nullIfBlank(sup.OrgNumber)
    const dupe = (orgNumber && byOrg.get(orgNumber)) || byName.get(name.toLowerCase())
    if (dupe) {
      console.log(`  · ${name}: already exists as ${dupe.name} (${dupe.id}) — skipped`)
      skippedDuplicate++
      continue
    }

    const row = {
      user_id: userId,
      company_id: companyId,
      name,
      supplier_type: 'swedish_business',
      org_number: orgNumber,
      vat_number: nullIfBlank(sup.TaxRegistrationNumber),
      email: nullIfBlank(sup.Email),
      phone: nullIfBlank(sup.Phone),
      address_line1: nullIfBlank(sup.Address?.Street1),
      address_line2: nullIfBlank(sup.Address?.Street2),
      postal_code: nullIfBlank(sup.Address?.PostalCode),
      city: nullIfBlank(sup.Address?.City),
      country: normalizeCountry(sup.Address?.Country),
      default_payment_terms: 30,
      default_currency: 'SEK',
    }

    const { data: created, error: insertErr } = await supabase
      .from('suppliers')
      .insert(row)
      .select('id, name, org_number')
      .single()
    if (insertErr || !created) {
      console.log(`  ✗ ${name}: insert failed — ${insertErr?.message}`)
      failed++
      continue
    }

    if (created.org_number) byOrg.set(created.org_number, { id: created.id, name: created.name })
    byName.set(created.name.trim().toLowerCase(), { id: created.id, name: created.name })

    console.log(`  ✓ ${name}${orgNumber ? ` (${orgNumber})` : ''}`)
    inserted++
  }

  console.log(`\nSummary: ${inserted} inserted, ${skippedDuplicate} duplicates skipped, ${failed} failed`)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
