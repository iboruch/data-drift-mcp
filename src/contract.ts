import { z } from "zod";
import { Engine, ident } from "./engine.js";
import type { Finding } from "./findings.js";
import { kindOf, profileDataset, SHAPES, type Profile } from "./profile.js";

export const ColumnRule = z.object({
  name: z.string(),
  type: z.string().describe("DuckDB type; only the type family is enforced (integer, float, string, timestamp...)"),
  maxNullRate: z.number().min(0).max(1).optional(),
  unique: z.boolean().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  allowedValues: z.array(z.string()).optional(),
  shape: z.string().optional().describe(`one of: ${SHAPES.map((s) => s.name).join(", ")}`),
});

export const Contract = z.object({
  version: z.literal(1).default(1),
  dataset: z.string().optional().describe("the dataset this contract was inferred from"),
  rowCount: z.object({ min: z.number().int().min(0).optional(), max: z.number().int().min(0).optional() }).optional(),
  columns: z.array(ColumnRule),
  /** extra columns are reported as a warning unless this is true */
  allowExtraColumns: z.boolean().default(false),
});

export type Contract = z.infer<typeof Contract>;
export type ColumnRule = z.infer<typeof ColumnRule>;

const ID_NAME = /(^|_)(id|key|uuid|guid)$|Id$/;

/** Same type family passes (INTEGER → BIGINT, FLOAT → DOUBLE); integer → float is allowed too. */
function compatible(expected: string, actual: string): boolean {
  const e = kindOf(expected);
  const a = kindOf(actual);
  if (e === a) return true;
  // an integer column arriving as float is fine for readers; the reverse loses data
  return e === "float" && a === "integer";
}

/**
 * Infers a contract from a profile of known-good data. Rules are deliberately loose where daily
 * variation is normal (volume, null rates, numeric ranges) and strict where any change is a break
 * (columns, types, keys, enum values, value shapes).
 */
export function inferContract(p: Profile): Contract {
  const columns: ColumnRule[] = p.columns.map((c, i) => {
    const rule: ColumnRule = { name: c.name, type: c.type };
    const nn = p.rows - c.nulls;
    if (c.nulls === 0) rule.maxNullRate = 0;
    else {
      const se = Math.sqrt((c.nullRate * (1 - c.nullRate)) / Math.max(p.rows, 1));
      rule.maxNullRate = Math.min(1, +(c.nullRate + 4 * se + 0.02).toFixed(4));
    }
    const idLike = ID_NAME.test(c.name) || (i === 0 && (c.kind === "integer" || c.kind === "string"));
    if (idLike && nn >= 20 && c.distinct === nn) rule.unique = true;
    if ((c.kind === "integer" || c.kind === "float") && typeof c.min === "number" && typeof c.max === "number") {
      if (c.min >= 0) rule.min = 0;
      if (c.max > 0) rule.max = +(c.max * 10).toPrecision(3);
    }
    const lowCard = c.top && c.distinct <= 20 && nn >= 50 && !rule.unique && c.kind !== "float";
    if (lowCard && (c.kind === "string" || c.kind === "boolean")) rule.allowedValues = c.top!.map((t) => t.value).sort();
    if (c.kind === "string" && c.shape && !rule.allowedValues) rule.shape = c.shape;
    return rule;
  });
  return {
    version: 1,
    dataset: p.dataset,
    rowCount: p.rows > 0 ? { min: Math.floor(p.rows * 0.5), max: Math.ceil(p.rows * 2) } : undefined,
    columns,
    allowExtraColumns: false,
  };
}

/**
 * Infers a contract from a dataset path. For a glob (a folder of daily files) the row-count
 * rule is per file, from the smallest and largest file, not from the total.
 */
