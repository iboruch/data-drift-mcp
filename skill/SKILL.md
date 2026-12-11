---
name: data-drift
description: Check data files (CSV, Parquet, JSON) for silent breaks before trusting numbers from them, with a read-only DuckDB server. Use before reporting metrics or answering questions from a data file, when a new daily load or export arrives, when numbers look surprising ("revenue dropped 99%"), or when the user asks to profile, query or sanity-check a dataset. Requires the data-drift MCP server.
---

# Data drift

You have a `data-drift` MCP server. It reads the data files in one folder with DuckDB, read-only, and checks them for the breaks that don't fail a pipeline: amounts that switched from cents to euros, timestamps written in local time, a batch delivered twice, a new status nobody announced, a column that got renamed, yesterday's file sent again.

## Setup (once)

If the `vet_dataset` tool is not available, tell the user to add the server, pointing it at their data folder:

```bash
claude mcp add data-drift -- npx -y data-drift-mcp /path/to/data
```

Other agents (Cursor, Windsurf, Copilot, Codex, Claude Desktop): an MCP server with command `npx` and args `["-y", "data-drift-mcp", "/path/to/data"]`.

## The rule

**Don't report a number from a dataset you haven't vetted.** A query that runs is not a query that's right: a cents → euros change makes revenue look like it fell 99%, and a replayed file makes yesterday look like today.

## How to use it

1. `list_datasets` to see what's there; `describe_dataset` before writing SQL against a file you haven't seen. The profile (types, null rates, value lists, ranges) is cheaper and more useful than reading rows.
2. Before using a dataset that changes over time, call `vet_dataset` with `previous` set to the last version you trust (yesterday's file, last week's export). Add `key` if rows have an id and you want to know which values changed.
3. If it reports problems, **say so first**, before any numbers: the finding, how many rows, and what it probably means. Run the `see:` SQL it gives you to show examples. Only compute metrics if the problem doesn't affect them, and say why.
4. If the user has a known-good version, offer to save a contract: `infer_contract` with `save: true`. Show them the rules (unique keys, allowed values, null limits) and ask whether they match their intent; edit and re-save if not. From then on `vet_dataset` checks every load against it.
5. Query with `query`, referring to files as `{{path}}`: `SELECT status, count(*) FROM {{orders/2026-12-10.csv}} GROUP BY 1`. Globs work for partitioned data: `{{events/*.parquet}}`.

## Reading findings

- **ERROR**: data that breaks its contract or changed in a way that's almost never legitimate (scale ×100, duplicate keys, missing column, identical replay). Stop and report.
- **WARN**: a change worth a human look (new category, null spike, shifted hours, a value suddenly dominating). Report it and ask whether it's expected.
- **INFO**: context (row counts, widened types). Don't alarm on these.

An empty result means none of the checks fired, not that the data is correct. The checks don't know your business rules; say so when it matters.
