import QRCode from 'qrcode'
import { generateOcrReference } from '@/lib/bankgiro/luhn'
import type { CompanySettings, Invoice } from '@/types'

/**
 * Bankgirot invoice QR ("Scanna i bankapp").
 *
 * Payload per Bankgirot's QR specification (uqr version 1): a JSON object the
 * Swedish bank apps parse to pre-fill a bankgiro payment. Only meaningful for
 * SEK invoices with a bankgiro number; credit notes, proformas and delivery
 * notes carry no payment request.
 */
export async function buildInvoicePaymentQr(
  invoice: Invoice,
  company: CompanySettings
): Promise<string | null> {
  const docType = invoice.document_type || 'invoice'
  if (docType !== 'invoice' || invoice.credited_invoice_id) return null
  if (invoice.currency !== 'SEK' || invoice.total <= 0) return null
  if (!company.bankgiro || !(company.invoice_show_bankgiro ?? true)) return null

  const payload = {
    uqr: 1,
    tp: 1,
    nme: company.trade_name || company.company_name,
    cid: (company.org_number || '').replace(/\D/g, ''),
    iref: generateOcrReference(invoice.invoice_number),
    idt: invoice.invoice_date.replace(/-/g, ''),
    ddt: invoice.due_date.replace(/-/g, ''),
    due: invoice.total,
    pt: 'BG',
    acc: company.bankgiro.replace(/\D/g, ''),
  }

  try {
    return await QRCode.toDataURL(JSON.stringify(payload), {
      errorCorrectionLevel: 'M',
      margin: 0,
      width: 256,
    })
  } catch {
    // A broken QR must never block invoice rendering
    return null
  }
}
