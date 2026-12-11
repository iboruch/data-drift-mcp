import { Engine, ident } from "./engine.js";

export type Kind = "integer" | "float" | "string" | "boolean" | "timestamp" | "date" | "other";

export interface ColumnProfile {
  name: string;
  type: string;
  kind: Kind;
  nulls: number;
  nullRate: number;
  distinct: number;
  /** numeric/temporal min and max, as strings for temporal */
  min?: number | string;
  max?: number | string;
  mean?: number;
  std?: number;
  q25?: number;
  median?: number;
  q75?: number;
  zeroRate?: number;
  negativeRate?: number;
  /** most frequent values with their share of non-null rows, when the column is low-cardinality */
  top?: { value: string; count: number; share: number }[];
  /** share of rows per hour of day (0..23), for timestamps */
  hourShare?: number[];
  /** most common non-null value and its share of non-null rows */
  mode?: { value: string; share: number };
  /** a shape every non-null value matches, e.g. "ISO country code" */
  shape?: string;
  /** string lengths */
  minLength?: number;
  maxLength?: number;
}

export interface Profile {
  dataset: string;
  rows: number;
  columns: ColumnProfile[];
  /** order-independent hash of every row: identical data gives an identical fingerprint */
  fingerprint: string;
}

export const TOP_LIMIT = 30;

export function kindOf(type: string): Kind {
  const t = type.toUpperCase();
  if (/^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT)$/.test(t)) return "integer";
  if (/^(FLOAT|DOUBLE|REAL|DECIMAL)/.test(t)) return "float";
  if (t === "VARCHAR" || t.startsWith("VARCHAR")) return "string";
  if (t === "BOOLEAN") return "boolean";
  if (t.startsWith("TIMESTAMP")) return "timestamp";
  if (t === "DATE") return "date";
  return "other";
}

export const SHAPES: { name: string; regex: string }[] = [
  { name: "UUID", regex: "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}" },
  { name: "email", regex: "[^@\\s]+@[^@\\s]+\\.[^@\\s]+" },
  { name: "ISO country code", regex: "[A-Z]{2}" },
  { name: "ISO currency code", regex: "[A-Z]{3}" },
  { name: "digits", regex: "[0-9]+" },
  { name: "ISO date", regex: "[0-9]{4}-[0-9]{2}-[0-9]{2}" },
  { name: "decimal number", regex: "-?[0-9]+(\\.[0-9]+)?" },
];

const num = (v: unknown): number | undefined => (v === null || v === undefined ? undefined : Number(v));

export async function describeColumns(engine: Engine, dataset: string): Promise<{ name: string; type: string }[]> {
  const rows = await engine.run(`DESCRIBE SELECT * FROM ${engine.source(dataset)}`);
  return rows.map((r) => ({ name: String(r.column_name), type: String(r.column_type) }));
}