export async function inferContractFor(engine: Engine, dataset: string): Promise<Contract> {
  const contract = inferContract(await profileDataset(engine, dataset));
  if (/[*?[]/.test(dataset)) {
    const counts = await engine.run(
      `SELECT count(*)::DOUBLE AS n FROM ${engine.source(dataset).replace(/\)$/, ", filename = true)")} GROUP BY filename`,
    );
    const ns = counts.map((r) => Number(r.n));
    if (ns.length) contract.rowCount = { min: Math.floor(Math.min(...ns) * 0.5), max: Math.ceil(Math.max(...ns) * 2) };
  }
  return contract;
}

const SAMPLE = 3;

export async function checkContract(engine: Engine, dataset: string, contract: Contract, profile?: Profile): Promise<Finding[]> {
  const p = profile ?? (await profileDataset(engine, dataset));
  const src = engine.source(dataset);
  const ref = `{{${dataset}}}`;
  const findings: Finding[] = [];
  const actual = new Map(p.columns.map((c) => [c.name, c]));

  const rc = contract.rowCount;
  if (rc?.min !== undefined && p.rows < rc.min)
    findings.push({ severity: "error", check: "row_count", message: `${p.rows} rows, contract expects at least ${rc.min}. Partial or failed load?`, count: p.rows });
  if (rc?.max !== undefined && p.rows > rc.max)
    findings.push({ severity: "error", check: "row_count", message: `${p.rows} rows, contract expects at most ${rc.max}. Duplicated or replayed load?`, count: p.rows });

  const expectedNames = new Set(contract.columns.map((c) => c.name));
  if (!contract.allowExtraColumns)
    for (const c of p.columns)
      if (!expectedNames.has(c.name))
        findings.push({ severity: "warn", check: "extra_column", column: c.name, message: `column "${c.name}" (${c.type}) is not in the contract. Renamed or new upstream field?` });

  for (const rule of contract.columns) {
    const c = actual.get(rule.name);
    if (!c) {
      const caseMatch = p.columns.find((x) => x.name.toLowerCase().replace(/_/g, "") === rule.name.toLowerCase().replace(/_/g, ""));
      findings.push({
        severity: "error",
        check: "missing_column",
        column: rule.name,
        message: `column "${rule.name}" is missing${caseMatch ? `; "${caseMatch.name}" looks like a rename` : ""}.`,
      });
      continue;
    }
    if (!compatible(rule.type, c.type)) {
      findings.push({
        severity: "error",
        check: "type",
        column: rule.name,
        message: `type is ${c.type}, contract says ${rule.type}. A reader parsed values differently: look for bad values in the file.`,
      });
      continue; // value rules below assume the expected type
    }
    const col = ident(rule.name);
    const nn = p.rows - c.nulls;

    if (rule.maxNullRate !== undefined && c.nullRate > rule.maxNullRate)
      findings.push({
        severity: "error",
        check: "nulls",
        column: rule.name,
        count: c.nulls,
        message: `${(c.nullRate * 100).toFixed(2)}% null, contract allows ${(rule.maxNullRate * 100).toFixed(2)}%.`,
        sql: `SELECT * FROM ${ref} WHERE ${col} IS NULL LIMIT 20`,
      });

    if (rule.unique && c.distinct < nn) {
      const dup = await engine.run(
        `SELECT ${col}::VARCHAR AS value, count(*)::INTEGER AS copies FROM ${src} WHERE ${col} IS NOT NULL GROUP BY 1 HAVING count(*) > 1 ORDER BY 2 DESC LIMIT ${SAMPLE}`,
      );
      findings.push({
        severity: "error",
        check: "unique",
        column: rule.name,
        count: nn - c.distinct,
        message: `${nn - c.distinct} duplicate values in a column that must be unique. Double delivery or a fan-out join?`,
        sample: dup,
        sql: `SELECT ${col}, count(*) FROM ${ref} GROUP BY 1 HAVING count(*) > 1`,
      });
    }

    const numeric = c.kind === "integer" || c.kind === "float";
    if (numeric && rule.min !== undefined && typeof c.min === "number" && c.min < rule.min) {
      const [{ n }] = await engine.run(`SELECT count(*)::DOUBLE AS n FROM ${src} WHERE ${col} < ${rule.min}`);
      findings.push({
        severity: "error",
        check: "min",
        column: rule.name,
        count: Number(n),
        message: `${Number(n)} values below ${rule.min} (lowest ${c.min}). Sign convention changed?`,
        sample: await engine.run(`SELECT * FROM ${src} WHERE ${col} < ${rule.min} LIMIT ${SAMPLE}`),
        sql: `SELECT * FROM ${ref} WHERE ${col} < ${rule.min} LIMIT 20`,
      });
    }
    if (numeric && rule.max !== undefined && typeof c.max === "number" && c.max > rule.max) {
      const [{ n }] = await engine.run(`SELECT count(*)::DOUBLE AS n FROM ${src} WHERE ${col} > ${rule.max}`);
      findings.push({
        severity: "error",
        check: "max",
        column: rule.name,
        count: Number(n),
        message: `${Number(n)} values above ${rule.max} (highest ${c.max}). Unit change or bad parse?`,
        sql: `SELECT * FROM ${ref} WHERE ${col} > ${rule.max} LIMIT 20`,
      });
    }

    if (rule.allowedValues) {
      const allowed = rule.allowedValues.map((v) => `'${v.replace(/'/g, "''")}'`).join(", ");
      const bad = await engine.run(
        `SELECT ${col}::VARCHAR AS value, count(*)::INTEGER AS rows FROM ${src} WHERE ${col} IS NOT NULL AND ${col}::VARCHAR NOT IN (${allowed}) GROUP BY 1 ORDER BY 2 DESC LIMIT 10`,
      );
      if (bad.length) {
        const total = bad.reduce((s, r) => s + Number(r.rows), 0);
        findings.push({
          severity: "error",
          check: "allowed_values",
          column: rule.name,
          count: total,
          message: `unexpected values: ${bad.map((r) => `"${r.value}" ×${r.rows}`).join(", ")}. Allowed: ${rule.allowedValues.join(", ")}.`,
          sql: `SELECT * FROM ${ref} WHERE ${col}::VARCHAR NOT IN (${allowed}) LIMIT 20`,
        });
      }
    }

    if (rule.shape) {
      const shape = SHAPES.find((s) => s.name === rule.shape);
      if (shape) {
        const re = shape.regex.replace(/'/g, "''");
        const bad = await engine.run(
          `SELECT ${col}::VARCHAR AS value FROM ${src} WHERE ${col} IS NOT NULL AND NOT regexp_full_match(${col}::VARCHAR, '${re}') LIMIT ${SAMPLE}`,
        );
        if (bad.length) {
          const [{ n }] = await engine.run(
            `SELECT count(*)::DOUBLE AS n FROM ${src} WHERE ${col} IS NOT NULL AND NOT regexp_full_match(${col}::VARCHAR, '${re}')`,
          );
          findings.push({
            severity: "error",
            check: "shape",
            column: rule.name,
            count: Number(n),
            message: `${Number(n)} values don't look like ${rule.shape}.`,
            sample: bad,
            sql: `SELECT * FROM ${ref} WHERE NOT regexp_full_match(${col}::VARCHAR, '${re}') LIMIT 20`,
          });
        }
      }
    }
  }
  return findings;
}

// exported for tests
export const _internal = { compatible };
