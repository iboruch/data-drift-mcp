import { Engine, ident } from "./engine.js";
import type { Finding } from "./findings.js";
import { kindOf, profileDataset, type ColumnProfile, type Profile } from "./profile.js";

export interface DiffOptions {
  /** key column(s) to match rows between the two snapshots */
  key?: string[];
  baseProfile?: Profile;
  currentProfile?: Profile;
}

const pct = (x: number) => `${+(x * 100).toFixed(2)}%`;
const isNum = (c: ColumnProfile) => c.kind === "integer" || c.kind === "float";
const r3 = (x: number) => +x.toPrecision(3);

const ID_NAME = /(^|_)(id|key|uuid|guid)$|Id$/;

/** A unique integer column named like an id, or forming a dense sequence (max - min ≈ count). */
export function isIdentifier(c: ColumnProfile, rows: number): boolean {
  const nn = rows - c.nulls;
  if (c.kind !== "integer" || nn < 2 || c.distinct !== nn) return false;
  if (ID_NAME.test(c.name)) return true;
  return typeof c.min === "number" && typeof c.max === "number" && c.max - c.min + 1 <= nn * 1.5;
}

/** Population stability index between two categorical distributions (0 = same; > 0.25 = big shift). */
export function psi(base: Map<string, number>, current: Map<string, number>): number {
  const eps = 1e-4;
  let total = 0;
  for (const k of new Set([...base.keys(), ...current.keys()])) {
    const b = Math.max(base.get(k) ?? 0, eps);
    const c = Math.max(current.get(k) ?? 0, eps);
    total += (c - b) * Math.log(c / b);
  }
  return total;
}

/** L1 distance between two 24-hour profiles after rotating `current` back by `lag` hours. */
export function hourDistance(base: number[], current: number[], lag: number): number {
  let d = 0;
  for (let h = 0; h < 24; h++) d += Math.abs(base[h] - current[(((h + lag) % 24) + 24) % 24]);
  return d;
}

/** If `current` looks like `base` moved by a whole number of hours, returns that number. */
export function detectHourShift(base: number[], current: number[]): { lag: number; before: number; after: number } | undefined {
  const d0 = hourDistance(base, current, 0);
  let best = 0;
  let bestD = d0;
  for (let lag = -12; lag <= 12; lag++) {
    const d = hourDistance(base, current, lag);
    if (d < bestD - 1e-9) [best, bestD] = [lag, d];
  }
  if (best !== 0 && d0 > 0.2 && bestD < d0 * 0.5) return { lag: best, before: d0, after: bestD };
  return undefined;
}

/** If two medians differ by close to a power of ten (cents → euros, ms → s), returns the factor's exponent. */
export function detectScale(base: number, current: number): number | undefined {
  if (!(base > 0 && current > 0)) return undefined;
  const l = Math.log10(current / base);
  const k = Math.round(l);
  if (Math.abs(k) >= 1 && Math.abs(l - k) < 0.15) return k;
  return undefined;
}

/**
 * Compares two snapshots or two batches of the same dataset and reports changes a schema check and
 * a row count would miss: unit changes, shifted timestamps, new categories, sentinel fills, replays.
 */
