# LanceDB for harnmem: 10k retrieval research and integration proposal

Status: research spike, 2026-12-09. Measured on Windows 11 / NTFS, Node 26.12.1,
`@lancedb/lancedb` 0.42.1, `@harnmem/core` at `origin/master` (20c644e, v0.7.6).
Reproduction: `spikes/lancedb-bench/` (script, README, recorded numbers).

## 1. TL;DR

LanceDB is a good candidate index, not a replacement for harnmem's retrieval logic.
Three separate 10k problems currently hide behind one number ("10k is slow"), and
LanceDB only touches part of one of them:

| 10k problem | measured now | LanceDB | root cause / verdict |
|---|---|---|---|
| import 10k Markdown records | 10.8-13.4 s | **no change** | canonical `.md` writes (atomic tmp+rename), not the index |
| cold first query after open | 438 ms (388-1146 ms per shard) | **15 ms** | on-demand index **rebuild**, not JSON parse (parse = 46 ms) |
| warm search p95 (in-scope shard) | 11.6 ms (p50 5.7) | **3.9 ms** (p50 3.2) | JS scoring + MMR + per-hit file reads; native BM25 is flat |
| on-disk index | 21.8 MB (47x body, 3.0x md) | **2.55 MB** (5.8x body) | JSON postings with `docIdx` arrays; gzip shrinks the JSON to 1.02 MB (21.3x) |
| answer-set recall in LanceDB top-10 | — | 0.14; ~6.2/10 inside top-200 | native BM25 ranks differently: composite weights + synonyms live in JS |
| semantic recall (S8 P@1 0.225, S11 0.333) | — | only with embeddings | out of scope without breaking "no embedding model" |

Two of those wins (cold start, index size) are available **without** LanceDB, for
one or two days of work; the warm-latency floor and cheap single-record writes are
the genuinely LanceDB-shaped gains. The proposal is therefore staged:

- **P0 (no new dependency, 2-3 days)** — fix the import write path, stop rebuilding
  the index on the first query after an import, and gzip the JSON index. This is
  where most of the user-visible pain actually is (438 ms cold start, 21.8 MB of
  derived files).
- **P1/P2 (optional package, 2-3 weeks)** — ship `@harnmem/lancedb` as an opt-in
  backend: LanceDB supplies filtered candidates and stores the derived payload; all
  ranking (BM25F parity, links diffusion, MMR, budget, abstain) stays in JS. Default
  path and zero-dependency rule untouched. The open engineering problem is candidate
  parity: native BM25 top-10 overlaps the JS answer set only 0.14, so the design must
  run the same query normalization (tokenize + synonyms) and widen the candidate
  window until evals pass.
- **P3 (research, opt-in)** — hybrid semantic recall via LanceDB's embedding
  adapters. This is the only path to S8/S11, and it deliberately crosses the
  "no embedding model/service" decision, so it needs an explicit owner decision.

Cost of the optional path: ~390 MB of native binary on win32-x64, one native
dependency, a new package to release, and a second backend to keep green in evals.
No network, no server, no change to the Markdown SSOT.

## 2. Method

- Corpus: `evals/corpora/S9_longtail` — 10,000 memories, 200 queries, frozen clock
  (`now = 2026-10-20T00:00:00Z`), generated deterministically by
  `evals/gen/generate.mjs`. Canonical store at 10k: 10,005 `.md` files, 7,269,514 B.
- Baseline: `HarnMem.open()` on a temp home, `importRecords`, then the same 200
  queries the eval harness uses (`scope: "all"`, `limit: 10`).
- LanceDB: same records mapped to one table (`schema` in `spikes/lancedb-bench/bench.mjs`);
  the **raw** query string goes to a native FTS query on a weighted `text` column
  with the `ngram` base tokenizer (2-2, lowercase). The tokenizer is not fed
  harnmem's tokens: doing that bigrams CJK twice and produced garbage terms in the
  spike's first iteration.
- Baseline queries carry a project, so the JS engine is opened once per project and
  measured against that project's shard scope; the LanceDB query is filtered to the
  same scope (`project = 'proj-x' OR scope = 'user'`).
