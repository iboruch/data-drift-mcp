import type { Batch, Row } from "./generate.js";
import type { Fault } from "./faults.js";

const map = (b: Batch, f: (row: Row, i: number) => Row): Batch => ({ ...b, rows: b.rows.map((row, i) => f({ ...row }, i)) });
const byTime = (rows: Row[]) => [...rows].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));

export const HOLDOUT_FAULTS: Fault[] = [
  {
    id: "fractional_cents",
    story: "A tax-inclusive recalculation (x1.23) leaves fractional cents in amount_cents",
    apply: (b) => map(b, (r) => ({ ...r, amount_cents: Number((Number(r.amount_cents) * 1.23).toFixed(4)) })),
  },
  {
    id: "id_prefix_scheme",
    story: "order_id moved from numeric to a prefixed string scheme (ORD-000123)",
    apply: (b) => map(b, (r) => ({ ...r, order_id: `ORD-${String(r.order_id).padStart(8, "0")}` })),
  },
  {
    id: "email_hashed",
    story: "A privacy job replaced emails with truncated hashes at a redacted domain",
    apply: (b) =>
      map(b, (r) => {
        if (r.email === null) return r;
        let h = 2166136261;
        for (const ch of String(r.email)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
        return { ...r, email: `${h.toString(16).padStart(8, "0")}@redacted.invalid` };
      }),
  },
  {
    id: "ios_iso3_country",
    story: "The iOS app release sends 3-letter country codes (DEU, POL) while other channels send 2-letter",
    apply: (b) => {
      const m: Record<string, string> = { DE: "DEU", PL: "POL", FR: "FRA", US: "USA", GB: "GBR", NL: "NLD", ES: "ESP", IT: "ITA", SE: "SWE" };
      return map(b, (r) => (r.channel === "ios" ? { ...r, country: m[String(r.country)] ?? r.country } : r));
    },
  },
  {
    id: "late_backfill_mix",
    story: "A backfill mixed late events into today's file: 12% of rows have created_at from 3 days earlier",
    apply: (b, { r }) =>
      map(b, (row) => {
        if (r.next() >= 0.12) return row;
        const d = new Date(String(row.created_at).replace(" ", "T") + "Z");
        d.setUTCDate(d.getUTCDate() - 3);
        return { ...row, created_at: d.toISOString().slice(0, 19).replace("T", " ") };
      }),
  },
  {
    id: "reordered_by_amount",
    story: "The export query lost its ORDER BY and rows now come sorted by amount",
    apply: (b) => ({ ...b, rows: [...b.rows].sort((x, y) => Number(x.amount_cents) - Number(y.amount_cents)) }),
  },
  {
    id: "discount_fraction_android",
    story: "The Android client sends discount_pct as a fraction (0.15) instead of a percent (15)",
    apply: (b) => map(b, (r) => (r.channel === "android" && r.discount_pct !== null ? { ...r, discount_pct: Number(r.discount_pct) / 100 } : r)),
  },
  {
    id: "null_sentinel_strings",
    story: "Missing emails and discounts are now written as the literal strings 'N/A' and 'null'",
    apply: (b) => map(b, (r) => ({ ...r, email: r.email === null ? "N/A" : r.email, discount_pct: r.discount_pct === null ? "null" : r.discount_pct })),
  },
  {
    id: "guest_customer_sentinel",
    story: "Guest checkout on web now writes customer_id -1 instead of a real id (about 7% of web rows)",
    apply: (b, { r }) => map(b, (row) => (row.channel === "web" && r.next() < 0.12 ? { ...row, customer_id: -1 } : row)),
  },
  {
    id: "amount_clipped",
    story: "A downstream vendor limit clips amount_cents at 10000",
    apply: (b) => map(b, (r) => ({ ...r, amount_cents: Math.min(Number(r.amount_cents), 10000) })),
  },
  {
    id: "padded_country",
    story: "A fixed-width export pads country codes with a trailing space for 4% of rows",
    apply: (b, { r }) => map(b, (row) => (r.next() < 0.04 ? { ...row, country: `${row.country} ` } : row)),
  },
  {
    id: "missing_market_shard",
    story: "One regional shard failed silently and every PL order is missing",
    apply: (b) => ({ ...b, rows: b.rows.filter((r) => r.country !== "PL") }),
  },
  {
    id: "epoch_timestamps",
    story: "A new writer emits created_at as epoch seconds for about 5% of rows",
    apply: (b, { r }) =>
      map(b, (row) => (r.next() < 0.05 ? { ...row, created_at: Math.floor(new Date(String(row.created_at).replace(" ", "T") + "Z").getTime() / 1000) } : row)),
  },
  {
    id: "pln_scale_mismatch",
    story: "PLN orders are now stored in EUR-scale amounts (divided by 4.3) while still labelled PLN",
    apply: (b) => map(b, (r) => (r.currency === "PLN" ? { ...r, amount_cents: Math.max(1, Math.round(Number(r.amount_cents) / 4.3)) } : r)),
  },
  {
    id: "order_id_collision",
    story: "The ID sequence was reset, so today's order_ids reuse yesterday's range",
    apply: (b, { previous }) => map(b, (r, i) => ({ ...r, order_id: previous.rows[i % previous.rows.length].order_id })),
  },
];

export const HOLDOUT_BENIGN: Fault[] = [
  {
    id: "benign_promo_day",
    story: "A promo day: about 25% more orders and discounts on more of them",
    apply: (b, { r }) => {
      const base = b.rows.reduce((m, x) => Math.max(m, Number(x.order_id)), 0);
      const extra = b.rows.filter(() => r.next() < 0.25).map((x, i) => ({ ...x, order_id: base + 1 + i }));
      const rows = byTime([...b.rows, ...extra]).map((x) => (x.discount_pct === null && r.next() < 0.2 ? { ...x, discount_pct: r.int(1, 10) * 5 } : x));
      return { ...b, rows };
    },
  },
  {
    id: "benign_quiet_holiday",
    story: "A quiet public holiday with about 35% fewer orders",
    apply: (b, { r }) => ({ ...b, rows: b.rows.filter(() => r.next() < 0.65) }),
  },
  {
    id: "benign_channel_mix",
    story: "A push campaign moves some Android orders to iOS (modest channel mix shift)",
    apply: (b, { r }) => map(b, (row) => (row.channel === "android" && r.next() < 0.2 ? { ...row, channel: "ios" } : row)),
  },
  {
    id: "benign_new_email_domain",
    story: "A new legitimate email domain (example.co.uk) shows up on about 2% of emails",
    apply: (b, { r }) => map(b, (row) => (row.email !== null && r.next() < 0.02 ? { ...row, email: String(row.email).replace(/@example\.\w+$/, "@example.co.uk") } : row)),
  },
  {
    id: "benign_price_bump",
    story: "A small list price increase lifts amounts by about 3%",
    apply: (b) => map(b, (r) => ({ ...r, amount_cents: Math.round((Number(r.amount_cents) * 1.03) / 10) * 10 })),
  },
  {
    id: "benign_country_campaign",
    story: "A Swedish marketing campaign shifts a few German orders into SE (modest country mix shift)",
    apply: (b, { r }) => map(b, (row) => (row.country === "DE" && r.next() < 0.15 ? { ...row, country: "SE" } : row)),
  },
];
