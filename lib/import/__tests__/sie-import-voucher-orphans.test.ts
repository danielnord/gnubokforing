import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { importVouchers } from '../sie-import'
import type { ParsedSIEFile } from '../types'

/**
 * Table/operation-aware Supabase mock for importVouchers.
 *
 * importVouchers runs: chart_of_accounts select → next_voucher_number rpc →
 * reserve_voucher_range rpc → [per batch] journal_entries insert+select →
 * journal_entry_lines insert (with retry) → (on failure) journal_entries update
 * → release_voucher_range rpc. We resolve each builder by (table, op) and record
 * every journal_entries UPDATE so the test can assert orphan cancellation.
 */
function makeMock(opts: { lineInsertFails: boolean }) {
  const cancelUpdates: Array<{ payload: Record<string, unknown>; ids: unknown }> = []
  let headerSeq = 0

  function builder(table: string) {
    const b: Record<string, unknown> = {}
    let op: 'select' | 'insert' | 'update' | null = null
    let updatePayload: Record<string, unknown> | null = null
    let inIds: unknown = null

    b.select = vi.fn(() => { if (!op) op = 'select'; return b })
    b.insert = vi.fn(() => { op = 'insert'; return b })
    b.update = vi.fn((payload: Record<string, unknown>) => { op = 'update'; updatePayload = payload; return b })
    b.in = vi.fn((_col: string, ids: unknown) => { inIds = ids; return b })
    b.eq = vi.fn(() => b)
    b.lte = vi.fn(() => b)
    b.gte = vi.fn(() => b)
    b.lt = vi.fn(() => b)
    b.gt = vi.fn(() => b)
    b.order = vi.fn(() => b)
    b.limit = vi.fn(() => b)

    const resolve = () => {
      if (table === 'chart_of_accounts') {
        return {
          data: [
            { id: 'acc-1930', account_number: '1930' },
            { id: 'acc-3001', account_number: '3001' },
          ],
          error: null,
        }
      }
      if (table === 'journal_entries' && op === 'insert') {
        // Header insert succeeds: return one id per voucher in the batch.
        const ids = [{ id: `je-${++headerSeq}` }, { id: `je-${++headerSeq}` }]
        return { data: ids, error: null }
      }
      if (table === 'journal_entry_lines' && op === 'insert') {
        return opts.lineInsertFails
          ? { error: { message: 'lines boom' } }
          : { error: null }
      }
      if (table === 'journal_entries' && op === 'update') {
        cancelUpdates.push({ payload: updatePayload!, ids: inIds })
        return { error: null }
      }
      return { data: null, error: null }
    }

    b.single = vi.fn(async () => resolve())
    b.maybeSingle = vi.fn(async () => resolve())
    b.then = (res: (v: unknown) => void) => res(resolve())
    return b
  }

  const supabase = {
    from: vi.fn((table: string) => builder(table)),
    rpc: vi.fn(async (name: string) => {
      if (name === 'next_voucher_number') return { data: 1, error: null }
      return { data: null, error: null }
    }),
  }

  return { supabase, cancelUpdates }
}

function makeParsedWithTwoVouchers(): ParsedSIEFile {
  const mkVoucher = (n: number) => ({
    series: 'V',
    number: n,
    date: new Date(2024, 0, 10 + n),
    description: `Voucher ${n}`,
    lines: [
      { account: '1930', amount: 1000 },
      { account: '3001', amount: -1000 },
    ],
  })
  return {
    header: {
      sieType: 4, flagga: 0, program: 'Bokio', programVersion: '1.0',
      generatedDate: '2024-01-01', format: 'PC8', companyName: 'Test',
      orgNumber: '5566778899', address: null,
      fiscalYears: [{ yearIndex: 0, start: '2024-01-01', end: '2024-12-31' }],
      currency: 'SEK', kontoPlanType: 'BAS2014',
    },
    accounts: [{ number: '1930', name: 'Bank' }, { number: '3001', name: 'Försäljning' }],
    openingBalances: [],
    closingBalances: [],
    resultBalances: [],
    vouchers: [mkVoucher(1), mkVoucher(2)],
    issues: [],
    stats: {
      totalAccounts: 2, totalVouchers: 2, totalTransactionLines: 4,
      fiscalYearStart: '2024-01-01', fiscalYearEnd: '2024-12-31',
    },
  }
}

const accountMap = new Map([['1930', '1930'], ['3001', '3001']])

describe('importVouchers — orphaned posted-header cleanup', () => {
  let restoreSetTimeout: () => void

  beforeEach(() => {
    vi.clearAllMocks()
    // Make retry backoff instant — the real code sleeps 1s/2s/4s between retries.
    const original = global.setTimeout
    // @ts-expect-error — test stub runs the callback synchronously
    global.setTimeout = (fn: () => void) => { fn(); return 0 }
    restoreSetTimeout = () => { global.setTimeout = original }
  })

  afterEach(() => restoreSetTimeout())

  it('cancels orphaned posted headers when the line insert fails', async () => {
    const { supabase, cancelUpdates } = makeMock({ lineInsertFails: true })

    const result = await importVouchers(
      // @ts-expect-error minimal mock
      supabase, 'company-1', 'user-1', 'period-2024',
      makeParsedWithTwoVouchers(), accountMap, 'B'
    )

    // No voucher should be counted as created — the lines never landed.
    expect(result.created).toBe(0)
    expect(result.ids).toHaveLength(0)
    expect(result.voucherNumberMapping).toHaveLength(0)
    expect(result.failedBatches).toBe(1)
    expect(result.errors.some((e) => /rader misslyckades/.test(e))).toBe(true)

    // The orphaned posted headers must have been cancelled.
    expect(cancelUpdates).toHaveLength(1)
    expect(cancelUpdates[0].payload).toEqual({ status: 'cancelled' })
    expect(cancelUpdates[0].ids).toEqual(['je-1', 'je-2'])

    // Movements must NOT be tracked for the failed batch (would skew the
    // migration adjustment otherwise).
    expect(result.movementsByAccount.size).toBe(0)
  })

  it('counts vouchers and skips cancellation when lines insert succeeds', async () => {
    const { supabase, cancelUpdates } = makeMock({ lineInsertFails: false })

    const result = await importVouchers(
      // @ts-expect-error minimal mock
      supabase, 'company-1', 'user-1', 'period-2024',
      makeParsedWithTwoVouchers(), accountMap, 'B'
    )

    expect(result.created).toBe(2)
    expect(result.ids).toEqual(['je-1', 'je-2'])
    expect(result.voucherNumberMapping).toHaveLength(2)
    expect(result.failedBatches).toBe(0)
    expect(cancelUpdates).toHaveLength(0)
    // Net movement: 1930 +1000*2, 3001 -1000*2
    expect(result.movementsByAccount.get('1930')).toBe(2000)
    expect(result.movementsByAccount.get('3001')).toBe(-2000)
  })
})