- "Recall" below is the share of the baseline's top-10 ids found in LanceDB's top-k
  for the same query. It measures answer-set overlap, not retrieval quality: a low
  value means the rankers disagree, not that the candidate pool is empty.
- 100k rows: the S9 corpus duplicated 10x with suffixed ids (rows are unique, the
  vocabulary is not, so recall@10 is not a meaningful quality number there; it
  only shows the table keeps working).
- Numbers are single-run on a developer machine with a hot FS cache. Use them for
  relative gaps; absolute latencies will differ on CI.

## 3. Baseline: where the 10k numbers come from

### 3.1 Import is filesystem-bound, not index-bound

`importRecords` writes one Markdown file per memory (`store.writeRecordsBulk`,
tmp file + rename, concurrency 32) and does **not** build the index. 10k import
measured 10.2-13.4 s across runs (10.8 s on the last); one earlier run (11.8 s)
decomposed as:

| component | measured |
|---|---|
| 10k `atomicWriteFile` (tmp+rename+`mkdir`) | 7,973 ms |
| 10k plain `writeFile` (no rename) | 5,181 ms |
| serialization + `ensureDir` + `MEMORY.md` rebuild + audit | ~3,900 ms |

LanceDB cannot remove any of this while `.md` files remain the SSOT. Reaching the
N10 "import < 3 s" target would require changing storage granularity (one file per
record is deliberate: human-editable SSOT, per-record git diffs), or a staging
tree + bulk rename trick. A realistic P0 target is ~9 s at 10k, not 3 s.

### 3.2 The cold number is a rebuild, not a parse

The first query of each project shard after import cost 388-1146 ms (four shards,
one process; the first, coldest shard is the worst). A `rebuild()` of the whole
store took 1,835 ms and produced the 21.8 MB index; a 10k store with everything in
one shard measured 1,924 ms cold and p50 9.3 ms warm afterwards. Re-opening an
engine **with a valid index** took 57.5 ms, of which `JSON.parse` of 21.8 MB was
45.6 ms. So the cold cost is `readShard` (every `.md` read + frontmatter parse +
tokenize) followed by `JSON.stringify` + write of the new index — i.e. the
`IndexManager.get()` fallback when the index is missing or stale, not parsing.

This matters twice: ROADMAP item 2 currently attributes the first-query cost to
"JSON parse", and any LanceDB proposal that keeps the same invalidate-on-import
behaviour would still pay sync/rebuild costs.

### 3.3 Warm latency is JS work, not lookup

CPU profile of 300 warm searches (self time): `jaccard` 217 ms, `retrieval.search`
187 ms, retrieval closures 291 ms total, `parseYamlSubset` 82 ms, `ShardIndex.score`
76 ms, `buildCandidate` 61 ms, `setOf` 57 ms, `isEligible` 44 ms, `GC` 32 ms,
`ReadFileJob` 24 ms. The postings lookup itself is small; the cost is per-candidate
`Set` allocation (MMR), scoring across all 10k docs per query, and one `readRecord`
per hit for the snippet.

### 3.4 The index is fat because postings are JSON

21.8 MB for 10k docs = 47x the body text (461 KB) and 3.0x the canonical `.md`
bytes. `ShardIndex.toJson` stores postings as JSON with `docIdx` arrays plus docs
metadata. Gzip compresses the whole index 21.3x (21.77 MB -> 1.02 MB); gzip itself
measured 180 ms and inflate 15 ms on this machine. Typed-array postings would land
between the two.

## 4. LanceDB capability audit (0.42.1)

Package and platform:

- `@lancedb/lancedb` 0.42.1, Apache-2.0, `engines: node >= 22`. Main deps:
  `@opentelemetry/api`, `reflect-metadata`. Peer dep `apache-arrow >=15 <22`
  (required). Optional per-platform binary packages; win32-x64 `.node` is 387.6 MB,
  the installed `node_modules/@lancedb` directory 389.5 MB.
- Native napi binding (not WASM). Bun is documented via FFI, Deno unsupported;
  every harnmem harness runs Node 22+, so `engines` matches.