export async function diffSnapshots(engine: Engine, base: string, current: string, opts: DiffOptions = {}): Promise<Finding[]> {
  const B = opts.baseProfile ?? (await profileDataset(engine, base));
  const C = opts.currentProfile ?? (await profileDataset(engine, current));
  const out: Finding[] = [];
  const bCols = new Map(B.columns.map((c) => [c.name, c]));
  const cCols = new Map(C.columns.map((c) => [c.name, c]));

  if (B.fingerprint === C.fingerprint && B.rows === C.rows && B.rows > 0)
    out.push({ severity: "error", check: "identical", message: `"${current}" has exactly the same rows as "${base}". Stale or replayed export?` });

  // schema
  const removed = B.columns.filter((c) => !cCols.has(c.name));
  const added = C.columns.filter((c) => !bCols.has(c.name));
  for (const r of removed) {
    const twin = added.find((a) => kindOf(a.type) === r.kind && Math.abs(a.nullRate - r.nullRate) < 0.05 && Math.abs(a.distinct - r.distinct) <= Math.max(2, r.distinct * 0.2));
    out.push({
      severity: "error",
      check: "column_removed",
      column: r.name,
      message: `column "${r.name}" is gone${twin ? `; "${twin.name}" has the same type and similar values, so it was probably renamed` : ""}.`,
    });
  }
  for (const a of added) out.push({ severity: "warn", check: "column_added", column: a.name, message: `new column "${a.name}" (${a.type}).` });

  const ratio = B.rows ? C.rows / B.rows : Infinity;
  if (B.rows > 0 && (ratio < 0.5 || ratio > 2))
    out.push({ severity: "warn", check: "row_count", message: `${C.rows} rows vs ${B.rows} (×${r3(ratio)}).` });
  else out.push({ severity: "info", check: "row_count", message: `${C.rows} rows vs ${B.rows} (×${r3(ratio)}).` });

  for (const b of B.columns) {
    const c = cCols.get(b.name);
    if (!c) continue;
    const name = b.name;
    const col = ident(name);

    if (b.type !== c.type) {
      const widening = (b.kind === c.kind) || (b.kind === "integer" && c.kind === "float");
      out.push({
        severity: widening ? "info" : "error",
        check: "type_change",
        column: name,
        message: `type ${b.type} → ${c.type}.${widening ? "" : " Some values no longer parse as before: look for stray characters, a new format or a header row."}`,
        sql: c.kind === "string" && (b.kind === "integer" || b.kind === "float")
          ? `SELECT ${col} FROM {{${current}}} WHERE TRY_CAST(${col} AS DOUBLE) IS NULL AND ${col} IS NOT NULL LIMIT 20`
          : undefined,
      });
      if (!widening) continue;
    }

    // nulls
    const se = Math.sqrt((b.nullRate * (1 - b.nullRate)) / Math.max(B.rows, 1) + (c.nullRate * (1 - c.nullRate)) / Math.max(C.rows, 1));
    const dn = c.nullRate - b.nullRate;
    if ((b.nullRate === 0 && c.nullRate > 0.01) || (dn > 0.05 && dn > 4 * se))
      out.push({
        severity: "warn",
        check: "null_rate",
        column: name,
        message: `null rate ${pct(b.nullRate)} → ${pct(c.nullRate)}. Broken join or missing upstream field?`,
        sql: `SELECT * FROM {{${current}}} WHERE ${col} IS NULL LIMIT 20`,
      });

    // one value suddenly dominating: a default or placeholder filled in for missing data
    if (b.mode && c.mode && c.mode.share > 0.05 && c.mode.share > b.mode.share * 3 && c.mode.share - b.mode.share > 0.05 && !(b.top && b.distinct <= 30))
      out.push({
        severity: "warn",
        check: "dominant_value",
        column: name,
        message: `"${c.mode.value}" is now ${pct(c.mode.share)} of values (top value was ${pct(b.mode.share)}). Placeholder or default filled in?`,
        sql: `SELECT ${col}, count(*) FROM {{${current}}} GROUP BY 1 ORDER BY 2 DESC LIMIT 10`,
      });

    // an identifier grows by design, so its distribution is not a measure worth comparing
    const identifier = isIdentifier(b, B.rows);
    if (isNum(b) && isNum(c) && !identifier) {
      const k = detectScale(b.median ?? NaN, c.median ?? NaN);
      if (k !== undefined) {
        out.push({
          severity: "error",
          check: "scale_change",
          column: name,
          message: `median ${b.median} → ${c.median}: values are about ×${10 ** k} what they were. Unit change (e.g. cents ↔ euros, ms ↔ s)?`,
        });
      } else if (typeof b.median === "number" && typeof c.median === "number" && b.q25 !== undefined && b.q75 !== undefined) {
        const iqr = b.q75 - b.q25;
        const shift = iqr > 0 ? Math.abs(c.median - b.median) / iqr : c.median === b.median ? 0 : Infinity;
        if (shift > 0.5)
          out.push({ severity: "warn", check: "distribution_shift", column: name, message: `median ${r3(b.median)} → ${r3(c.median)} (${shift === Infinity ? "was constant" : `${r3(shift)}× the usual spread`}).` });
      }
      if ((b.negativeRate ?? 0) === 0 && (c.negativeRate ?? 0) > 0.002)
        out.push({
          severity: "warn",
          check: "negatives_appeared",
          column: name,
          message: `${pct(c.negativeRate!)} of values are negative; there were none before. Sign convention changed?`,
          sql: `SELECT * FROM {{${current}}} WHERE ${col} < 0 LIMIT 20`,
        });
      const dz = (c.zeroRate ?? 0) - (b.zeroRate ?? 0);
      if (dz > 0.05 && (c.zeroRate ?? 0) > 3 * (b.zeroRate ?? 0))
        out.push({ severity: "warn", check: "zeros_spike", column: name, message: `zeros ${pct(b.zeroRate ?? 0)} → ${pct(c.zeroRate ?? 0)}. Missing values written as 0?` });
    }

    // categories
    if (b.top && b.distinct <= 30 && c.top && b.kind !== "float") {
      const bm = new Map(b.top.map((t) => [t.value, t.share]));
      const cm = new Map(c.top.map((t) => [t.value, t.share]));
      const fresh = c.top.filter((t) => !bm.has(t.value) && t.share >= 0.005);
      const gone = b.top.filter((t) => !cm.has(t.value) && t.share >= 0.02);
      if (fresh.length)
        out.push({ severity: "warn", check: "new_values", column: name, message: `new values: ${fresh.map((t) => `"${t.value}" ${pct(t.share)}`).join(", ")}.` });
      if (gone.length)
        out.push({ severity: "warn", check: "values_gone", column: name, message: `values no longer present: ${gone.map((t) => `"${t.value}" (was ${pct(t.share)})`).join(", ")}.` });
      const index = psi(bm, cm);
      if (!fresh.length && !gone.length && index > 0.25)
        out.push({
          severity: "warn",
          check: "mix_shift",
          column: name,
          message: `value mix changed a lot (PSI ${r3(index)}): ${c.top.slice(0, 5).map((t) => `${t.value} ${pct(bm.get(t.value) ?? 0)} → ${pct(t.share)}`).join(", ")}.`,
        });
    } else if (c.top && c.distinct <= 30 && !b.top && b.kind === "string") {
      // was high-cardinality, now collapsed into a few values
      out.push({ severity: "warn", check: "cardinality_drop", column: name, message: `distinct values ${b.distinct} → ${c.distinct}.` });
    }

    if (b.kind === "string" && b.shape && c.shape !== b.shape && C.rows - c.nulls > 0)
      out.push({ severity: "warn", check: "shape_lost", column: name, message: `values used to all look like ${b.shape}; now some don't.` });

    if (b.hourShare && c.hourShare) {
      const s = detectHourShift(b.hourShare, c.hourShare);
      if (s)
        out.push({
          severity: "warn",
          check: "time_shift",
          column: name,
          message: `the hour-of-day pattern is shifted by ${s.lag > 0 ? "+" : ""}${s.lag}h. Timestamps written in local time instead of UTC (or the reverse)?`,
        });
    }
  }

  if (opts.key?.length) out.push(...(await keyDiff(engine, base, current, opts.key, B, C)));
  return out;
}

