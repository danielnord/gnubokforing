import { createClient } from '@/lib/supabase/server'
import { NextResponse } from 'next/server'
import { requireCompanyId } from '@/lib/company/context'
import { requireWritePermission } from '@/lib/auth/require-write'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { z } from 'zod'
import { validateBody } from '@/lib/api/validate'

/**
 * Account number used for öres-/kronutjämning (rounding). Excluded from
 * signature matching so a template still matches an entry that picked up a
 * rounding line of a few öre.
 */
const ROUNDING_ACCOUNT = '3740'

interface SignatureLineEntry { account_number: string; debit_amount: number | string; credit_amount: number | string }
interface SignatureLineTemplate { account: string; side: 'debit' | 'credit' }

function entrySignature(lines: SignatureLineEntry[] | null | undefined): string {
  if (!lines || !lines.length) return ''
  const pairs = new Set<string>()
  for (const l of lines) {
    if (l.account_number === ROUNDING_ACCOUNT) continue
    const debit = Number(l.debit_amount) || 0
    const credit = Number(l.credit_amount) || 0
    if (debit === 0 && credit === 0) continue
    pairs.add(`${l.account_number}:${debit > credit ? 'D' : 'C'}`)
  }
  return Array.from(pairs).sort().join(',')
}

function templateSignature(lines: SignatureLineTemplate[] | null | undefined): string {
  if (!lines || !lines.length) return ''
  const pairs = new Set<string>()
  for (const l of lines) {
    if (l.account === ROUNDING_ACCOUNT) continue
    pairs.add(`${l.account}:${l.side === 'debit' ? 'D' : 'C'}`)
  }
  return Array.from(pairs).sort().join(',')
}

const BookingTemplateLineSchema = z.object({
  account: z.string().regex(/^\d{4}$/),
  label: z.string().min(1),
  side: z.enum(['debit', 'credit']),
  type: z.enum(['business', 'vat', 'settlement']),
  ratio: z.number().min(0).max(10).optional(),
  vat_rate: z.number().min(0).max(1).optional(),
})

const CreateBookingTemplateSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(2000).default(''),
  category: z.enum([
    'eu_trade', 'tax_account', 'private_transfer',
    'salary', 'representation', 'year_end',
    'vat', 'financial', 'other',
  ]).default('other'),
  entity_type: z.enum(['all', 'enskild_firma', 'aktiebolag']).default('all'),
  lines: z.array(BookingTemplateLineSchema).min(2),
  team_id: z.string().uuid().optional(),
})

/**
 * GET /api/settings/booking-templates
 * Returns all templates visible to the current user (system + company + team).
 *
 * Each template includes a `usage_count` derived from posted journal entries:
 * we build an account+side signature for every posted entry (excluding 3740
 * rounding lines) and match it against each template's signature. This makes
 * "Dina vanligaste mallar" reflect actual historical bookkeeping, not
 * just alphabetical order.
 */
export async function GET() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  // RLS handles scoping (system OR company OR team)
  const { data: templates, error } = await supabase
    .from('booking_template_library')
    .select('*')
    .eq('is_active', true)
    .order('is_system', { ascending: false })
    .order('category')
    .order('name')

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // Compute usage from posted journal entries (RLS already scopes to user's companies).
  // The two-step fetch (entries → lines) keeps the payload small per query and
  // lets pagination handle companies with deep history.
  let entryLines: Array<{ journal_entry_id: string; account_number: string; debit_amount: number | string; credit_amount: number | string }> = []
  try {
    const postedEntries = await fetchAllRows<{ id: string }>(({ from, to }) =>
      supabase
        .from('journal_entries')
        .select('id')
        .eq('status', 'posted')
        .range(from, to)
    )

    if (postedEntries.length) {
      const entryIds = postedEntries.map((e) => e.id)
      // Chunk the IN-list so very deep histories don't blow up the query string
      const CHUNK = 500
      for (let i = 0; i < entryIds.length; i += CHUNK) {
        const slice = entryIds.slice(i, i + CHUNK)
        const lines = await fetchAllRows<typeof entryLines[number]>(({ from, to }) =>
          supabase
            .from('journal_entry_lines')
            .select('journal_entry_id, account_number, debit_amount, credit_amount')
            .in('journal_entry_id', slice)
            .range(from, to)
        )
        entryLines = entryLines.concat(lines)
      }
    }
  } catch {
    // If usage computation fails, fall back to zero counts rather than 500ing
    // the templates fetch — the UI still works, just without usage ordering.
    entryLines = []
  }

  // Group lines by entry, then count signatures
  const linesByEntry = new Map<string, typeof entryLines>()
  for (const l of entryLines) {
    const arr = linesByEntry.get(l.journal_entry_id) || []
    arr.push(l)
    linesByEntry.set(l.journal_entry_id, arr)
  }

  const sigCounts = new Map<string, number>()
  for (const lines of linesByEntry.values()) {
    const sig = entrySignature(lines)
    if (!sig) continue
    sigCounts.set(sig, (sigCounts.get(sig) ?? 0) + 1)
  }

  const enriched = (templates ?? []).map((t) => ({
    ...t,
    usage_count: sigCounts.get(templateSignature(t.lines)) ?? 0,
  }))

  return NextResponse.json({ data: enriched })
}

/**
 * POST /api/settings/booking-templates
 * Create a company-scoped or team-scoped template.
 */
export async function POST(request: Request) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const writeCheck = await requireWritePermission(supabase, user.id)
  if (!writeCheck.ok) return writeCheck.response

  const result = await validateBody(request, CreateBookingTemplateSchema)
  if (!result.success) return result.response

  const body = result.data
  const companyId = body.team_id ? null : await requireCompanyId(supabase, user.id)

  const { data, error } = await supabase
    .from('booking_template_library')
    .insert({
      company_id: companyId,
      team_id: body.team_id ?? null,
      created_by: user.id,
      name: body.name,
      description: body.description,
      category: body.category,
      entity_type: body.entity_type,
      lines: body.lines,
      is_system: false,
    })
    .select()
    .single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  return NextResponse.json({ data }, { status: 201 })
}

/**
 * DELETE /api/settings/booking-templates
 * Soft-delete a template by id (company or team scope only, never system).
 */
export async function DELETE(request: Request) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const writeCheck = await requireWritePermission(supabase, user.id)
  if (!writeCheck.ok) return writeCheck.response

  let id: string | undefined
  try {
    const body = await request.json()
    id = body?.id
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }
  if (!id) return NextResponse.json({ error: 'Missing id' }, { status: 400 })

  // RLS prevents deleting system templates (btl_delete policy checks NOT is_system)
  const { error } = await supabase
    .from('booking_template_library')
    .update({ is_active: false })
    .eq('id', id)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  return NextResponse.json({ data: { success: true } })
}