- Embedding integration is optional and lazy: `embedding/openai` (needs the `openai`
  SDK + key) and `embedding/transformers` (needs `@huggingface/transformers`, default
  `Xenova/all-MiniLM-L6-v2`). Both are optional deps; base install stays at ~390 MB.

Storage and indexing:

- Lance columnar format with an MVCC manifest: every write creates a new version,
  `listVersions()` returns version + metadata, `checkout(v)` reads an old version,
  `checkoutLatest()` returns. `checkout()` is an in-place operation on the handle
  and requires an explicit version (calling it without an argument throws
  `Failed to convert napi value Undefined into rust type i64`).
- FTS is Lance's native inverted index (`Index.fts(...)`); the old Tantivy-based
  stack is gone. Base tokenizers advertised by the types: `simple`, `whitespace`,
  `raw`, `ngram`, `code`, `icu`, `icu/split`, `jieba/*`, `lindera/*`. Options:
  `stem`, `lowerCase`, `asciiFolding`, `removeStopWords`, `customStopWords`,
  `maxTokenLength`, `withPosition`, and ngram parameters.
- Query DSL (Node bindings): `MatchQuery` (boost, fuzziness, operator),
  `PhraseQuery`, `BoostQuery`, `MultiMatchQuery(query, columns, {boosts, operator})`,
  `BooleanQuery`. `MultiMatchQuery` with per-column `boosts` is the practical BM25F
  approximation; it requires an FTS index per searched column.
- Hybrid: `VectorQuery.rerank(Reranker)`; built-in `RRFReranker.create(k)` and a
  custom `Reranker` interface (`rerankHybrid(query, vecResults, ftsResults)`), which
  is a clean hook if harnmem ever wants to score fused candidates itself.
- Scalar filters: `where()` with SQL predicates is pushed into the scan (prefilter);
  filters can be combined with FTS or vector search and run before top-k truncation.
- Writes: `add`, `mergeInsert("id").whenMatchedUpdateAll().whenNotMatchedInsertAll()`
  (upsert), `delete(sql)`, `update`. Maintenance: `optimize({compactionOptions,
  cleanupOlderThan, deleteUnverified})` compacts fragments, rebuilds indexes and drops
  old versions. `listVersions/checkout/restore/tags/branches` exist at the table level.
- Concurrency: optimistic commits with internal retry. Two independent Node processes
  inserting concurrently (80 batches of 5 rows each, 800 rows total) finished with
  zero errors and both saw the full table; there is no cross-table transaction.

Limits that matter to harnmem:

- One FTS index per column; no single "BM25F over fields" API. Multi-column scoring
  means MultiMatch + per-column indexes (storage cost) or a pre-weighted `text`
  column (what the spike did).
- No built-in abstain/no-match threshold: a query always returns `limit` rows ranked
  by score; harnmem's abstain guard must stay in JS.
- Cost knobs (k1/b) of the native BM25 are not exposed in the Node API, so scores
  are not directly comparable with `bm25fScore()`; the composite score needs a
  normalization/calibration step or the JS re-rank path below.
- `checkout` is stateful on the handle; concurrent readers of different versions need
  separate handles. Version directories grow with every write and need periodic
  `optimize(cleanupOlderThan)`.

## 5. Spike results

Numbers below come from `spikes/lancedb-bench/bench.mjs` on the S9 corpus (10k
memories, four project shards + user, 200 queries) unless stated otherwise. The
baseline opens one engine per project and measures that project's shard scope;
LanceDB runs one table filtered to the same scope.

### 5.1 10k, same corpus and queries

| metric | pure-JS index | LanceDB |
|---|---|---|
| import | 10,759.6 ms (10.2-13.4 s across runs) | — (index build only) |
| ingest | index rebuild 1,835 ms | 290 ms upsert + 198 ms FTS build |
| on-disk index | 21,769,398 B (47.2x body, 3.0x `.md`; gzip 1,024,319 B) | 2,554,616 B (5.8x body) |
| open + first query | 438 ms worst shard (388-1,146 ms per shard; 1,924 ms single-shard 10k) | 0.7 ms open, 14.9 ms first query |
| warm p50 / p95 | 5.74 / 11.64 ms | 3.20 / 3.90 ms |
| + `where status='active'` p95 | — | 5.39 ms |
| + `where scope='user'` p95 | — | 4.02 ms |
| baseline top-10 found in LanceDB top-k | — | k=10: 0.14; k=50: 0.24; 6.2/10 inside k=200 |
| RSS | — | 432 MB (heap 207) |

