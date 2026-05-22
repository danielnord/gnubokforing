import { describe, it, expect } from 'vitest'
import {
  entrySignature,
  templateSignature,
  ROUNDING_ACCOUNT,
} from '@/lib/bookkeeping/template-signature'

describe('entrySignature', () => {
  it('returns empty string for null/undefined/empty', () => {
    expect(entrySignature(null)).toBe('')
    expect(entrySignature(undefined)).toBe('')
    expect(entrySignature([])).toBe('')
  })

  it('builds a sorted account:side signature', () => {
    const sig = entrySignature([
      { account_number: '6590', debit_amount: 80, credit_amount: 0 },
      { account_number: '2641', debit_amount: 20, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 100 },
    ])
    expect(sig).toBe('1930:C,2641:D,6590:D')
  })

  it('excludes lines on the rounding account (3740)', () => {
    const withRounding = entrySignature([
      { account_number: '1930', debit_amount: 0, credit_amount: 100 },
      { account_number: '6590', debit_amount: 80, credit_amount: 0 },
      { account_number: '2641', debit_amount: 20, credit_amount: 0 },
      { account_number: ROUNDING_ACCOUNT, debit_amount: 0.5, credit_amount: 0 },
    ])
    const withoutRounding = entrySignature([
      { account_number: '1930', debit_amount: 0, credit_amount: 100 },
      { account_number: '6590', debit_amount: 80, credit_amount: 0 },
      { account_number: '2641', debit_amount: 20, credit_amount: 0 },
    ])
    expect(withRounding).toBe(withoutRounding)
  })

  it('skips zero-amount lines', () => {
    expect(
      entrySignature([
        { account_number: '1930', debit_amount: 0, credit_amount: 100 },
        { account_number: '9999', debit_amount: 0, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 100 },
      ])
    ).toBe('1930:C,3001:C')
  })

  it('deduplicates lines with the same account+side', () => {
    expect(
      entrySignature([
        { account_number: '1930', debit_amount: 50, credit_amount: 0 },
        { account_number: '1930', debit_amount: 30, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 80 },
      ])
    ).toBe('1930:D,3001:C')
  })

  it('coerces string amounts (Supabase numeric returns strings)', () => {
    expect(
      entrySignature([
        { account_number: '1930', debit_amount: '0', credit_amount: '100' },
        { account_number: '6590', debit_amount: '100', credit_amount: '0' },
      ])
    ).toBe('1930:C,6590:D')
  })

  it('classifies side by the larger amount when both are non-zero', () => {
    // Defensive: malformed lines with both debit and credit set should pick
    // the dominant side rather than being dropped entirely.
    expect(
      entrySignature([
        { account_number: '1930', debit_amount: 5, credit_amount: 100 },
      ])
    ).toBe('1930:C')
  })

  it('is insensitive to line order', () => {
    const a = entrySignature([
      { account_number: '1930', debit_amount: 0, credit_amount: 125 },
      { account_number: '2641', debit_amount: 25, credit_amount: 0 },
      { account_number: '6590', debit_amount: 100, credit_amount: 0 },
    ])
    const b = entrySignature([
      { account_number: '6590', debit_amount: 100, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 125 },
      { account_number: '2641', debit_amount: 25, credit_amount: 0 },
    ])
    expect(a).toBe(b)
  })
})

describe('templateSignature', () => {
  it('returns empty string for null/undefined/empty', () => {
    expect(templateSignature(null)).toBe('')
    expect(templateSignature(undefined)).toBe('')
    expect(templateSignature([])).toBe('')
  })

  it('builds the same signature shape as entrySignature for matching templates', () => {
    const tpl = templateSignature([
      { account: '1930', side: 'credit' },
      { account: '2641', side: 'debit' },
      { account: '6590', side: 'debit' },
    ])
    const entry = entrySignature([
      { account_number: '1930', debit_amount: 0, credit_amount: 125 },
      { account_number: '2641', debit_amount: 25, credit_amount: 0 },
      { account_number: '6590', debit_amount: 100, credit_amount: 0 },
    ])
    expect(tpl).toBe(entry)
  })

  it('excludes the rounding account', () => {
    expect(
      templateSignature([
        { account: '1930', side: 'credit' },
        { account: '6590', side: 'debit' },
        { account: ROUNDING_ACCOUNT, side: 'debit' },
      ])
    ).toBe('1930:C,6590:D')
  })

  it('deduplicates and sorts', () => {
    expect(
      templateSignature([
        { account: '6590', side: 'debit' },
        { account: '1930', side: 'credit' },
        { account: '6590', side: 'debit' },
      ])
    ).toBe('1930:C,6590:D')
  })

  it('produces different signatures for the same accounts on different sides', () => {
    const purchase = templateSignature([
      { account: '1930', side: 'credit' },
      { account: '6590', side: 'debit' },
    ])
    const refund = templateSignature([
      { account: '1930', side: 'debit' },
      { account: '6590', side: 'credit' },
    ])
    expect(purchase).not.toBe(refund)
  })

  it('matches the canonical "Inköp tjänster 25% moms" template against a posted entry', () => {
    // The shape that surfaces in the user's history: bank pays a service
    // provider with 25% VAT. Both the template and the resulting entry must
    // sign to the same string so the wizard can count the match.
    const tpl = templateSignature([
      { account: '1930', side: 'credit' },
      { account: '2641', side: 'debit' },
      { account: '6590', side: 'debit' },
    ])
    const entry = entrySignature([
      { account_number: '1930', debit_amount: 0, credit_amount: 1308.75 },
      { account_number: '2641', debit_amount: 261.75, credit_amount: 0 },
      { account_number: '6590', debit_amount: 1047, credit_amount: 0 },
    ])
    expect(tpl).toBe(entry)
  })
})
