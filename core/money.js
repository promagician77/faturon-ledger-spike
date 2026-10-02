// Exact money: amounts are BigInt cents in code and NUMERIC(18,2) in the
// database. No floating point anywhere in the posting path.
export function toCents(value) {
  const s = String(value).trim();
  const m = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) throw new Error(`not a money amount: ${value}`);
  const cents = BigInt(m[2]) * 100n + BigInt((m[3] || '').padEnd(2, '0') || '0');
  return m[1] ? -cents : cents;
}

export function fromCents(c) {
  const neg = c < 0n; const a = neg ? -c : c;
  return `${neg ? '-' : ''}${a / 100n}.${String(a % 100n).padStart(2, '0')}`;
}

// cents x rate (up to 6 decimals), rounded half away from zero.
export function convert(cents, rate) {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(rate));
  if (!m) throw new Error(`not an exchange rate: ${rate}`);
  const scaled = BigInt(m[1]) * 1000000n + BigInt((m[2] || '').padEnd(6, '0') || '0');
  const p = cents * scaled;
  const neg = p < 0n; const a = neg ? -p : p;
  const r = (a + 500000n) / 1000000n;
  return neg ? -r : r;
}

export const sum = (xs) => xs.reduce((a, b) => a + b, 0n);

export function formatAll(value) {
  const c = typeof value === 'bigint' ? value : toCents(value);
  const neg = c < 0n; const a = neg ? -c : c;
  const whole = String(a / 100n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${whole}.${String(a % 100n).padStart(2, '0')}`;
}
