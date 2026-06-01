import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ensureFiscalPeriod } from '../sie-import'

/**
 * Ordered Supabase mock. Terminal calls (.single()/.maybeSingle()/await) pull
 * the next queued result in call order. Every .update(payload) chain is
 * recorded (payload + accumulated .eq filters) when it resolves, so tests can
 * assert how the previous_period_id chain gets wired.
 */
function makeMock(queue: Array<{ data?: unknown; error?: unknown }>) {
  let idx = 0
  const next = () => queue[idx++] ?? { data: null, error: null }
  const updateLog: Array<{ payload: Record<string, unknown>; filters: Record<string, unknown> }> = []

  function makeBuilder() {
    const b: Record<string, unknown> = {}
    let updatePayload: Record<string, unknown> | null = null
    const filters: Record<string, unknown> = {}

    for (const m of ['select', 'insert', 'lte', 'gte', 'lt', 'gt', 'order', 'limit']) {
      b[m] = vi.fn(() => b)
    }
    b.update = vi.fn((payload: Record<string, unknown>) => {
      updatePayload = payload
      return b
    })
    b.eq = vi.fn((col: string, val: unknown) => {
      filters[col] = val
      return b
    })
    b.single = vi.fn(async () => next())
    b.maybeSingle = vi.fn(async () => next())
    b.then = (resolve: (v: unknown) => void) => {
      if (updatePayload) updateLog.push({ payload: updatePayload, filters: { ...filters } })
      resolve(next())
    }
    return b
  }

  const supabase = { from: vi.fn(() => makeBuilder()) }
  return { supabase, updateLog }
}

describe('ensureFiscalPeriod — previous_period_id chaining', () => {
  beforeEach(() => vi.clearAllMocks())

  it('links the new period back to its immediate predecessor', async () => {
    // Sequence: containing(null) → overlapping([]) → insert(new) →
    //   predecessor({id:pred}) → predUpdate(ok) → successor(null)
    const { supabase, updateLog } = makeMock([
      { data: null },                    // containing check (.single)
      { data: [] },                      // overlapping check (await)
      { data: { id: 'period-2025' } },   // insert (.single)
      { data: { id: 'period-2024' } },   // predecessor (.maybeSingle)
      { error: null },                   // predecessor update (await)
      { data: null },                    // successor (.maybeSingle)
    ])

    const id = await ensureFiscalPeriod(
      // @ts-expect-error minimal mock
      supabase,
      'company-1',
      '2025-01-01',
      '2025-12-31'
    )

    expect(id).toBe('period-2025')
    // Exactly one update: the new period points back at its predecessor.
    expect(updateLog).toHaveLength(1)
    expect(updateLog[0].payload).toEqual({ previous_period_id: 'period-2024' })
    expect(updateLog[0].filters).toEqual({ id: 'period-2025', company_id: 'company-1' })
  })

  it('re-points an existing successor when a year is imported out of order', async () => {
    // Importing 2024 AFTER 2025 already exists: 2024 has no predecessor, but
    // the existing 2025 successor must be re-pointed to 2024.
    const { supabase, updateLog } = makeMock([
      { data: null },                    // containing
      { data: [] },                      // overlapping
      { data: { id: 'period-2024' } },   // insert
      { data: null },                    // predecessor (none — 2024 is earliest)
      { data: { id: 'period-2025' } },   // successor (2025 exists)
      { error: null },                   // successor update
    ])

    const id = await ensureFiscalPeriod(
      // @ts-expect-error minimal mock
      supabase,
      'company-1',
      '2024-01-01',
      '2024-12-31'
    )

    expect(id).toBe('period-2024')
    expect(updateLog).toHaveLength(1)
    expect(updateLog[0].payload).toEqual({ previous_period_id: 'period-2024' })
    expect(updateLog[0].filters).toEqual({ id: 'period-2025', company_id: 'company-1' })
  })

  it('links both directions when inserting a period between two existing ones', async () => {
    // Import 2024 when both 2023 (predecessor) and 2025 (successor) exist.
    const { supabase, updateLog } = makeMock([
      { data: null },                    // containing
      { data: [] },                      // overlapping
      { data: { id: 'period-2024' } },   // insert
      { data: { id: 'period-2023' } },   // predecessor
      { error: null },                   // predecessor update
      { data: { id: 'period-2025' } },   // successor
      { error: null },                   // successor update
    ])

    await ensureFiscalPeriod(
      // @ts-expect-error minimal mock
      supabase,
      'company-1',
      '2024-01-01',
      '2024-12-31'
    )

    expect(updateLog).toHaveLength(2)
    // new → predecessor
    expect(updateLog[0]).toEqual({
      payload: { previous_period_id: 'period-2023' },
      filters: { id: 'period-2024', company_id: 'company-1' },
    })
    // successor → new
    expect(updateLog[1]).toEqual({
      payload: { previous_period_id: 'period-2024' },
      filters: { id: 'period-2025', company_id: 'company-1' },
    })
  })

  it('does not chain when an existing period already contains the SIE range', async () => {
    const { supabase, updateLog } = makeMock([
      { data: { id: 'existing-period' } },  // containing check hits
    ])

    const id = await ensureFiscalPeriod(
      // @ts-expect-error minimal mock
      supabase,
      'company-1',
      '2024-03-01',
      '2024-11-30'
    )

    expect(id).toBe('existing-period')
    expect(updateLog).toHaveLength(0)
  })
})
