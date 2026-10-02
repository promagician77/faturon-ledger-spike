import { toCents, convert } from './money.js';

// Stand-in for the Faturon API, used until discovery confirms the real one.
// Shapes are assumptions built around the Albanian fiscal identifiers
// (NSLF, NIVF, EIC, NUIS). It misbehaves on purpose, the way real APIs do:
// transient 503s, items re-sent across page boundaries, identifiers that
// arrive after the document, and documents missing from the change feed.
export function createFaturon(documents) {
  const store = new Map();
  let seq = 0;
  const faults = { failNext: 0, duplicateBoundary: false };
  const calls = { listChanges: 0 };
  const clone = (x) => JSON.parse(JSON.stringify(x));

  function publish(stage) {
    for (const d of documents.filter((x) => x.stage === stage)) {
      seq += 1;
      store.set(d.doc.id, { seq, doc: clone(d.doc), business: d.business, inFeed: d.inFeed !== false });
    }
  }

  async function listChanges({ nuis, cursor = '0', limit = 50 }) {
    calls.listChanges += 1;
    if (faults.failNext > 0) {
      faults.failNext -= 1;
      throw Object.assign(new Error('Faturon API returned 503 Service Unavailable'), { status: 503 });
    }
    const after = Number(cursor || 0);
    const mine = [...store.values()].filter((x) => x.business === nuis && x.inFeed).sort((a, b) => a.seq - b.seq);
    let page = mine.filter((x) => x.seq > after).slice(0, limit);
    if (faults.duplicateBoundary && after > 0) {
      const boundary = mine.find((x) => x.seq === after);
      if (boundary) page = [boundary, ...page].slice(0, limit + 1);
    }
    const last = page.length ? Math.max(...page.map((x) => x.seq)) : after;
    return { items: page.map((x) => clone(x.doc)), nextCursor: String(last), hasMore: mine.some((x) => x.seq > last) };
  }

  // Faturon's own totals of issued sales invoices per day, in ALL.
  async function dailyTotals({ nuis, date }) {
    const docs = [...store.values()].filter((x) => x.business === nuis && x.doc.kind === 'sale' && x.doc.issue_date === date && x.doc.status !== 'cancelled');
    return { date, count: docs.length, grossAll: docs.map((x) => x.doc).map(grossAll).reduce((a, b) => a + b, 0n) };
  }

  return { publish, listChanges, dailyTotals, faults, calls };
}

export function grossAll(doc) {
  const c = toCents(doc.total);
  return doc.currency === 'ALL' ? c : convert(c, doc.rate);
}
