import { createClient } from '@/lib/supabase/server'
import { NextResponse } from 'next/server'
import { requireCompanyId } from '@/lib/company/context'
import { requireWritePermission } from '@/lib/auth/require-write'
import { validateBody } from '@/lib/api/validate'
import { UpdateInvoiceSchema } from '@/lib/api/schemas'
import { getVatRules, getAvailableVatRates } from '@/lib/invoices/vat-rules'
import { applyOreRounding } from '@/lib/invoices/ore-rounding'
import { fetchExchangeRate, convertToSEK } from '@/lib/currency/riksbanken'

/**
 * GET /api/invoices/[id]
 *
 * Returns a single invoice with its customer and line items, scoped to the
 * active company. Items are sorted by sort_order to match the rendering order
 * used elsewhere (PDF, detail page).
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const companyId = await requireCompanyId(supabase, user.id)

  const { data: invoice, error } = await supabase
    .from('invoices')
    .select('*, customer:customers(*), items:invoice_items(*)')
    .eq('id', id)
    .eq('company_id', companyId)
    .single()

  if (error || !invoice) {
    return NextResponse.json({ error: 'Invoice not found' }, { status: 404 })
  }

  // Sort items by sort_order for stable display (Supabase nested selects are unordered)
  if (Array.isArray(invoice.items)) {
    invoice.items.sort((a: { sort_order: number }, b: { sort_order: number }) => a.sort_order - b.sort_order)
  }

  return NextResponse.json({ data: invoice })
}

/**
 * PUT /api/invoices/[id]
 *
 * Updates a draft invoice (customer, dates, items, references, notes) and
 * recomputes totals including öresavrundning. Only drafts are editable —
 * a sent invoice is an issued verifikation per BFL and must be corrected
 * via credit note instead.
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const writeCheck = await requireWritePermission(supabase, user.id)
  if (!writeCheck.ok) return writeCheck.response

  const companyId = await requireCompanyId(supabase, user.id)

  const result = await validateBody(request, UpdateInvoiceSchema)
  if (!result.success) return result.response
  const input = result.data

  // Fetch the invoice — only drafts are editable. (The journal entry is
  // created when the invoice is sent, which also moves it out of 'draft',
  // so the status check alone guards the bookkeeping.)
  const { data: invoice, error: invoiceError } = await supabase
    .from('invoices')
    .select('id, status, document_type')
    .eq('id', id)
    .eq('company_id', companyId)
    .single()

  if (invoiceError || !invoice) {
    return NextResponse.json({ error: 'Fakturan hittades inte' }, { status: 404 })
  }

  if (invoice.status !== 'draft') {
    return NextResponse.json(
      { error: 'Endast utkast kan redigeras. Skickade fakturor rättas med kreditfaktura.' },
      { status: 400 }
    )
  }

  const documentType = invoice.document_type || 'invoice'

  // Fetch customer for VAT rules
  const { data: customer, error: customerError } = await supabase
    .from('customers')
    .select('*')
    .eq('id', input.customer_id)
    .eq('company_id', companyId)
    .single()

  if (customerError || !customer) {
    return NextResponse.json({ error: 'Customer not found' }, { status: 404 })
  }

  const vatRules = getVatRules(customer.customer_type, customer.vat_number_validated)
  const availableRates = getAvailableVatRates(customer.customer_type, customer.vat_number_validated)
  const allowedRates = new Set(availableRates.map((r) => r.rate))

  // Recompute totals (same rules as invoice creation)
  const subtotal = input.items.reduce((sum, item) => sum + item.quantity * item.unit_price, 0)

  let vatAmount = 0
  if (documentType !== 'delivery_note') {
    for (const item of input.items) {
      const itemRate = item.vat_rate !== undefined ? item.vat_rate : vatRules.rate
      if (!allowedRates.has(itemRate)) {
        return NextResponse.json(
          { error: `Momssats ${itemRate}% är inte tillåten för denna kundtyp` },
          { status: 400 }
        )
      }
      const lineTotal = item.quantity * item.unit_price
      vatAmount += Math.round(lineTotal * itemRate / 100 * 100) / 100
    }
  }

  const { data: roundingSettings } = await supabase
    .from('company_settings')
    .select('ore_rounding')
    .eq('company_id', companyId)
    .single()

  const { total, roundingAmount } = documentType === 'delivery_note'
    ? { total: 0, roundingAmount: 0 }
    : applyOreRounding(subtotal + vatAmount, input.currency, roundingSettings?.ore_rounding ?? true)

  // Currency conversion for non-SEK invoices
  let exchangeRate: number | null = null
  let exchangeRateDate: string | null = null
  let subtotalSek: number | null = null
  let vatAmountSek: number | null = null
  let totalSek: number | null = null

  if (input.currency !== 'SEK') {
    const rateData = await fetchExchangeRate(input.currency)
    if (rateData) {
      exchangeRate = rateData.rate
      exchangeRateDate = rateData.date
      subtotalSek = convertToSEK(subtotal, exchangeRate)
      vatAmountSek = convertToSEK(vatAmount, exchangeRate)
      totalSek = convertToSEK(total, exchangeRate)
    }
  }

  const uniqueRates = new Set(input.items.map((item) => item.vat_rate ?? vatRules.rate))
  const isMixedRate = uniqueRates.size > 1

  const { error: updateError } = await supabase
    .from('invoices')
    .update({
      customer_id: input.customer_id,
      invoice_date: input.invoice_date,
      due_date: input.due_date,
      delivery_date: input.delivery_date ?? null,
      currency: input.currency,
      exchange_rate: exchangeRate,
      exchange_rate_date: exchangeRateDate,
      subtotal: documentType === 'delivery_note' ? 0 : subtotal,
      subtotal_sek: documentType === 'delivery_note' ? null : subtotalSek,
      vat_amount: vatAmount,
      vat_amount_sek: documentType === 'delivery_note' ? null : vatAmountSek,
      total,
      total_sek: documentType === 'delivery_note' ? null : totalSek,
      rounding_amount: roundingAmount,
      vat_treatment: vatRules.treatment,
      vat_rate: documentType === 'delivery_note' ? 0 : (isMixedRate ? null : (uniqueRates.values().next().value ?? vatRules.rate)),
      moms_ruta: vatRules.momsRuta,
      reverse_charge_text: vatRules.reverseChargeText || null,
      your_reference: input.your_reference,
      our_reference: input.our_reference,
      notes: input.notes,
    })
    .eq('id', id)
    .eq('company_id', companyId)
    .eq('status', 'draft')

  if (updateError) {
    return NextResponse.json({ error: updateError.message }, { status: 500 })
  }

  // Replace line items
  const { error: deleteError } = await supabase
    .from('invoice_items')
    .delete()
    .eq('invoice_id', id)

  if (deleteError) {
    return NextResponse.json({ error: deleteError.message }, { status: 500 })
  }

  const items = input.items.map((item, index) => {
    const itemRate = item.vat_rate !== undefined ? item.vat_rate : vatRules.rate
    const lineTotal = item.quantity * item.unit_price
    return {
      invoice_id: id,
      sort_order: index,
      description: item.description,
      quantity: item.quantity,
      unit: item.unit,
      unit_price: item.unit_price,
      line_total: lineTotal,
      vat_rate: itemRate,
      vat_amount: documentType === 'delivery_note' ? 0 : Math.round(lineTotal * itemRate / 100 * 100) / 100,
    }
  })

  const { error: itemsError } = await supabase
    .from('invoice_items')
    .insert(items)

  if (itemsError) {
    return NextResponse.json({ error: itemsError.message }, { status: 500 })
  }

  const { data: completeInvoice } = await supabase
    .from('invoices')
    .select('*, customer:customers(*), items:invoice_items(*)')
    .eq('id', id)
    .single()

  return NextResponse.json({ data: completeInvoice })
}

/**
 * DELETE /api/invoices/[id]
 *
 * Permanently deletes a draft invoice and its items.
 * Only invoices with status 'draft' can be deleted — committed invoices
 * are immutable per BFL and must be reversed via credit note instead.
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const writeCheck = await requireWritePermission(supabase, user.id)
  if (!writeCheck.ok) return writeCheck.response

  const companyId = await requireCompanyId(supabase, user.id)

  // Fetch invoice to verify ownership and status
  const { data: invoice, error: fetchError } = await supabase
    .from('invoices')
    .select('id, status, user_id')
    .eq('id', id)
    .eq('company_id', companyId)
    .single()

  if (fetchError || !invoice) {
    return NextResponse.json({ error: 'Invoice not found' }, { status: 404 })
  }

  if (invoice.status !== 'draft') {
    return NextResponse.json(
      { error: 'Endast utkast kan tas bort. Bokförda fakturor måste krediteras istället.' },
      { status: 400 }
    )
  }

  // Delete items first (FK constraint), then the invoice
  const { error: itemsError } = await supabase
    .from('invoice_items')
    .delete()
    .eq('invoice_id', id)

  if (itemsError) {
    return NextResponse.json({ error: itemsError.message }, { status: 500 })
  }

  const { error: deleteError } = await supabase
    .from('invoices')
    .delete()
    .eq('id', id)
    .eq('company_id', companyId)

  if (deleteError) {
    return NextResponse.json({ error: deleteError.message }, { status: 500 })
  }

  return NextResponse.json({ data: { deleted: true } })
}
