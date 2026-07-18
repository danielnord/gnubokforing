/**
 * Öresavrundning (öre rounding) for customer invoices.
 *
 * When enabled in company settings, SEK invoice totals are rounded to whole
 * kronor. Only the payable total is adjusted — subtotal and VAT per rate stay
 * öre-precise (ML 17 kap 24§). The signed difference is stored on the invoice
 * (rounding_amount) and booked to 3740 (Öres- och kronutjämning).
 */

/** BAS account for öre rounding differences */
export const ORE_ROUNDING_ACCOUNT = '3740'

export interface OreRoundingResult {
  /** Payable total, rounded to whole kronor when rounding applies */
  total: number
  /** Signed rounding included in total (positive = rounded up), 0 when not applied */
  roundingAmount: number
}

/**
 * Round an invoice total to whole kronor when öresavrundning applies.
 * Applies only to SEK amounts with the company setting enabled.
 */
export function applyOreRounding(
  rawTotal: number,
  currency: string,
  oreRoundingEnabled: boolean
): OreRoundingResult {
  if (!oreRoundingEnabled || currency !== 'SEK') {
    return { total: rawTotal, roundingAmount: 0 }
  }
  const rounded = Math.round(rawTotal)
  return {
    total: rounded,
    roundingAmount: Math.round((rounded - rawTotal) * 100) / 100,
  }
}
