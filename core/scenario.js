// Demo data: an accounting firm with two client businesses, September and
// October 2026. All names, NUIS numbers and fiscal codes are fictional.
const A = 'L91234567A'; const B = 'K81234567B';
const hotel = { nuis: 'L01234567H', name: 'Hotel Dajti Vista shpk' };
const agro = { nuis: 'L02345678K', name: 'Agro Lushnja shpk' };
const euromed = { nuis: 'DE123456789', name: 'Euromed GmbH' };
const elbasan = { nuis: 'L03456789M', name: 'Furnizime Elbasani shpk' };
const media = { nuis: 'L04567891P', name: 'Media Plus shpk' };
const nslf = (n) => n.toString(16).toUpperCase().padStart(32, 'A');
const nivf = (n) => `9a1f${String(n).padStart(4, '0')}-3c2e-4b7a-9d10-5e6f7a8b${String(n).padStart(4, '0')}`;

const sale = (stage, id, number, date, buyer, lines, total, extra = {}) => ({
  stage, business: A,
  doc: { id, kind: 'sale', number, issue_date: date, status: 'issued', nslf: nslf(id.length * 1000 + Number(number.slice(-4))), nivf: nivf(Number(number.slice(-4))), eic: null,
    counterparty: buyer, currency: 'ALL', rate: null, lines, total, ...extra },
});
const line = (description, category, net, vat_rate, vat) => ({ description, category, net, vat_rate, vat });

export const SCENARIO = [
  // ---------------- stage 1: September
  sale(1, 'FAT-A-0101', 'INV-2026-0101', '2026-09-03', hotel, [line('Kitchen equipment', 'goods', '50000.00', 20, '10000.00')], '60000.00'),
  sale(1, 'FAT-A-0102', 'INV-2026-0102', '2026-09-12', agro, [line('Installation service', 'services', '25000.00', 20, '5000.00')], '30000.00'),
  sale(1, 'FAT-A-0103', 'INV-2026-0103', '2026-09-20', euromed, [line('Export of goods', 'goods', '1000.00', 0, '0.00')], '1000.00', { currency: 'EUR', rate: '97.800000' }),
  { stage: 1, business: A, doc: { id: 'FAT-A-0201', kind: 'purchase', number: 'FE-77120', issue_date: '2026-09-15', status: 'issued', nslf: nslf(201), nivf: nivf(201), eic: 'e1c00201-aaaa-4bbb-8ccc-000000000201',
    counterparty: elbasan, currency: 'ALL', rate: null, lines: [line('Stock purchase', 'goods', '30000.00', 20, '6000.00')], total: '36000.00' } },
  { stage: 1, business: A, doc: { id: 'FAT-A-0301', kind: 'payment_in', number: 'PAY-2026-0301', issue_date: '2026-09-25', status: 'issued', nslf: nslf(301), nivf: null, eic: null,
    invoice_id: 'FAT-A-0101', amount: '60000.00', currency: 'ALL', method: 'bank' } },
  { stage: 1, business: B, doc: { id: 'FAT-B-0101', kind: 'sale', number: 'KS-2026-0011', issue_date: '2026-09-10', status: 'issued', nslf: nslf(9101), nivf: nivf(9101), eic: null,
    counterparty: media, currency: 'ALL', rate: null, lines: [line('Brand design', 'services', '40000.00', 20, '8000.00')], total: '48000.00' } },

  // ---------------- stage 2: October
  sale(2, 'FAT-A-0104', 'INV-2026-0104', '2026-10-02', hotel, [line('Maintenance visit', 'services', '12000.00', 20, '2400.00')], '14400.00'),
  sale(2, 'FAT-A-0105', 'INV-2026-0105', '2026-10-04', agro, [line('Spare parts', 'goods', '8000.00', 20, '1600.00')], '9600.00', { nivf: null }),
  { stage: 2, business: A, doc: { id: 'FAT-A-0102C', kind: 'sale_correction', number: 'CORR-2026-0001', issue_date: '2026-10-07', status: 'issued', nslf: nslf(1102), nivf: nivf(1102), eic: null,
    counterparty: agro, currency: 'ALL', rate: null, corrects: { nivf: nivf(102), number: 'INV-2026-0102' },
    lines: [line('Price reduction on installation', 'services', '-5000.00', 20, '-1000.00')], total: '-6000.00' } },
  { stage: 2, business: A, doc: { id: 'FAT-A-0302', kind: 'payment_in', number: 'PAY-2026-0302', issue_date: '2026-10-06', status: 'issued', nslf: nslf(302), nivf: null, eic: null,
    invoice_id: 'FAT-A-0103', amount: '400.00', currency: 'EUR', method: 'bank' } },
  { stage: 2, business: A, doc: { id: 'FAT-A-0303', kind: 'payment_in', number: 'PAY-2026-0303', issue_date: '2026-10-08', status: 'issued', nslf: nslf(303), nivf: null, eic: null,
    invoice_id: 'FAT-A-0102', amount: '10000.00', currency: 'ALL', method: 'cash' } },
  { ...sale(2, 'FAT-A-0107', 'INV-2026-0107', '2026-10-05', { nuis: 'L05678912R', name: 'Kafe Tirana shpk' }, [line('Coffee machine', 'goods', '6000.00', 20, '1200.00')], '7200.00'), inFeed: false },

  // ---------------- stage 3: later events
  sale(3, 'FAT-A-0104', 'INV-2026-0104', '2026-10-02', hotel, [line('Maintenance visit', 'services', '12000.00', 20, '2400.00')], '14400.00', { status: 'cancelled', status_date: '2026-10-09' }),
  sale(3, 'FAT-A-0105', 'INV-2026-0105', '2026-10-04', agro, [line('Spare parts', 'goods', '8000.00', 20, '1600.00')], '9600.00'),
  { stage: 3, business: A, doc: { id: 'FAT-A-0202', kind: 'purchase', number: 'FE-77391', issue_date: '2026-09-29', status: 'issued', nslf: nslf(202), nivf: nivf(202), eic: 'e1c00202-aaaa-4bbb-8ccc-000000000202',
    counterparty: elbasan, currency: 'ALL', rate: null, lines: [line('Delivery service', 'services', '5000.00', 20, '1000.00')], total: '6000.00' } },
  sale(3, 'FAT-A-0108', 'INV-2026-0108', '2026-10-09', hotel, [line('Equipment rental, October', 'rental', '20000.00', 20, '4000.00')], '24000.00'),
];

export const NUIS = { A, B };
