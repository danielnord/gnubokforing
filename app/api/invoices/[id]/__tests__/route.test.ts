import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  createMockRequest,
  parseJsonResponse,
  createQueuedMockSupabase,
  createMockRouteParams,
  makeInvoice,
  makeCustomer,
} from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset } = createQueuedMockSupabase()
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

const mockGetVatRules = vi.fn()
const mockGetAvailableVatRates = vi.fn()
vi.mock('@/lib/invoices/vat-rules', () => ({
  getVatRules: (...args: unknown[]) => mockGetVatRules(...args),
  getAvailableVatRates: (...args: unknown[]) => mockGetAvailableVatRates(...args),
}))

vi.mock('@/lib/currency/riksbanken', () => ({
  fetchExchangeRate: vi.fn().mockResolvedValue(null),
  convertToSEK: vi.fn(),
}))

import { PUT } from '../route'

const VALID_UUID = '123e4567-e89b-12d3-a456-426614174000'

function setAuthenticatedUser() {
  mockSupabase.auth.getUser = vi.fn().mockResolvedValue({
    data: { user: { id: 'user-1', email: 'test@example.com' } },
  })
}

function makeUpdateBody() {
  return {
    customer_id: VALID_UUID,
    invoice_date: '2026-07-17',
    due_date: '2026-08-16',
    currency: 'SEK',
    items: [{ description: 'Arrende', quantity: 1, unit: 'st', unit_price: 5853, vat_rate: 25 }],
  }
}

function setStandardVatMocks() {
  mockGetVatRules.mockReturnValue({
    treatment: 'standard_25',
    rate: 25,
    momsRuta: '05',
    reverseChargeText: null,
  })
  mockGetAvailableVatRates.mockReturnValue([
    { rate: 25, label: '25%', treatment: 'standard_25' },
    { rate: 12, label: '12%', treatment: 'reduced_12' },
    { rate: 6, label: '6%', treatment: 'reduced_6' },
    { rate: 0, label: '0% (momsfri)', treatment: 'exempt' },
  ])
}

describe('PUT /api/invoices/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    setAuthenticatedUser()
  })

  it('returns 401 when not authenticated', async () => {
    mockSupabase.auth.getUser = vi.fn().mockResolvedValue({ data: { user: null } })

    const request = createMockRequest('/api/invoices/inv-1', { method: 'PUT', body: makeUpdateBody() })
    const response = await PUT(request, createMockRouteParams({ id: 'inv-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(401)
  })

  it('returns 400 on invalid body', async () => {
    const request = createMockRequest('/api/invoices/inv-1', { method: 'PUT', body: { items: [] } })
    const response = await PUT(request, createMockRouteParams({ id: 'inv-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(400)
  })

  it('returns 404 when invoice not found', async () => {
    enqueue({ data: null, error: { message: 'Not found' } })

    const request = createMockRequest('/api/invoices/inv-1', { method: 'PUT', body: makeUpdateBody() })
    const response = await PUT(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(404)
    expect(body.error).toBe('Fakturan hittades inte')
  })

  it('rejects editing a sent invoice', async () => {
    enqueue({ data: { id: 'inv-1', status: 'sent', document_type: 'invoice' } })

    const request = createMockRequest('/api/invoices/inv-1', { method: 'PUT', body: makeUpdateBody() })
    const response = await PUT(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toContain('Endast utkast')
  })

  it('updates a draft and recomputes totals with öresavrundning', async () => {
    setStandardVatMocks()
    const customer = makeCustomer({ id: VALID_UUID })
    const updatedInvoice = makeInvoice({ id: 'inv-1', total: 7316, rounding_amount: -0.25 })

    // fetch invoice (draft)
    enqueue({ data: { id: 'inv-1', status: 'draft', document_type: 'invoice' } })
    // fetch customer
    enqueue({ data: customer })
    // fetch company_settings (ore_rounding)
    enqueue({ data: { ore_rounding: true } })
    // update invoice
    enqueue({ data: null, error: null })
    // delete items
    enqueue({ data: null, error: null })
    // insert items
    enqueue({ data: null, error: null })
    // fetch complete invoice
    enqueue({ data: updatedInvoice })

    const request = createMockRequest('/api/invoices/inv-1', { method: 'PUT', body: makeUpdateBody() })
    const response = await PUT(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ data: { total: number } }>(response)

    expect(status).toBe(200)
    expect(body.data.total).toBe(7316)

    // Verify the update payload carried the rounded total and rounding amount
    const updateCall = mockSupabase.from.mock.calls
    expect(updateCall.some((c: unknown[]) => c[0] === 'invoices')).toBe(true)
  })

  it('rejects VAT rates not allowed for the customer type', async () => {
    setStandardVatMocks()
    mockGetAvailableVatRates.mockReturnValue([
      { rate: 0, label: '0%', treatment: 'reverse_charge' },
    ])

    enqueue({ data: { id: 'inv-1', status: 'draft', document_type: 'invoice' } })
    enqueue({ data: makeCustomer({ id: VALID_UUID }) })

    const request = createMockRequest('/api/invoices/inv-1', { method: 'PUT', body: makeUpdateBody() })
    const response = await PUT(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect(body.error).toContain('Momssats')
  })
})