export async function profileDataset(engine: Engine, dataset: string): Promise<Profile> {
  await engine.load(dataset);
  const src = engine.source(dataset);
  const cols = await describeColumns(engine, dataset);

  const aggs: string[] = ["count(*)::DOUBLE AS __rows", "sum(hash(t)::HUGEINT)::VARCHAR AS __fp"];
  cols.forEach((c, i) => {
    const col = `t.${ident(c.name)}`;
    const k = kindOf(c.type);
    aggs.push(`count(${col})::DOUBLE AS c${i}_nn`, `count(DISTINCT ${col})::DOUBLE AS c${i}_d`);
    if (k === "integer" || k === "float") {
      const d = `${col}::DOUBLE`;
      aggs.push(
        `min(${d}) AS c${i}_min`,
        `max(${d}) AS c${i}_max`,
        `avg(${d}) AS c${i}_mean`,
        `stddev_samp(${d}) AS c${i}_std`,
        `quantile_cont(${d}, [0.25, 0.5, 0.75]) AS c${i}_q`,
        `(count(*) FILTER (WHERE ${d} = 0))::DOUBLE AS c${i}_zero`,
        `(count(*) FILTER (WHERE ${d} < 0))::DOUBLE AS c${i}_neg`,
      );
    } else if (k === "timestamp" || k === "date") {
      aggs.push(`min(${col})::VARCHAR AS c${i}_min`, `max(${col})::VARCHAR AS c${i}_max`);
    } else if (k === "string") {
      aggs.push(`min(length(${col}))::DOUBLE AS c${i}_minlen`, `max(length(${col}))::DOUBLE AS c${i}_maxlen`);
      SHAPES.forEach((s, j) =>
        aggs.push(`bool_and(regexp_full_match(${col}, '${s.regex.replace(/'/g, "''")}')) AS c${i}_s${j}`),
      );
    }
  });

  const [a] = await engine.run(`SELECT ${aggs.join(", ")} FROM ${src} AS t`);
  const rows = Number(a.__rows);
  const columns: ColumnProfile[] = cols.map((c, i) => {
    const kind = kindOf(c.type);
    const nn = Number(a[`c${i}_nn`]);
    const p: ColumnProfile = {
      name: c.name,
      type: c.type,
      kind,
      nulls: rows - nn,
      nullRate: rows ? (rows - nn) / rows : 0,
      distinct: Number(a[`c${i}_d`]),
    };
    if (kind === "integer" || kind === "float") {
      const q = (a[`c${i}_q`] as unknown[] | null) ?? [];
      Object.assign(p, {
        min: num(a[`c${i}_min`]),
        max: num(a[`c${i}_max`]),
        mean: num(a[`c${i}_mean`]),
        std: num(a[`c${i}_std`]),
        q25: num(q[0]),
        median: num(q[1]),
        q75: num(q[2]),
        zeroRate: nn ? Number(a[`c${i}_zero`]) / nn : 0,
        negativeRate: nn ? Number(a[`c${i}_neg`]) / nn : 0,
      });
    } else if (kind === "timestamp" || kind === "date") {
      p.min = (a[`c${i}_min`] as string) ?? undefined;
      p.max = (a[`c${i}_max`] as string) ?? undefined;
    } else if (kind === "string") {
      p.minLength = num(a[`c${i}_minlen`]);
      p.maxLength = num(a[`c${i}_maxlen`]);
      if (nn > 0) p.shape = SHAPES.find((_, j) => a[`c${i}_s${j}`] === true)?.name;
    }
    return p;
  });

  // Value frequencies for low-cardinality columns, and the hour-of-day profile of timestamps.
  for (const p of columns) {
    const col = ident(p.name);
    const nn = rows - p.nulls;
    if (nn > 0 && p.distinct <= TOP_LIMIT && p.kind !== "float" && p.kind !== "timestamp") {
      const top = await engine.run(
        `SELECT ${col}::VARCHAR AS v, count(*)::DOUBLE AS n FROM ${src} WHERE ${col} IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ${TOP_LIMIT}`,
      );
      p.top = top.map((r) => ({ value: String(r.v), count: Number(r.n), share: Number(r.n) / nn }));
    }
    if (p.top?.length) p.mode = { value: p.top[0].value, share: p.top[0].share };
    else if (nn > 0) {
      const [m] = await engine.run(
        `SELECT ${col}::VARCHAR AS v, count(*)::DOUBLE AS n FROM ${src} WHERE ${col} IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 1`,
      );
      p.mode = { value: String(m.v), share: Number(m.n) / nn };
    }
    if (p.kind === "timestamp" && nn > 0) {
      const hours = await engine.run(
        `SELECT hour(${col})::INTEGER AS h, count(*)::DOUBLE AS n FROM ${src} WHERE ${col} IS NOT NULL GROUP BY 1`,
      );
      const share = new Array(24).fill(0);
      for (const r of hours) share[Number(r.h)] = Number(r.n) / nn;
      p.hourShare = share;
    }
  }

  return { dataset, rows, columns, fingerprint: String(a.__fp) };
}

const fmt = (n: number | string | undefined) =>
  n === undefined ? "–" : typeof n === "string" ? n : Math.abs(n) >= 1e12 || (n !== 0 && Math.abs(n) < 1e-3) ? n.toExponential(3) : +n.toFixed(4) + "";
const pct = (x: number) => `${+(x * 100).toFixed(2)}%`;

/** Compact, agent-readable profile: one block per column. */
export function renderProfile(p: Profile): string {
  const lines = [`# ${p.dataset}: ${p.rows} rows, ${p.columns.length} columns`];
  for (const c of p.columns) {
    const parts = [`nulls ${pct(c.nullRate)}`, `distinct ${c.distinct}`];
    if (c.kind === "integer" || c.kind === "float") {
      parts.push(`min ${fmt(c.min)}`, `median ${fmt(c.median)}`, `max ${fmt(c.max)}`, `mean ${fmt(c.mean)}`);
      if (c.negativeRate) parts.push(`negative ${pct(c.negativeRate)}`);
      if (c.zeroRate) parts.push(`zero ${pct(c.zeroRate)}`);
    }
    if (c.kind === "timestamp" || c.kind === "date") parts.push(`from ${c.min} to ${c.max}`);
    if (c.kind === "string") {
      parts.push(`length ${c.minLength}–${c.maxLength}`);
      if (c.shape) parts.push(`all values look like ${c.shape}`);
    }
    lines.push(`- ${c.name} (${c.type}): ${parts.join(", ")}`);
    if (c.top?.length) lines.push(`  values: ${c.top.slice(0, 12).map((t) => `${t.value} ${pct(t.share)}`).join(", ")}${c.top.length > 12 ? ", …" : ""}`);
    if (c.hourShare) {
      const peak = c.hourShare.indexOf(Math.max(...c.hourShare));
      lines.push(`  busiest hour of day: ${peak}:00 (${pct(c.hourShare[peak])} of rows)`);
    }
  }
  return lines.join("\n");
}