The cold asymmetry is expected: one engine per project means each project builds
only its ~2.5k-doc shard, yet the first shard still costs 388-1,146 ms; a
single-shard 10k store takes 1.9 s.

### 5.2 100k rows (S9 duplicated 10x)

| metric | pure-JS index | LanceDB |
|---|---|---|
| import | 110,109.9 ms | — |
| ingest | first-query rebuild 3,588 ms | 2,475 ms upsert + 661 ms FTS |
| on-disk index | 218,355,835 B (47.3x body) | 24,068,408 B |
| open + first query | — | 0.6 / 17.0 ms |
| warm p50 / p95 | 20.4 / 54.3 ms | 6.05 / 6.96 ms |
| + `where status` / `where scope` p95 | — | 8.35 / 10.29 ms |
| recall@10 | — | 0.96 (duplicated docs; not meaningful) |
| RSS | — | 961 MB (heap 137) |

Two caveats on 5.2: the corpus is ten identical copies, so overlap numbers are
inflated and uninformative; and the JS warm numbers were paid after the 3.6 s
rebuild, so they are optimistic. Use 5.1 for like-for-like comparisons.

### 5.3 Candidate parity is the hard part

The row that decides the design is the recall one. Against the JS ranker's answer
set, native BM25 finds only 1.4 of 10 ids in its own top-10, and ~6.2/10 inside
top-200 (positions scattered 0-197). This is not a bug: the JS top-10 is ordered by
composite score (importance, confidence, recency, links, synonyms), so a lexically
mediocre but important memory sits near rank 100 in BM25 while ranking top-10 in JS.
Part of the first iteration's regression was a pipeline bug too — the query was
bigrammed twice (harnmem `tokenize()` plus the ngram 2-2 tokenizer) and synonym
expansion was never applied. Both must be fixed before parity can be judged:

- pass the raw query and let the ngram tokenizer bigram CJK once, or pass tokens
  with a plain whitespace tokenizer — never both;
- apply the same synonym expansion before the native query as `queryPlan()` does
  for the JS path;
- choose the candidate window from evidence (200 is not enough; 500-2,000 fit a
  JS re-rank cost test) and make "baseline answer set inside the window" an eval
  metric with a >= 0.95 target.

### 5.4 Write path (500-row table, validated in the spike script)

| operation | measured |
|---|---|
| `mergeInsert("id")` 100 rows | 27.2 ms, 1 attempt, immediately searchable |
| `delete("id IN (50 ids)")` | 17.5 ms, deleted ids gone from search |
| `optimize()` | 98.2 ms |
| `checkout(prev version)` | 0.6 ms to switch, 450 rows read from that version |
| table dir after 8 versions | 639 KB |

On a 10k table a 100-row merge measured 56.6 ms. Directory growth is real: a table
that saw ~177 versions + 800 appended rows grew 1.79 MB -> 10.0 MB before cleanup.

### 5.5 CJK tokenizer probe (3 Chinese docs, query `记忆系统`)

