/**
 * Detection eval: how many planted silent data breaks does each layer of checking catch,
 * and how often does it cry wolf on clean days?
 *
 *   npm run eval                 summary table
 *   npm run eval -- --detail     per-fault results
 *   npm run eval -- --gate       exit 1 if detection or false-alarm rates regress
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkContract, inferContractFor } from "../src/contract.js";
import { diffSnapshots } from "../src/diff.js";
import { Engine } from "../src/engine.js";
import { isAlarm, type Finding } from "../src/findings.js";
import { describeColumns, profileDataset } from "../src/profile.js";
import { DEV_FAULTS, type Fault } from "./faults.js";
import { generateDay, rng, toCsv, type Batch } from "./generate.js";

const here = dirname(fileURLToPath(import.meta.url));
const work = resolve(here, ".work");
const args = new Set(process.argv.slice(2));
const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
const HISTORY_DAYS = 7;

const STRATEGIES = ["pipeline", "contract", "diff", "contract+diff"] as const;
type Strategy = (typeof STRATEGIES)[number];

let HOLDOUT_FAULTS: Fault[] = [];
let HOLDOUT_BENIGN: Fault[] = [];
if (!args.has("--dev-only") && existsSync(resolve(here, "holdout-faults.ts"))) {
  ({ HOLDOUT_FAULTS, HOLDOUT_BENIGN } = await import("./holdout-faults.js"));
}

const CLEAN: Fault = { id: "clean", story: "an ordinary next day", apply: (b) => b };

const hash = (s: string) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) | 0, 7);

interface Outcome {
  set: string;
  fault: string;
  seed: number;
  alarms: Record<Strategy, boolean>;
  findings: Finding[];
}

rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const engine = await Engine.create(work);
const outcomes: Outcome[] = [];

const sets: [string, Fault[]][] = [
  ["clean", [CLEAN]],
  ["dev", DEV_FAULTS],
  ["holdout", HOLDOUT_FAULTS],
  ["benign", HOLDOUT_BENIGN],
];

for (const seed of SEEDS) {
  const start = seed * 3;
  const dir = `s${seed}`;
  mkdirSync(resolve(work, dir, "history"), { recursive: true });
  let yesterday: Batch | undefined;
  for (let d = 0; d < HISTORY_DAYS; d++) {
    yesterday = generateDay(start + d, seed);
    writeFileSync(resolve(work, dir, "history", `day${d}.csv`), toCsv(yesterday));
  }
  const basePath = `${dir}/history/day${HISTORY_DAYS - 1}.csv`;
  const baseProfile = await profileDataset(engine, basePath);
  const baseSchema = await describeColumns(engine, basePath);
  const contract = await inferContractFor(engine, `${dir}/history/*.csv`);
  const todayClean = generateDay(start + HISTORY_DAYS, seed);

  for (const [set, faults] of sets) {
    for (const fault of faults) {
      const today = fault.apply(structuredClone(todayClean), { previous: structuredClone(yesterday!), r: rng(seed * 1000 + hash(fault.id)) });
      const path = `${dir}/${set}-${fault.id}.csv`;
      writeFileSync(resolve(work, path), toCsv(today));

      // "pipeline": what most pipelines check: same columns and types, row count in a sane range
      const schema = await describeColumns(engine, path);
      const profile = await profileDataset(engine, path);
      const sameSchema = schema.length === baseSchema.length && schema.every((c, i) => c.name === baseSchema[i].name && c.type === baseSchema[i].type);
      const ratio = profile.rows / baseProfile.rows;
      const pipeline = !sameSchema || ratio < 0.5 || ratio > 2;

      const cf = await checkContract(engine, path, contract, profile);
      const df = await diffSnapshots(engine, basePath, path, { baseProfile, currentProfile: profile });
      const c = cf.some(isAlarm);
      const d = df.some(isAlarm);
      outcomes.push({ set, fault: fault.id, seed, alarms: { pipeline, contract: c, diff: d, "contract+diff": c || d }, findings: [...cf, ...df].filter(isAlarm) });
    }
  }
}
engine.close();

const rate = (os: Outcome[], s: Strategy) => (os.length ? os.filter((o) => o.alarms[s]).length / os.length : NaN);
const pct = (x: number) => (Number.isNaN(x) ? "–" : `${Math.round(x * 100)}%`);
const bySet = (set: string) => outcomes.filter((o) => o.set === set);

const summary: Record<string, Record<Strategy, number>> = {};
for (const [set] of sets) summary[set] = Object.fromEntries(STRATEGIES.map((s) => [s, rate(bySet(set), s)])) as Record<Strategy, number>;

console.log(`\n${SEEDS.length} seeds × (1 clean day + ${DEV_FAULTS.length} dev faults + ${HOLDOUT_FAULTS.length} held-out faults + ${HOLDOUT_BENIGN.length} harmless changes)\n`);
console.log("| strategy | dev faults caught | held-out faults caught | false alarms, clean days | false alarms, harmless changes |");
console.log("|---|---|---|---|---|");
for (const s of STRATEGIES) console.log(`| ${s} | ${pct(summary.dev[s])} | ${pct(summary.holdout[s])} | ${pct(summary.clean[s])} | ${pct(summary.benign[s])} |`);

if (args.has("--detail")) {
  for (const [set, faults] of sets) {
    console.log(`\n## ${set}\n| fault | ${STRATEGIES.join(" | ")} | typical finding |\n|---|${STRATEGIES.map(() => "---").join("|")}|---|`);
    for (const f of faults) {
      const os = outcomes.filter((o) => o.set === set && o.fault === f.id);
      const first = (set === "clean" || set === "benign" ? os.flatMap((o) => o.findings) : os.find((o) => o.findings.length)?.findings ?? [])
        .map((f) => `${f.check}${f.column ? ` (${f.column})` : ""}`)
        .filter((v, i, a) => a.indexOf(v) === i)
        .join(", ");
      console.log(`| ${f.id} | ${STRATEGIES.map((s) => pct(rate(os, s))).join(" | ")} | ${first} |`);
    }
  }
}

writeFileSync(resolve(here, "results.json"), JSON.stringify({ seeds: SEEDS.length, summary, perFault: summarizePerFault() }, null, 2) + "\n");

function summarizePerFault() {
  const out: Record<string, Record<string, Record<Strategy, number>>> = {};
  for (const [set, faults] of sets) {
    out[set] = {};
    for (const f of faults) {
      const os = outcomes.filter((o) => o.set === set && o.fault === f.id);
      out[set][f.id] = Object.fromEntries(STRATEGIES.map((s) => [s, +rate(os, s).toFixed(3)])) as Record<Strategy, number>;
    }
  }
  return out;
}

if (args.has("--gate")) {
  const GATE = { dev: 0.95, holdout: 0.8, clean: 0.0, benign: 0.25 };
  const both = (set: string) => summary[set]["contract+diff"];
  const problems = [
    both("dev") < GATE.dev && `dev detection ${pct(both("dev"))} < ${pct(GATE.dev)}`,
    HOLDOUT_FAULTS.length && both("holdout") < GATE.holdout && `held-out detection ${pct(both("holdout"))} < ${pct(GATE.holdout)}`,
    both("clean") > GATE.clean && `clean-day false alarms ${pct(both("clean"))} > ${pct(GATE.clean)}`,
    HOLDOUT_BENIGN.length && both("benign") > GATE.benign && `harmless-change false alarms ${pct(both("benign"))} > ${pct(GATE.benign)}`,
  ].filter(Boolean);
  if (problems.length) {
    console.error(`\nGATE FAILED: ${problems.join("; ")}`);
    process.exit(1);
  }
  console.log("\ngate passed");
}
