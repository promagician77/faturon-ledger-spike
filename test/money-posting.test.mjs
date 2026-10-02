import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toCents, fromCents, convert } from '../core/money.js';
import { buildDocumentEntry, DEFAULT_RULES } from '../core/posting.js';

test('money is exact: parse, format, convert with half-away-from-zero rounding', () => {
  assert.equal(toCents('1234.5'), 123450n);
  assert.equal(fromCents(toCents('-0.07')), '-0.07');
  assert.equal(convert(toCents('400.00'), '97.800000'), toCents('39120.00'));
  assert.equal(convert(toCents('0.10'), '1.555555'), 16n);
  assert.equal(convert(toCents('-0.10'), '1.555555'), -16n);
  assert.throws(() => toCents('12.345'), /not a money amount/);
  assert.throws(() => toCents('1e3'), /not a money amount/);
});

test('per-line FX conversion residue goes to the rounding account, explicitly', () => {
  const doc = { number: 'X', kind: 'sale', currency: 'EUR', rate: '1.555555', total: '0.30',
    lines: [0, 1, 2].map(() => ({ description: 'item', category: 'goods', net: '0.10', vat_rate: 0, vat: '0.00' })) };
  const lines = buildDocumentEntry(doc, DEFAULT_RULES);
  const rounding = lines.find((l) => l.account === '658');
  assert.ok(rounding, 'rounding line present');
  assert.equal(rounding.cents, 1n);
  const d = lines.filter((l) => l.side === 'debit').reduce((s, l) => s + l.cents, 0n);
  const c = lines.filter((l) => l.side === 'credit').reduce((s, l) => s + l.cents, 0n);
  assert.equal(d, c);
});

test('a document whose lines do not add up to its total is refused', () => {
  const doc = { number: 'X', kind: 'sale', currency: 'ALL', rate: null, total: '120.00', lines: [{ description: 'a', category: 'goods', net: '100.00', vat_rate: 20, vat: '19.99' }] };
  assert.throws(() => buildDocumentEntry(doc, DEFAULT_RULES), /lines add up to/);
});
