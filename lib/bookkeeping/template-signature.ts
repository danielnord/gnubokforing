/**
 * Account+side signatures for matching booking templates against historical
 * journal entries. Used by GET /api/settings/booking-templates to derive a
 * usage_count per template so the wizard's "Dina vanligaste mallar" list
 * reflects the user's real posting patterns.
 *
 * A signature is the sorted, deduplicated list of "<account>:D|C" pairs.
 * Two entries with the same accounts on the same sides produce the same
 * signature even if the amounts or sort orders differ.
 */

/**
 * Öres-/kronutjämning account — excluded from signatures so a template still
 * matches an entry that happens to carry a few öre of rounding.
 */
export const ROUNDING_ACCOUNT = '3740'

export interface SignatureLineEntry {
  account_number: string
  debit_amount: number | string
  credit_amount: number | string
}

export interface SignatureLineTemplate {
  account: string
  side: 'debit' | 'credit'
}

export function entrySignature(lines: SignatureLineEntry[] | null | undefined): string {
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

export function templateSignature(lines: SignatureLineTemplate[] | null | undefined): string {
  if (!lines || !lines.length) return ''
  const pairs = new Set<string>()
  for (const l of lines) {
    if (l.account === ROUNDING_ACCOUNT) continue
    pairs.add(`${l.account}:${l.side === 'debit' ? 'D' : 'C'}`)
  }
  return Array.from(pairs).sort().join(',')
}
