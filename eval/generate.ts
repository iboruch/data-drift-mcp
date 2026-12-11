/**
 * Deterministic generator for daily batches of an e-commerce `orders` table.
 * Realistic enough that clean days differ from each other (volume, weekends, mix noise),
 * so a detector that alarms on any change will show false alarms.
 */
export type Value = string | number | null;
export type Row = Record<string, Value>;

export interface Batch {
  rows: Row[];
  /** column order for the CSV header; defaults to the keys of the first row */
  columns?: string[];
}

export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = () => {
    const u = Math.max(next(), 1e-12);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * next());
  };
  const pick = <T>(items: [T, number][]): T => {
    const total = items.reduce((s, [, w]) => s + w, 0);
    let x = next() * total;
    for (const [v, w] of items) if ((x -= w) < 0) return v;
    return items[items.length - 1][0];
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  return { next, normal, pick, int };
}
export type Rng = ReturnType<typeof rng>;

export const STATUSES: [string, number][] = [["placed", 30], ["paid", 45], ["shipped", 17], ["refunded", 5], ["cancelled", 3]];
export const CURRENCIES: [string, number][] = [["EUR", 60], ["USD", 25], ["PLN", 15]];
export const COUNTRIES: [string, number][] = [["DE", 22], ["PL", 18], ["FR", 14], ["US", 13], ["GB", 9], ["NL", 7], ["ES", 6], ["IT", 6], ["SE", 5]];
export const CHANNELS: [string, number][] = [["web", 55], ["ios", 28], ["android", 17]];
/** share of orders per hour of day (UTC): quiet at night, peak in the evening */
export const HOURS: [number, number][] = Array.from({ length: 24 }, (_, h) => [h, 0.4 + 3 * Math.exp(-((h - 19) ** 2) / 18) + 1.5 * Math.exp(-((h - 12) ** 2) / 8)]);

export const COLUMNS = ["order_id", "customer_id", "email", "status", "amount_cents", "currency", "country", "channel", "discount_pct", "created_at"];

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** One day's batch. `day` counts from 2026-11-01 (day 0). */
export function generateDay(day: number, seed: number): Batch {
  const r = rng(seed * 7919 + day * 104729);
  const date = new Date(Date.UTC(2026, 10, 1 + day));
  const weekend = date.getUTCDay() === 0 || date.getUTCDay() === 6;
  const n = Math.round(2000 * (weekend ? 0.75 : 1) * (1 + 0.1 * r.normal()));
  const rows: Row[] = [];
  for (let i = 0; i < n; i++) {
    const h = r.pick(HOURS);
    const ts = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(h)}:${pad(r.int(0, 59))}:${pad(r.int(0, 59))}`;
    const customer = r.int(10_000, 99_999);
    const amount = Math.max(99, Math.round(Math.exp(Math.log(4500) + 0.8 * r.normal()) / 10) * 10);
    rows.push({
      order_id: (day + 1) * 100_000 + i,
      customer_id: customer,
      email: r.next() < 0.02 ? null : `user${customer}@example.${r.pick([["com", 3], ["pl", 1], ["de", 1]])}`,
      status: r.pick(STATUSES),
      amount_cents: amount,
      currency: r.pick(CURRENCIES),
      country: r.pick(COUNTRIES),
      channel: r.pick(CHANNELS),
      discount_pct: r.next() < 0.7 ? null : r.int(1, 10) * 5,
      created_at: ts,
    });
  }
  rows.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  return { rows, columns: [...COLUMNS] };
}

const csvCell = (v: Value) => {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(b: Batch): string {
  const cols = b.columns ?? Object.keys(b.rows[0] ?? {});
  return [cols.join(","), ...b.rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))].join("\n") + "\n";
}
