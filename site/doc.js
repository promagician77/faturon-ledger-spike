(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const el = (tag, attrs = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) { if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v; else n.setAttribute(k, v); }
    for (const k of kids) n.append(k);
    return n;
  };
  const usd = (n) => '$' + Math.round(n).toLocaleString('en-US');
  const range = (a, b, f = (x) => x.toLocaleString('en-US')) => `${f(a)} to ${f(b)}`;

  // ------------------------------------------------------------ tabs (#key -> panel #p-key)
  const tabs = $$('.tabs [role="tab"]');
  const key = (t) => t.getAttribute('aria-controls').slice(2);
  let demoStarted = false;
  function show(id, focus) {
    for (const t of tabs) {
      const on = key(t) === id;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      $('#p-' + key(t)).hidden = !on;
      if (on && focus) t.focus();
    }
    if (location.hash.slice(1) !== id) history.pushState(null, '', '#' + id);
    if (id === 'ledger' && !demoStarted) {
      demoStarted = true;
      import('./demo.js').catch((e) => { $('#demo-loading').textContent = 'The live ledger could not start in this browser: ' + e.message; });
    }
  }
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => { show(key(t)); window.scrollTo(0, 0); });
    t.addEventListener('keydown', (e) => {
      const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (d) show(key(tabs[(i + d + tabs.length) % tabs.length]), true);
    });
  });
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  const fromHash = () => {
    const id = location.hash.slice(1);
    show(tabs.some((t) => key(t) === id) ? id : 'overview');
    window.scrollTo(0, 0);
  };
  window.addEventListener('hashchange', fromHash);
  fromHash();

  // ------------------------------------------------------------ estimate (same data as the .xlsx)
  fetch('estimate.json').then((r) => r.json()).then((e) => {
    const R = e.rate;
    $('#ans-discovery').textContent = `2 weeks, ${e.discovery.hours} hours, ${usd(e.discovery.price)} fixed.`;
    $('#ans-core').textContent = `${range(e.core.low, e.core.high)} hours: ${usd(e.core.priceLow)} to ${usd(e.core.priceHigh)}, about ${Math.floor(e.core.monthsLow)} to ${Math.ceil(e.core.monthsHigh)} months after discovery, in four milestones. Optional modules quoted separately.`;
    $('#ans-costs').textContent = `90-day warranty; plans from ${usd(e.maintenance[1].hours * R)} a month or hourly; infrastructure about €${e.recurringLow} to €${e.recurringHigh} a month; no licence fees.`;

    $('#discovery-rows').replaceChildren(
      ...e.discovery.days.map((d) => el('tr', {}, el('td', { text: d.when }), el('td', {}, el('b', { text: d.activity })), el('td', { class: 'small', text: d.out }), el('td', { class: 'num', text: String(d.hours) }), el('td', { class: 'small muted', text: d.you }))),
      el('tr', { class: 'total' }, el('td', { text: 'Total' }), el('td'), el('td', { text: 'Fixed price ' + usd(e.discovery.price) }), el('td', { class: 'num', text: String(e.discovery.hours) }), el('td')));

    $('#core-rows').replaceChildren(
      ...e.core.modules.map((m) => el('tr', {}, el('td', {}, el('b', { text: m.name })), el('td', { class: 'small', text: m.scope }),
        el('td', { class: 'num', text: `${m.low} to ${m.high}` }), el('td', { class: 'num', text: `${usd(m.low * R)} to ${usd(m.high * R)}` }), el('td', { class: 'num', text: String(m.milestone) }))),
      el('tr', { class: 'total' }, el('td', { text: 'Core application' }), el('td', { text: `about ${Math.floor(e.core.monthsLow)} to ${Math.ceil(e.core.monthsHigh)} months with ${e.engineers} engineers` }),
        el('td', { class: 'num', text: range(e.core.low, e.core.high) }), el('td', { class: 'num', text: `${usd(e.core.priceLow)} to ${usd(e.core.priceHigh)}` }), el('td')));

    $('#milestone-rows').replaceChildren(...e.milestones.map((m) => el('tr', {}, el('td', { text: String(m.n) }), el('td', {}, el('b', { text: m.name })), el('td', { class: 'small', text: m.can }),
      el('td', { class: 'num', text: `${usd(m.low * R)} to ${usd(m.high * R)}` }), el('td', { class: 'num', text: `${m.weeksLow} to ${m.weeksHigh}` }))));

    $('#optional-rows').replaceChildren(...e.optional.map((o) => el('tr', {}, el('td', {}, el('b', { text: o.name })), el('td', { class: 'small', text: o.scope }),
      el('td', { class: 'num', text: `${o.low} to ${o.high}` }), el('td', { class: 'num', text: `${usd(o.low * R)} to ${usd(o.high * R)}` }))));

    $('#assumption-rows').replaceChildren(...e.assumptions.map((a) => el('tr', {}, el('td', { class: 'small', text: a.assumption }), el('td', { class: 'small' }, a.otherwise + ': ', el('b', { text: a.impact })))));
    $('#exclusion-list').replaceChildren(...e.exclusions.map((x) => el('li', { class: 'small', text: x })));

    $('#maintenance-rows').replaceChildren(...e.maintenance.map((m) => el('tr', {}, el('td', {}, el('b', { text: m.plan })), el('td', { class: 'small', text: m.covers }), el('td', { class: 'small', text: m.response }),
      el('td', { class: 'num', text: m.hours ? `${usd(m.hours * R)} (${m.hours} h)` : `${usd(R)} per hour` }))));
    $('#recurring-rows').replaceChildren(
      ...e.recurring.map((c) => el('tr', {}, el('td', {}, el('b', { text: c.item })), el('td', { class: 'small', text: c.note }), el('td', { class: 'num', text: `€${c.low} to €${c.high}` }))),
      el('tr', { class: 'total' }, el('td', { text: 'Total' }), el('td'), el('td', { class: 'num', text: `€${e.recurringLow} to €${e.recurringHigh}` })));
  });
})();