async function keyDiff(engine: Engine, base: string, current: string, key: string[], B: Profile, C: Profile): Promise<Finding[]> {
  for (const k of key)
    if (!B.columns.some((c) => c.name === k) || !C.columns.some((c) => c.name === k))
      return [{ severity: "warn", check: "key", message: `key column "${k}" is not in both datasets.` }];
  const on = key.map((k) => `b.${ident(k)} = c.${ident(k)}`).join(" AND ");
  const numeric = (k: string) => k === "integer" || k === "float";
  const shared = B.columns.filter((b) =>
    !key.includes(b.name) && C.columns.some((c) => c.name === b.name && (kindOf(c.type) === b.kind || (numeric(b.kind) && numeric(kindOf(c.type))))),
  );
  const changed = shared.map((s, i) => `count(*) FILTER (WHERE b.${ident(s.name)} IS DISTINCT FROM c.${ident(s.name)})::DOUBLE AS ch${i}`);
  const ratios = shared
    .map((s, i) => (s.kind === "integer" || s.kind === "float"
      ? `median(c.${ident(s.name)}::DOUBLE / NULLIF(b.${ident(s.name)}::DOUBLE, 0)) FILTER (WHERE b.${ident(s.name)} IS DISTINCT FROM c.${ident(s.name)}) AS r${i}`
      : undefined))
    .filter(Boolean);
  const [row] = await engine.run(
    `SELECT count(*)::DOUBLE AS matched${changed.length ? ", " + changed.join(", ") : ""}${ratios.length ? ", " + ratios.join(", ") : ""}
     FROM ${engine.source(base)} b JOIN ${engine.source(current)} c ON ${on}`,
  );
  const matched = Number(row.matched);
  const out: Finding[] = [
    { severity: "info", check: "keys", message: `${matched} keys in both, ${Math.max(0, B.rows - matched)} only in base, ${Math.max(0, C.rows - matched)} only in current (approximate if keys repeat).` },
  ];
  shared.forEach((s, i) => {
    const n = Number(row[`ch${i}`]);
    if (!n) return;
    const share = matched ? n / matched : 0;
    const r = row[`r${i}`] !== undefined && row[`r${i}`] !== null ? Number(row[`r${i}`]) : undefined;
    const k = r !== undefined ? detectScale(1, Math.abs(r)) : undefined;
    out.push({
      severity: k !== undefined ? "error" : share > 0.5 ? "warn" : "info",
      check: "changed_values",
      column: s.name,
      count: n,
      message: `${n} matched rows (${pct(share)}) have a different value${k !== undefined ? `; changed values are typically ×${10 ** k}, which looks like a unit change` : ""}.`,
      sql: `SELECT b.*, c.${ident(s.name)} AS new_${s.name} FROM {{${base}}} b JOIN {{${current}}} c ON ${on} WHERE b.${ident(s.name)} IS DISTINCT FROM c.${ident(s.name)} LIMIT 20`,
    });
  });
  return out;
}
