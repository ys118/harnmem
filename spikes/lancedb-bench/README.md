# LanceDB spike (harnmem 10k retrieval)

Measures whether `@lancedb/lancedb` can replace the pure-JS JSON index as harnmem's
retrieval accelerator, and at what cost. Full analysis: `docs/research/lancedb.md`.

This directory is a spike, not a published package: it is outside the pnpm
workspace and only exists to make the report's numbers reproducible.

## Prerequisites

```powershell
# from the repo root
pnpm install --frozen-lockfile
pnpm -r build                       # the baseline engine imports packages/core/dist
node evals/gen/generate.mjs         # optional: real S9_longtail corpus

cd spikes/lancedb-bench
npm install                         # @lancedb/lancedb 0.42.1 (~390 MB on win32-x64) + apache-arrow
```

The generated `evals/corpora/S9_longtail` is gitignored; when it is missing the
script falls back to a deterministic synthetic corpus (LCG seed `20261020`) so the
run still produces comparable numbers.

## Run

```powershell
node bench.mjs                  # 10k records: baseline JS index vs LanceDB, same queries
node bench.mjs --dup 10         # ~100k rows (corpus duplicated; ids stay unique)
node bench.mjs --write-path     # mergeInsert / delete / optimize / version checkout
node bench.mjs --cjk            # tokenizer probe: simple vs ngram(2,2) vs icu on Chinese
node bench.mjs --keep           # keep the temp db dirs (printed in the JSON)
```

Each section prints one JSON object on stdout. The script is read-only against the
repo; every store lives in a `mkdtemp` directory and is removed unless `--keep`.

## What the sections mean

| field | meaning |
|---|---|
| `importMs` | `harnmem import` equivalent for the corpus (canonical Markdown writes, index not built) |
| `coldFirstQueryMs` | first search after open; for the baseline this includes the on-demand index rebuild when no index exists |
| `warmP50/P95` | 200-query search latency with the index warm |
| `indexBytes` / `dbBytes` | on-disk index footprint (`stats().index.sizeBytes` vs the LanceDB directory) |
| `recall10/50` | answer-set overlap: share of baseline top-10 ids present in LanceDB top-k |
| `addMs` / `ftsIndexMs` | LanceDB ingest and FTS index build |
| `mergeMs` / `deleteMs` / `optimizeMs` | write-path costs for the incremental-sync design |
| `checkout` | reading an older table version (`checkout(version)`), i.e. index-level time travel |

Baseline queries carry a project (`queryMeta`), so the JS engine is opened once per
project and measures that project's shard scope; the LanceDB query is filtered to the
same scope (`project = 'proj-x' OR scope = 'user'`). The LanceDB query receives the
**raw** query string and lets the `ngram` 2-2 tokenizer bigram CJK; do not pass
harnmem's tokens as well, or every CJK character is bigrammed twice (this happened
in the spike's first iteration and produced garbage terms).

## Recorded results (2026-12-09, Windows 11 / NTFS, Node 26.12.1, lancedb 0.42.1)

10k S9_longtail (4 project shards + user, ~2.5k docs per shard), 200 queries,
per-project baseline, hot FS cache:

| metric | pure-JS index | LanceDB | note |
|---|---|---|---|
| import (Markdown SSOT) | 10,759.6 ms | — | identical path; not touched by LanceDB (10.2-13.4 s across runs) |
| cold first query | 438.1 ms worst shard (388-1,146 ms) | 14.9 ms | JS number is the rebuild path, not JSON parse (46 ms of 21.8 MB) |
| warm p50 / p95 | 5.74 / 11.64 ms | 3.20 / 3.90 ms | JS ranking replaced by native BM25 |
| + `where status='active'` p95 | — | 5.39 ms | filters run inside the scan |
| + `where scope='user'` p95 | — | 4.02 ms | |
| on-disk index | 21,769,398 B | 2,554,616 B | 8.5x smaller; JS gzip = 1,024,319 B (21.3x) |
| ingest / FTS build | index rebuild 1,835 ms | 290 / 198 ms | |
| RSS | — | 432 MB (heap 207) | reference only |

Single-shard 10k (all records project `proj-alpha`): import 11,871 ms, cold 1,924 ms,
warm p50 9.34 / p95 15.4 ms, index 21,846,307 B (overhead 47.3x body).

100k rows (S9 duplicated 10x):

| metric | pure-JS index | LanceDB |
|---|---|---|
| import | 110,109.9 ms | — |
| cold first query | 3,587.5 ms (rebuild) | 17.0 ms |
| warm p50 / p95 | 20.4 / 54.3 ms | 6.05 / 6.96 ms |
| + `where status` / `where scope` p95 | — | 8.35 / 10.29 ms |
| on-disk index | 218,355,835 B (47.3x body) | 24,068,408 B |
| add / FTS build | — | 2,475 / 661 ms |
| recall@10 / @50 | — | 0.96 / 1.00 (duplicate-doc artifact) |
| RSS / heap | — | 961 / 137 MB |

Write path (500-row table, validated in the script):

| operation | result |
|---|---|
| `mergeInsert("id")` 100 rows | 27.2 ms, 1 attempt, immediately searchable (56.6 ms on a 10k table) |
| `delete("id in (50)")` | 17.5 ms, gone from search |
| `optimize()` | 98.2 ms |
| `checkout(olderVersion)` | 0.6 ms, 450 rows read from that version |
| table dir after 8 versions | 639 KB (a table with ~177 versions + 800 appends grew 1.79 -> 10.0 MB before cleanup) |

CJK probe (3 Chinese docs, query `记忆系统`): `simple` 0 hits, `ngram` 2-2 1 hit,
`icu` 1 hit. `MultiMatchQuery` with `boosts: [3, 1]` over separate `title`/`description`
FTS indexes works after creating one index per column.

## Caveats

- **Candidate parity is the open problem, not a given.** Native BM25 top-10 overlaps
  the JS answer set by only 0.14; ~6.2/10 of the JS top-10 land inside a top-200
  window (gold positions scattered 0-197). The JS top-10 is ordered by composite
  score (importance, confidence, links, synonyms), so a lexically mediocre but
  important memory ranks ~100 in BM25. A real integration must reuse the JS query
  preparation (tokenize + synonyms) and tune the candidate window; 200 was not
  enough in this spike.
- The 100k table duplicates the 10k corpus with suffixed ids, so its recall numbers
  are not meaningful; it is a scale test for ingest/read latency only. The 100k JS
  warm numbers were paid after the 3.6 s rebuild, so they are optimistic too.
- `text` concatenates weighted fields but does not reproduce harnmem's BM25F field
  weights or k1/b (not exposed by the Node API), so `_score` values are not
  comparable with `bm25fScore()`.
- Numbers are single-run on a developer machine; use them for relative comparison.
- `npm install` here is deliberately outside the workspace so CI never pays the
  ~390 MB native dependency. The install used a junction to a temp `node_modules`
  during the spike and that linkage is not committed.
