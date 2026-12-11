import type { Batch, Rng, Row } from "./generate.js";

/**
 * A fault turns today's clean batch into a broken one. `previous` is yesterday's clean batch.
 * Every fault here is "silent": the file still loads, and most keep a plausible row count.
 */
export interface Fault {
  id: string;
  /** what happened upstream, in one line */
  story: string;
  apply(today: Batch, ctx: { previous: Batch; r: Rng }): Batch;
}

const map = (b: Batch, f: (row: Row, i: number) => Row): Batch => ({ ...b, rows: b.rows.map((row, i) => f({ ...row }, i)) });
const shiftHours = (ts: string, h: number) => {
  const d = new Date(ts.replace(" ", "T") + "Z");
  d.setUTCHours(d.getUTCHours() + h);
  return d.toISOString().slice(0, 19).replace("T", " ");
};

export const DEV_FAULTS: Fault[] = [
  {
    id: "unit_change",
    story: "Upstream switched amount_cents to euros (12.5 instead of 1250)",
    apply: (b) => map(b, (r) => ({ ...r, amount_cents: Math.round(Number(r.amount_cents)) / 100 })),
  },
  {
    id: "timezone_shift",
    story: "Exporter started writing created_at in local time (UTC+2) instead of UTC",
    apply: (b) => map(b, (r) => ({ ...r, created_at: shiftHours(String(r.created_at), 2) })),
  },
  {
    id: "duplicate_delivery",
    story: "A retry re-sent 6% of the rows",
    apply: (b, { r }) => ({ ...b, rows: [...b.rows, ...b.rows.filter(() => r.next() < 0.06)] }),
  },
  {
    id: "broken_join",
    story: "A join to the customers table started dropping 20% of customer ids",
    apply: (b, { r }) => map(b, (row) => (r.next() < 0.2 ? { ...row, customer_id: null } : row)),
  },
  {
    id: "new_status",
    story: "Payments team added a 'chargeback' status nobody told analytics about",
    apply: (b, { r }) => map(b, (row) => (r.next() < 0.03 ? { ...row, status: "chargeback" } : row)),
  },
  {
    id: "enum_case",
    story: "A new service writes status in upper case",
    apply: (b) => map(b, (row) => ({ ...row, status: String(row.status).toUpperCase() })),
  },
  {
    id: "stray_strings",
    story: "1% of amounts arrive formatted, like \"45.00 EUR\"",
    apply: (b, { r }) => map(b, (row) => (r.next() < 0.01 ? { ...row, amount_cents: `${(Number(row.amount_cents) / 100).toFixed(2)} EUR` } : row)),
  },
  {
    id: "column_renamed",
    story: "customer_id was renamed to customerId in the source API",
    apply: (b) => ({
      columns: b.columns!.map((c) => (c === "customer_id" ? "customerId" : c)),
      rows: b.rows.map(({ customer_id, ...rest }) => ({ ...rest, customerId: customer_id })),
    }),
  },
  {
    id: "truncated_load",
    story: "The export job timed out at 10:00, so only the morning is in the file",
    apply: (b) => ({ ...b, rows: b.rows.filter((r) => Number(String(r.created_at).slice(11, 13)) < 10) }),
  },
  {
    id: "replayed_file",
    story: "Yesterday's file was delivered again under today's name",
    apply: (_b, { previous }) => previous,
  },
  {
    id: "zero_amounts",
    story: "Missing amounts are written as 0 by a new default",
    apply: (b, { r }) => map(b, (row) => (r.next() < 0.15 ? { ...row, amount_cents: 0 } : row)),
  },
  {
    id: "signed_refunds",
    story: "Refunds are now stored as negative amounts",
    apply: (b) => map(b, (row) => (row.status === "refunded" ? { ...row, amount_cents: -Number(row.amount_cents) } : row)),
  },
  {
    id: "currency_default",
    story: "Currency lookup broke and everything defaulted to EUR",
    apply: (b) => map(b, (row) => ({ ...row, currency: "EUR" })),
  },
  {
    id: "column_dropped",
    story: "discount_pct disappeared from the export",
    apply: (b) => ({ columns: b.columns!.filter((c) => c !== "discount_pct"), rows: b.rows.map(({ discount_pct, ...rest }) => rest) }),
  },
  {
    id: "date_format",
    story: "created_at switched to a US date format (12/10/2026 14:03)",
    apply: (b) =>
      map(b, (row) => {
        const s = String(row.created_at);
        return { ...row, created_at: `${s.slice(5, 7)}/${s.slice(8, 10)}/${s.slice(0, 4)} ${s.slice(11, 16)}` };
      }),
  },
];