| base tokenizer | hits |
|---|---|
| `simple` | **0** — a whole Han run is one token (matches the design doc's FTS5 finding) |
| `ngram` 2-2 | 1 |
| `icu` | 1 |

`ngram` 2-2 is the right default for harnmem: it reproduces the bigram stream the
JS tokenizer produces, is language-agnostic and needs no dictionary.

`MultiMatchQuery` with `boosts: [3, 1]` over separate `title`/`description` FTS
indexes was probed and works (only the expected doc matched), confirming that field
weights can be expressed without a concatenated text column — at the cost of one
index per field.

## 6. Where it helps, and where it does not

**Helps, measurably:** warm latency at 10k (p50/p95 5.74/11.64 -> 3.20/3.90 ms)
and at 100k (20.4/54.3 -> 6.05/6.96 ms); index size (2.55 MB vs 21.8 MB at 10k,
24.1 MB vs 218 MB at 100k); cold first query (15 ms vs 438 ms, though 58 ms is
reachable in JS); single-record incremental writes (27 ms per 100-row upsert, 18 ms
per 50-row delete, vs rewriting an index); filters inside the scan (5.4/4.0 ms p95
for status/scope); a versioned derived index that can be inspected/time-travelled;
an upgrade path to vectors without a second engine.

**Does not help:** import time (Markdown writes); semantic recall (no embeddings =
no semantic gain; S8/S11 stay where they are); ranking parity (BM25F field weights,
links diffusion, MMR, budget, abstain stay in JS); the zero-dependency rule (this
becomes an optional package); human-editability of the index (binary, but derived
and rebuildable — same status as the JSON index secretly has today).

**Honest reading of the warm win:** 11.6 -> 3.9 ms p95 is real, but it is native
*ranking only*. And the candidate set is not parity: the JS top-10 overlaps the
BM25 top-10 by 0.14, and only ~62 % of it arrives within top-200. Keeping harnmem's
composite score therefore requires (a) identical query preparation (tokenize +
synonyms) and (b) a wider candidate window plus JS re-rank, whose cost is not yet
measured end-to-end. 3.9 ms is the floor of the win, not the delivered plan; the P1
acceptance criteria in section 8 carry the parity gate for that reason.

## 7. Proposed integration design

### 7.1 Package boundary

New optional package `packages/lancedb/` -> `@harnmem/lancedb`, versioned with the
other packages in the release PR. Rules:

- `@harnmem/core` and `@harnmem/cli` keep **zero runtime dependencies**: no static
  import of LanceDB anywhere in core.
- The backend is loaded lazily:
  `const { createLanceBackend } = await import("@harnmem/lancedb")` inside a
  `try/catch`; on any failure (missing module, native load error, schema mismatch,
  corrupt dir) log once and fall back to the JSON backend.
- The LanceDB directory lives under `~/.harnmem/index/lancedb/` (already ignored by
  backup/doctor paths because `index/` is derived), and deleting it must be a safe
  recovery operation (`harnmem index rebuild`).

### 7.2 The seam in core

Keep ranking exactly where it is. Extract a `CandidateSource` behind
`IndexManager`, used only when present:

```ts
// indexer.ts
export interface Candidate {
  id: string;
  shard: string;
  doc: DocMeta;       // links, importance, confidence, times, status...
  raw: number;        // lexical score, normalized later by the ranker
}
export interface CandidateSource {
  candidates(shard: ShardRef, terms: string[], opts: { limit: number; now: number }): Promise<Candidate[]>;
  invalidate(shard?: ShardRef): void;
  sync?(shard?: ShardRef): Promise<void>;
  close?(): Promise<void>;
}
```

`IndexManager` gains `candidateSource?: CandidateSource`. In `Retriever.search`
(`retrieval.ts:280-301`) the per-shard call becomes:

```ts
const candidates = source
  ? await source.candidates(shard, terms, { limit: 200, now })
  : index.score(terms, docIdx, bm25); // existing path
```

Everything downstream — eligibility filters, composite score, budget trimming,
MMR, link diffusion, abstain — is untouched. The JS path stays the reference
implementation and the default; the LanceDB path is the candidate generator plus
payload store, so a regression is always attributable to one branch.

Open design question for the PR: whether the JS re-rank keeps `raw` native BM25
(cheap, needs recalibration of `lex` weights) or requires stored term frequencies
for exact BM25F parity (more storage, no recalibration). The evals decide: run
`--ablations` on both backends and compare S1-S12; if P@1 drifts outside noise,
switch that shard/field combination to the exact path.

### 7.3 Table shape

One table per home (`memories`), one row per memory, `shard` as a column:

| column | type | purpose |
|---|---|---|
| `id` | string (PK for `mergeInsert`) | record id |
| `shard`, `scope`, `project`, `type`, `category`, `status` | string | filters + routing |
| `title`, `description`, `body` (or `text`) | string | FTS; `body` truncated (e.g. 8 KB) — snippets only |
| `importance`, `confidence`, `pinned` | float/bool | composite score |
| `created`, `updated`, `valid_from`, `valid_to`, `last_used`, `used_count` | int64/int32 | bi-temporal + recency/decay |
| `links`, `supersedes`, `entities`, `tags` | list\<string\> | graph + synonyms |
| `content_hash` | string | cheap change detection |
| `vector` | float32[] (nullable, P3) | semantic recall |

Indexes: FTS on `title` (+`description`, `body` via MultiMatch with boosts 3/2/1)
using `ngram` 2-2 and lowercase; scalar indexes on `shard`, `status`, `project`,
`valid_to`; optional vector index in P3.

Explicit Arrow schema, not row inference: empty list columns (`links: []`) are the
common case and cannot be inferred from row 0 (this bit the spike before it used a
schema).

### 7.4 Sync protocol

- Full build: `harnmem index rebuild --backend lancedb` reads all shards from
  `.md` and creates the table (~0.3 s per 10k rows plus 0.2 s FTS).
- Incremental: after `write`/`forget`/`supersede`/`consolidate`, compute the
  changed ids, `mergeInsert` updates/inserts in batches of 100-500, `delete` ids of
  removed records. A 100-row batch costs ~27-57 ms; debounce background syncs.
- Seq tracking: keep a small `meta` row/file with `{shard: seq}` so a search can
  detect "store ahead of index" and sync before serving (same guarantee as today's
  `IndexManager.get` seq check).
- Schema/version gate: `HARNMEM_LANCE_SCHEMA = 1`; mismatch means drop the table and
  rebuild from `.md`. Never migrate in place in v1.
- Maintenance: `optimize({cleanupOlderThan: 7 days})` after N writes or on a timer
  hook; expose `harnmem index vacuum`.
- Locking: a per-home lock file around sync/mutations (same lock the store uses),
  plus a retry loop for commit conflicts; the spike showed retries work, but the
  lock keeps two harness processes from doing the same work.

### 7.5 Query path

1. `tokenize(query)` in JS (unchanged; this is the parity anchor for CJK bigrams).
2. Build the SQL filter from eligibility (`status='active'`, `scope`, `project`,
   `valid_from <= now`, `valid_to = 0 OR valid_to > now`).
3. `table.search(terms.join(" "))` or `MultiMatchQuery(...)` with `.where(sql).limit(200)`.
4. Map rows to `Candidate`, run the existing composite score + MMR + budget in JS.
5. Abstain/threshold logic unchanged; the backend never invents results.

Fallbacks: no FTS index yet -> trigger `sync()` first; native error -> JS backend.

### 7.6 Config, CLI, evals, CI

- Config: `index.backend = "js" | "lancedb"`, env `HARNMEM_INDEX_BACKEND`,
  `harnmem index --backend`, `harnmem doctor` shows backend + table version + row count.
- Evals: `evals/run.mjs` already drives the engine through `HARNMEM_*`; add a
  backend matrix run. Gates keep the same thresholds; `index_overhead` is reported
  per backend (LanceDB: 3.9x body at 10k, still above the 0.6x advisory threshold,
  so the gate needs a per-backend expectation or a new threshold — decide, don't
  silently loosen).
- CI: required jobs stay on the default backend. Add one **non-required** Linux job
  that installs the optional package (cached pnpm store), runs S1/S3/S9 with
  `--queries-cap` and compares recall/latency against the JS baseline artifact.
  Windows native install is exercised by the package's own smoke test, not the
  required matrix, to keep PR latency low (390 MB download).

## 8. Phased plan

### P0 - cheap wins, no new dependency (2-3 days)

1. **Import write path**: for new files skip tmp+rename (`writeFile` with `wx`,
   fall back to tmp+rename when the file exists), batch `mkdir` per shard, drop the
   per-record `ensureDir`. Acceptance: 10k import <= 9 s (from ~10.8 s; the older
   11.8 s profile decomposed 7,973 ms content + 5,181 ms filesystem + ~3,900 ms
   remaining); document that 3 s is not reachable without changing SSOT granularity.
2. **First query after import**: after `writeRecordsBulk`, build the index in-process
   once (it takes ~0.2 s for 10k since docs are already parsed) or append to the
   in-memory postings before persisting. Acceptance: cold first query <= 100 ms
   (from 438 ms worst shard / 1.9 s single-shard), no query-time rebuild in the eval
   logs.
3. **Index size (interim)**: gzip the JSON index files (read fallback for plain
   files, version bump). Acceptance: 10k index <= 1.5 MB (measured 1.02 MB gzip),
   cold open <= 80 ms, all gates green. Alternative if gzip is rejected: typed-array
   postings (`term dictionary + Int32Array pairs` + doc table), ~3-5 MB, ~1-2 ms warm.
4. Correct ROADMAP item 2's attribution (rebuild, not parse) and re-baseline the
   advisory gates against P0.

P0 is the recommendation even if LanceDB is not adopted: it addresses the worst
user-visible pain (first query after import, disk footprint) with no dependency.

### P1 - LanceDB backend, storage + candidate retrieval (5-8 days)

- Scaffold `packages/lancedb` (deps: `@lancedb/lancedb@0.42.x`,
  `apache-arrow@^21`), `CandidateSource` seam in core, config/fallback wiring,
  `harnmem index rebuild --backend lancedb`, `doctor` output.
- Sync from `.md`, explicit Arrow schema, schema gate, ngram FTS index.
- Run evals with both backends; S1-S12 + `--ablations` A0-A5 must pass; compare
  recall@10 and P@1 per suite.
  Acceptance at 10k: warm p95 <= 6 ms, cold first query <= 40 ms, index dir <= 2 MB,
  import within 5 % of P0, all gates green on both backends, **candidate parity:
  >= 95 % of the JS top-10 present in the backend candidates, with the window and
  synonym expansion set from evals** (200 was insufficient: 62 %), and `S9`
  recall@10 >= 0.99 end-to-end.
- Deliverable: feature flag default off; PR squash-merges with the spike and this
  report as docs.

### P2 - incremental writes, vacuum, time travel (4-6 days)

- Write-through after `write`/`forget`/`supersede`/`consolidate`; background
  debounce; per-home lock; commit retry.
- `optimize({cleanupOlderThan})` + `harnmem index vacuum`; version retention policy.
- Bi-temporal correctness: as-of queries use `valid_from/valid_to` and match the JS
  backend's golden outputs (shared test table).
- Migration/repair: `index rebuild`, corrupt-dir recovery, fallback tests.
  Acceptance: 100 sequential writes keep p95 <= 8 ms; restart mid-write recovers;
  two-process write test passes; table dir growth bounded (< 2x steady state).

### P3 - hybrid semantic recall, opt-in research (1-2 weeks)

- Embedding adapter choice: `embedding/openai` (key, network) vs
  `embedding/transformers` (model download 30-100 MB, CPU ~5-20 ms/query for
  MiniLM). Both are LanceDB-native, both cross the "no embedding model/service"
  decision.
- Hybrid via `RRFReranker` or a custom `Reranker` that calls the existing composite
  score; abstain guard stays in JS.
- Success criterion: S8 P@1 and S11 P@1 improve materially (baseline 0.225 / 0.333)
  with no regression on S1-S7/S9; otherwise stop after the experiment.

## 9. Alternatives compared

| option | warm p95 (10k) | index size | cold first query | new deps | effort | incremental writes |
|---|---|---|---|---|---|---|
| A. status quo | 11.6 ms | 21.8 MB (47x body) | 438 ms | 0 | 0 | per-file, index invalidate |
| B. gzip JSON | 11.6 ms | 1.02 MB | 438 ms (rebuild unchanged) | 0 | 1 day | per-file |
| C. typed-array postings | ~1-2 ms (est.) | ~3-5 MB | ~50-100 ms | 0 | 3-5 days | per-file |
| D. LanceDB (this plan) | 3.9 native / JS rerank not yet measured | 2.55 MB | 15 ms | 390 MB optional | 2-3 weeks | mergeInsert/delete |
| E. SQLite FTS5 + sqlite-vec | ~1.2 ms (FTS5), CJK needs pre-tokenized text | small | fast | ~10-20 MB | 1-2 weeks | row upsert |
| F. LanceDB ranking only (no JS) | 3.9 ms | 2.55 MB | 15 ms | 390 MB | 1 week | yes, but loses eligibility/MMR parity |

Why D over B/C when B/C are cheaper: warm latency floor, cheap single-record writes,
filtered scans, versioning and a vector path. Why not D only: B/C cover the cold and
size pain for a fraction of the cost; the repo's zero-dependency identity is a real
asset, and D must stay optional. Why not E: SQLite's CJK story needs a pre-tokenized
column (same trick), FTS5 can't express BM25F field weights either, and a second
native dependency with its own ABI matrix buys less than LanceDB's versioned columnar
store if the vector path is wanted later.

## 10. Risks and mitigations

| risk | mitigation |
|---|---|
| native binary size / install friction (~390 MB) | optional package, lazy import, `doctor` hint; default backend never installs it |
| platform/ABI drift (win/linux/mac, Node 22/24/26, Electron-embedded runtimes) | `engines: node>=22` matches; optional CI smoke job; runtime `try/catch` fallback |
| commit conflicts from concurrent harnesses | per-home lock + retry loop; tested two-process writes |
| version directory growth | `optimize({cleanupOlderThan})` on write-count/time; `index vacuum` |
| schema evolution | `HARNMEM_LANCE_SCHEMA` + drop/rebuild; never in-place migration in v1 |
| determinism of candidate cut at limit=200 | final ordering stays `score desc, id asc` in JS; tie-boundary drift checked by evals |
| gate recalibration (index_overhead 47x -> 3.9x body) | per-backend baseline artifact + explicit threshold decision, not silent loosening |
| fallback masking regressions | fallback logs `backend=js reason=...` once; eval runs assert the backend actually used |
| privacy | nothing leaves disk; embeddings (P3) are the only networked path |

## 11. Open questions for the owner

1. If P0 + gzip reaches cold <= 80 ms and 1.0 MB at 10k, is the warm floor
   (11.6 -> 3.9 ms p95 native, plus an unmeasured JS re-rank) alone worth a 390 MB
   optional dependency and a second backend in evals? The honest answer may be
   "not yet".
2. Candidate-window semantics: is "native BM25 top-K (K from evals), then JS
   composite re-rank" acceptable, or must the lexical component stay exact BM25F
   (requires storing term frequencies, ~+1-2 MB at 10k)?
3. Is semantic recall (S8/S11) in v0.2 scope, i.e. is an opt-in embedding model/key
   allowed at all? If no, P3 is dead and LanceDB's main long-term argument shrinks.
4. Gate policy: one threshold set for both backends, or per-backend baselines with
   identical *semantics* (recall/P@1) and separate performance thresholds?
5. Release sequencing: does `@harnmem/lancedb` ship with the same version as core
   (0.x) and follow the same release PR, or is it a separate 0.1.0 with its own
   cadence?

## 12. Appendix - reproduction

```powershell
# repo root
pnpm install --frozen-lockfile
pnpm -r build
node evals/gen/generate.mjs

cd spikes/lancedb-bench
npm install                       # @lancedb/lancedb 0.42.1 (~390 MB), apache-arrow
node bench.mjs                    # 10k: baseline vs LanceDB
node bench.mjs --dup 10           # 100k duplicate rows
node bench.mjs --write-path       # mergeInsert/delete/optimize/checkout
node bench.mjs --cjk              # tokenizer probe
```

The numbers quoted here are recorded in `spikes/lancedb-bench/README.md`; the JSON
printed by each run is not committed (it embeds absolute temp paths). Baseline
micro-benchmarks (import write path, gzip ratio, CPU profile) were one-off scripts in
a temp directory and are described here with their numbers rather than committed;
re-derive them with `node --cpu-prof` on `spikes/core-bench/bench.mjs` if needed.

Caveat: all numbers are from one Windows machine; CI numbers (Linux, container FS)
will differ, especially import (filesystem) and native binary cold open.
