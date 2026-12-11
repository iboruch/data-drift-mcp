# data-drift-mcp

[![CI](https://github.com/iboruch/data-drift-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/iboruch/data-drift-mcp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/data-drift-mcp)](https://www.npmjs.com/package/data-drift-mcp)

An MCP server that lets AI agents (Claude Code, Cursor, Codex, Copilot…) **profile, query and sanity-check data files before trusting the numbers in them**. It runs DuckDB over CSV, Parquet and JSON in a read-only sandbox, and it comes with an **eval** that measures how many silent data breaks it catches, including on a held-out set it was never tuned on.

```bash
claude mcp add data-drift -- npx -y data-drift-mcp /path/to/your/data
```

**Why it exists.** I was thinking about how to make AI agents trustworthy on data. Give an agent a folder of exports and ask "how did revenue do yesterday?", and it writes a correct query and reports whatever comes back. The data breaks that hurt most are the silent ones: an upstream service starts sending amounts in euros instead of cents, an exporter writes local time instead of UTC, a retry delivers part of a batch twice, yesterday's file is sent again under today's name. The file loads, the schema mostly looks right and the row count is normal, so a typical pipeline check passes. The agent then confidently reports a 99% revenue drop. So I built the step a careful data engineer does by instinct, as tools the agent calls: compare the load against a contract and against the last version you trusted. Then I measured how much each layer actually catches.

![Planted faults caught on the held-out set: schema + row count 33%, data contract 57%, snapshot diff 53%, contract + diff 71%; 0 false alarms](docs/eval-card.png)

## What the agent gets

| Tool | What it does |
|---|---|
| `vet_dataset` | **One call before trusting a dataset**: contract check + diff against a previous version, with a verdict |
| `describe_dataset` | Types, null rates, distinct counts, ranges, value lists, value shapes, hour-of-day pattern. Cheaper than reading rows |
| `query` | One read-only DuckDB `SELECT`; files referenced as `{{orders/2026-12-10.csv}}`, globs allowed |
| `infer_contract` | Infers a data contract from known-good data (keys, enums, null limits, shapes, bounds, row-count range); `save: true` stores it |
| `check_contract` | Validates a dataset against a contract; each violation has a count, sample rows and the SQL to inspect it |
| `diff_snapshots` | Compares two versions: unit changes (×100), timestamps shifted by whole hours, new or vanished categories, placeholder values, null spikes, replayed files, renamed columns; with `key`, which values changed |
| `list_datasets` | The files it can see, and which have a saved contract |

A [skill](skill/SKILL.md) tells the agent when to use them. The main rule: **don't report a number from a dataset you haven't vetted**, and when there's a problem, say so before giving any numbers.

### What it looks like

The repo ships `examples/orders/`: two normal days and a third where amounts silently switched from cents to euros.

```text
> query  SELECT currency, sum(amount_cents)/100 AS revenue FROM {{orders/2026-12-10.csv}} GROUP BY 1
{"currency":"EUR","revenue":581.99}   ← looks like a catastrophic day

> vet_dataset  {"dataset":"orders/2026-12-10.csv","previous":"orders/2026-12-09.csv"}
Vetting orders/2026-12-10.csv (1515 rows): 1 problem found. Do not trust numbers from this data until they are explained.
- [ERROR] scale_change (amount_cents): median 4410 → 43.2: values are about ×0.01 what they were. Unit change (e.g. cents ↔ euros, ms ↔ s)?
- [INFO] row_count: 1515 rows vs 2051 (×0.739).
- [INFO] type_change (amount_cents): type BIGINT → DOUBLE.
```

Try it from a clone of this repo: `claude mcp add data-drift -- npx -y data-drift-mcp ./examples`, then ask "how did revenue do on Dec 10 compared to Dec 9?"

## Safe by construction

The agent writes the SQL, so the engine is the guard, not the prompt:

- DuckDB runs with `enable_external_access = false` and `allowed_directories` set to the data folder, then **locks its configuration** so a query can't undo that. No reading outside the folder, no network, no installing or loading extensions.
- Agent SQL must be **exactly one `SELECT`** (checked on DuckDB's own parse, not with a regex), is capped at `limit` rows and is interrupted after a timeout.
- Writes happen only in Node, only for `infer_contract` with `save: true`, and only to `.data-drift/contracts/`. Contracts are plain JSON meant to be committed and reviewed.
- Everything runs locally. No data leaves the machine except what the agent itself puts in its context.

These are covered by tests (`test/engine.test.ts`): `COPY`, `ATTACH`, `INSTALL`, `SET`, stacked statements, `../` paths, absolute paths in SQL and runaway queries are all refused.

## Eval

`npm run eval` generates realistic daily batches of an e-commerce `orders` table (seeded: a daily traffic curve, weekend dips, ±10% volume noise, enum mixes, nullable columns). Each case has **7 days of trusted history** and **today's load**. A contract is inferred from the history, and today's load is diffed against yesterday's. Every case runs on 8 seeds.

It scores four strategies:

- **schema + row count**: what most pipelines check: same columns and types, row count within ½× to 2× of yesterday
- **contract**: the inferred data contract
- **diff**: the snapshot diff against yesterday
- **contract + diff**: both, which is what `vet_dataset` does

| strategy | dev faults caught | **held-out faults caught** | false alarms, clean days | false alarms, harmless changes |
|---|---|---|---|---|
| schema + row count | 40% | 33% | 0% | 0% |
| contract | 73% | 57% | 0% | 0% |
| diff | 93% | 53% | 0% | 0% |
| **contract + diff** | 100% | **71%** | **0%** | **0%** |

- **Dev set:** 15 faults I wrote alongside the checks and tuned on (unit change, timezone shift, duplicate delivery, broken join, new status, upper-cased enum, stray strings in a number column, renamed column, truncated load, replayed file, zeros as placeholders, negative refunds, currency defaulting to EUR, dropped column, US date format). 100% there is expected, and it's reported for completeness.
- **Held-out set:** 15 faults and 6 harmless changes ([`eval/holdout-faults.ts`](eval/holdout-faults.ts)) written by a separate agent that was not allowed to read the detection code. The checks were frozen in a commit before the first run on it, and the misses are left unfixed. The harmless changes are a promo day (+25% orders), a quiet holiday (−35%), a channel-mix shift, a new email domain, a 3% price rise and a regional campaign. None of them raises an alarm. One change was made after the first held-out run: a unit test showed the identifier rule was too broad (any column of unique integers was skipped). The held-out numbers were the same before and after.

**What it misses on the held-out set**, on purpose left unfixed so the number stays honest:

| missed | why |
|---|---|
| PLN amounts divided by 4.3 while still labelled PLN | a scale change in one segment only; the diff compares whole columns |
| emails replaced by truncated hashes at a redacted domain | still unique, still "email-shaped" |
| 12% of rows are late events from 3 days ago | needs a freshness rule on the event-time column |
| rows re-sorted by amount | arguably harmless, since SQL doesn't care about row order |
| order ids reused from yesterday (caught 5 of 8 seeds) | the diff doesn't compare keys with history unless you pass `key` |

The next steps follow from these: per-segment checks (a scale check per value of a low-cardinality column), freshness rules, and key overlap with history by default. Then a fresh held-out set.

`npm run eval:gate` fails if contract + diff drops below 95% on dev or 65% on held-out, or raises any false alarm on a clean day. So a new check that makes the agent noisier can't slip in.

## Who it's for

- **Data and analytics engineers** who use an AI coding agent and work with exports, vendor drops, data-lake folders or dbt seeds, and want the agent to check a load the way they would.
- **Analysts** asking an agent questions about CSVs they didn't produce.
- **Small teams** without a data-observability platform: this is free, local and installed in one line.

## Configuration

```bash
npx -y data-drift-mcp [data-folder]     # default: $DATA_DRIFT_ROOT, then the current directory
```

| Env | Default | |
|---|---|---|
| `DATA_DRIFT_ROOT` | current directory | the only folder the engine can read |
| `DATA_DRIFT_CONTRACTS` | `<root>/.data-drift/contracts` | where `infer_contract` saves contracts |

Other agents: an MCP server with command `npx` and args `["-y", "data-drift-mcp", "/path/to/data"]`.

Text files (CSV, JSON) under 256 MB are parsed once into memory and reused while unchanged; Parquet and globs are streamed.

## Roadmap

- **v0.2: warehouses, still read-only.** S3/GCS Parquet and Postgres through DuckDB's own extensions, enabled explicitly per source.
- Per-segment drift, freshness rules, key overlap with history.
- An end-to-end agent eval: the same model answers the same data questions with and without the server, scored by a blind judge (the approach used in [review-memory-mcp](https://github.com/iboruch/review-memory-mcp)).

## Development

```bash
npm install
npm test             # sandbox, checks and MCP server tests
npm run eval         # detection eval (add --detail for per-fault results)
npm run eval:gate    # what CI runs
npm run build
```

MIT licensed.
