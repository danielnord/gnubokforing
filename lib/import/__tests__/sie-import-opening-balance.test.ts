import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ParsedSIEFile } from '../types'

// Mock the engine so no real journal entry is created — we only care about the
// side effect on fiscal_periods.
vi.mock('@/lib/bookkeeping/engine', () => ({
  createJournalEntry: vi.fn(async () => ({ id: 'ob-entry-1' })),
}))

import { createOpeningBalanceEntry } from '../sie-import'
import { createJournalEntry } from '@/lib/bookkeeping/engine'

/**
 * Minimal chainable Supabase mock that records calls to
 * .from('fiscal_periods').update({...}).eq(...).eq(...) so the test can assert
 * the opening_balance_entry_id wiring fires. update() resolves to a configurable
 * result (default: no error).
 */
function makeRecordingClient(updateResult: { error: unknown } = { error: null }) {
  const updateCalls: Record<string, unknown>[] = []
  const fromTables: string[] = []

  const builder: Record<string, unknown> = {}
  builder.select = vi.fn(() => builder)
  builder.eq = vi.fn(() => builder)
  builder.update = vi.fn((payload: Record<string, unknown>) => {
    updateCalls.push(payload)
    return builder
  })
  // Thenable so `await supabase.from(...).update(...).eq(...).eq(...)` resolves
  builder.then = (resolve: (v: unknown) => void) => resolve(updateResult)

  const supabase = {
    from: vi.fn((table: string) => {
      fromTables.push(table)
      return builder
    }),
  }

  return { supabase, updateCalls, fromTables }
}

function makeParsed(): ParsedSIEFile {
  return {
    header: {
      sieType: 4,
      flagga: 0,
      program: 'Bokio',
      programVersion: '1.0',
      generatedDate: '2026-01-01',
      format: 'PC8',
      companyName: 'Hörröd',
      orgNumber: '830408-3598',
      address: null,
      fiscalYears: [{ yearIndex: 0, start: '2024-01-01', end: '2024-12-31' }],
      currency: 'SEK',
      kontoPlanType: 'BAS2014',
    },
    accounts: [
      { number: '1930', name: 'Företagskonto' },
      { number: '2440', name: 'Leverantörsskulder' },
    ],
    openingBalances: [
      { yearIndex: 0, account: '1930', amount: 100000 },
      { yearIndex: 0, account: '2440', amount: -100000 },
    ],
    closingBalances: [],
    resultBalances: [],
    vouchers: [],
    issues: [],
    stats: {
      totalAccounts: 2,
      totalVouchers: 0,
      totalTransactionLines: 0,
      fiscalYearStart: '2024-01-01',
      fiscalYearEnd: '2024-12-31',
    },
  }
}

describe('createOpeningBalanceEntry', () => {
  const accountMap = new Map([
    ['1930', '1930'],
    ['2440', '2440'],
  ])

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('registers the entry as the fiscal period opening balance source', async () => {
    // Regression guard: without updating fiscal_periods.opening_balance_entry_id,
    // getOpeningBalances() falls back to summing prior entries AND this in-period
    // OB entry double-counts opening balances across multi-year SIE imports.
    const { supabase, updateCalls, fromTables } = makeRecordingClient()

    const entryId = await createOpeningBalanceEntry(
      // @ts-expect-error — minimal mock client
      supabase,
      'company-1',
      'user-1',
      'period-2024',
      makeParsed(),
      accountMap,
      0
    )

    expect(entryId).toBe('ob-entry-1')
    expect(createJournalEntry).toHaveBeenCalledOnce()

    // It must update fiscal_periods exactly once with both flags set.
    expect(fromTables).toContain('fiscal_periods')
    expect(updateCalls).toHaveLength(1)
    expect(updateCalls[0]).toEqual({
      opening_balance_entry_id: 'ob-entry-1',
      opening_balances_set: true,
    })
  })

  it('dates the opening entry at fiscal year start (inside the period)', async () => {
    const { supabase } = makeRecordingClient()

    await createOpeningBalanceEntry(
      // @ts-expect-error — minimal mock client
      supabase,
      'company-1',
      'user-1',
      'period-2024',
      makeParsed(),
      accountMap,
      0
    )

    expect(createJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({
        fiscal_period_id: 'period-2024',
        entry_date: '2024-01-01',
        source_type: 'opening_balance',
        voucher_series: 'A',
      })
    )
  })

  it('throws if the fiscal period update fails (never silently skips the flag)', async () => {
    const { supabase } = makeRecordingClient({ error: { message: 'permission denied' } })

    await expect(
      createOpeningBalanceEntry(
        // @ts-expect-error — minimal mock client
        supabase,
        'company-1',
        'user-1',
        'period-2024',
        makeParsed(),
        accountMap,
        0
      )
    ).rejects.toThrow(/opening_balance_entry_id/)
  })

  it('returns null without touching fiscal_periods when there are no current-year balances', async () => {
    const { supabase, updateCalls } = makeRecordingClient()
    const parsed = makeParsed()
    parsed.openingBalances = [{ yearIndex: -1, account: '1930', amount: 999 }] // prior year only

    const entryId = await createOpeningBalanceEntry(
      // @ts-expect-error — minimal mock client
      supabase,
      'company-1',
      'user-1',
      'period-2024',
      parsed,
      accountMap,
      0
    )

    expect(entryId).toBeNull()
    expect(createJournalEntry).not.toHaveBeenCalled()
    expect(updateCalls).toHaveLength(0)
  })
})
