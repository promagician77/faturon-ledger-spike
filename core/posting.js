// Posting rules engine. Pure functions: a Faturon document + a rule version
// in, a balanced list of journal lines out. Rules are data (stored per
// business, versioned), so accountants change mappings without a release.
import { toCents, convert, sum } from './money.js';

// Illustrative defaults in the PCG-style numbering used in Albania. The real
// Albanian template is defined with your accountants in discovery.
export const DEFAULT_RULES = Object.freeze({
  sale: { receivable: '411', revenue: { goods: '701', services: '706' }, vat: { 20: '4457', 6: '4457' } },
  purchase: { payable: '401', expense: { goods: '601', services: '611' }, vat: { 20: '4456', 6: '4456' } },
  payment_in: { bank: '512', cash: '531', receivable: '411' },
  fx: { gain: '766', loss: '666' },
  rounding: '658',
});

export class PostingError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Signed lines (positive = the side given, negative = the opposite side) are
// normalized at the end, so a corrective invoice with negative amounts posts
// as a mirror image without a separate rule.
function line(side, account, cents, extra = {}) { return { side, account, cents, ...extra }; }

function fx(doc) {
  if (doc.currency === 'ALL') return null;
  if (!doc.rate) throw new PostingError('missing-rate', `document ${doc.number} is in ${doc.currency} but has no exchange rate`);
  return doc.rate;
}

function money(doc, amount, rate) {
  const c = toCents(amount);
  return rate ? { cents: convert(c, rate), fxCents: c, currency: doc.currency, rate } : { cents: c, currency: 'ALL' };
}

function documentLines(doc, rule, kind) {
  const rate = fx(doc);
  const out = [];
  let net = 0n; let vat = 0n;
  for (const l of doc.lines) {
    const account = kind === 'purchase' ? rule.purchase.expense[l.category] : rule.sale.revenue[l.category];
    if (!account) throw new PostingError('no-rule', `no ${kind} account for category "${l.category}"`);
    const m = money(doc, l.net, rate);
    out.push(line(kind === 'purchase' ? 'debit' : 'credit', account, m.cents, { fx: m, memo: l.description }));
    net += toCents(l.net);
    const vr = String(l.vat_rate);
    const vatCents = toCents(l.vat);
    if (vatCents !== 0n) {
      const vatAccount = (kind === 'purchase' ? rule.purchase.vat : rule.sale.vat)[vr];
      if (!vatAccount) throw new PostingError('no-rule', `no VAT account for rate ${vr}%`);
      const v = money(doc, l.vat, rate);
      out.push(line(kind === 'purchase' ? 'debit' : 'credit', vatAccount, v.cents, { fx: v, memo: `VAT ${vr}%` }));
    }
    vat += vatCents;
  }
  const gross = toCents(doc.total);
  if (net + vat !== gross) throw new PostingError('totals-mismatch', `document ${doc.number}: lines add up to ${net + vat} cents, total says ${gross}`);
  const g = money(doc, doc.total, rate);
  const control = kind === 'purchase' ? rule.purchase.payable : rule.sale.receivable;
  out.unshift(line(kind === 'purchase' ? 'credit' : 'debit', control, g.cents, { fx: g, partner: true, memo: doc.number }));
  return out;
}

// Turn signed lines into debit/credit lines and absorb FX rounding.
function finalize(lines, rule) {
  const norm = lines.filter((l) => l.cents !== 0n).map((l) => (l.cents > 0n ? l
    : { ...l, cents: -l.cents, side: l.side === 'debit' ? 'credit' : 'debit', fx: l.fx && l.fx.fxCents ? { ...l.fx, cents: -l.fx.cents, fxCents: -l.fx.fxCents } : l.fx }));
  const d = sum(norm.filter((l) => l.side === 'debit').map((l) => l.cents));
  const c = sum(norm.filter((l) => l.side === 'credit').map((l) => l.cents));
  const diff = d - c;
  if (diff !== 0n) {
    // Converting each line separately can leave a cent or two. That residue
    // goes to an explicit rounding account; anything bigger is a real error.
    if ((diff < 0n ? -diff : diff) > BigInt(norm.length)) throw new PostingError('unbalanced', `rules produced an unbalanced entry (${diff} cents)`);
    norm.push(line(diff > 0n ? 'credit' : 'debit', rule.rounding, diff < 0n ? -diff : diff, { memo: 'FX rounding' }));
  }
  return norm;
}

export function buildDocumentEntry(doc, rule) {
  const kind = doc.kind === 'purchase' ? 'purchase' : 'sale';
  const lines = documentLines(doc, rule, kind);
  return finalize(lines, rule);
}

// payment: bank/cash at the payment-date rate; receivable cleared at the
// invoice's historical rate; the difference is a realized FX gain or loss.
export function buildPaymentEntry(payment, invoice, rule) {
  const bankAccount = payment.method === 'cash' ? rule.payment_in.cash : rule.payment_in.bank;
  if (payment.currency !== invoice.currency) throw new PostingError('currency-mismatch', `payment ${payment.number} is in ${payment.currency}, invoice in ${invoice.currency}`);
  const lines = [];
  if (payment.currency === 'ALL') {
    const c = toCents(payment.amount);
    lines.push(line('debit', bankAccount, c, { fx: { cents: c, currency: 'ALL' }, memo: payment.number }));
    lines.push(line('credit', rule.payment_in.receivable, c, { fx: { cents: c, currency: 'ALL' }, partner: true, memo: invoice.number }));
  } else {
    const fxc = toCents(payment.amount);
    const bank = convert(fxc, payment.rate);
    const ar = convert(fxc, invoice.rate);
    lines.push(line('debit', bankAccount, bank, { fx: { cents: bank, fxCents: fxc, currency: payment.currency, rate: payment.rate }, memo: payment.number }));
    lines.push(line('credit', rule.payment_in.receivable, ar, { fx: { cents: ar, fxCents: fxc, currency: payment.currency, rate: invoice.rate }, partner: true, memo: invoice.number }));
    const diff = bank - ar;
    if (diff > 0n) lines.push(line('credit', rule.fx.gain, diff, { memo: `FX gain ${payment.rate} vs ${invoice.rate}` }));
    if (diff < 0n) lines.push(line('debit', rule.fx.loss, -diff, { memo: `FX loss ${payment.rate} vs ${invoice.rate}` }));
  }
  return finalize(lines, rule);
}

export function reversalOf(lines) {
  return lines.map((l) => ({ ...l, side: l.side === 'debit' ? 'credit' : 'debit' }));
}
