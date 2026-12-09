// Spike: LanceDB vs the pure-JS index for harnmem at 10k and ~100k memories.
//
// Purpose: answer "does LanceDB actually fix the 10k numbers?" with measurements,
// not vendor docs. Companion report: docs/research/lancedb.md.
//
// Prereqs:
//   pnpm -r build                                # baseline engine under test
//   node evals/gen/generate.mjs                  # optional: real S9 corpus
//   cd spikes/lancedb-bench && npm install       # @lancedb/lancedb + apache-arrow
//
// Run:
//   node spikes/lancedb-bench/bench.mjs              # 10k, S9 corpus if present else synthetic
//   node spikes/lancedb-bench/bench.mjs --dup 10     # ~100k rows (10x duplicated corpus)
//   node spikes/lancedb-bench/bench.mjs --write-path # mergeInsert/delete/optimize/version checks
//   node spikes/lancedb-bench/bench.mjs --cjk        # tokenizer probe
//   node spikes/lancedb-bench/bench.mjs --keep       # keep temp db dirs
//
// Output: one JSON object per section on stdout. Numbers are machine-specific
// (Windows 11 / NTFS / Node 26.12.1 in the report); compare relative gaps only.
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const args = new Set(process.argv.slice(2));
const dupArg = [...args].find((a) => a === "--dup" || a.startsWith("--dup="));
const dup = (() => {
  if (!dupArg) return 1;
  if (dupArg.includes("=")) return Number(dupArg.split("=")[1]) || 1;
  const i = process.argv.indexOf("--dup");
  return Number(process.argv[i + 1] ?? 1) || 1;
})();
const corpusDir = join(repo, "evals", "corpora", "S9_longtail");
const keep = args.has("--keep");

const { connect, Index } = await import("@lancedb/lancedb");
const arrow = await import("apache-arrow");
const core = await import(pathToFileURL(join(repo, "packages", "core", "dist", "index.js")).href);

// Explicit Arrow schema: row-0 inference cannot type empty list columns
// (`links: []`), which is exactly what most harnmem records look like.
const arrowSchema = () => new arrow.Schema([
  new arrow.Field("id", new arrow.Utf8(), false),
  new arrow.Field("shard", new arrow.Utf8(), false),
  new arrow.Field("type", new arrow.Utf8(), true),
  new arrow.Field("category", new arrow.Utf8(), true),
  new arrow.Field("scope", new arrow.Utf8(), true),
  new arrow.Field("project", new arrow.Utf8(), true),
  new arrow.Field("status", new arrow.Utf8(), true),
  new arrow.Field("title", new arrow.Utf8(), true),
  new arrow.Field("description", new arrow.Utf8(), true),
  new arrow.Field("snippet", new arrow.Utf8(), true),
  new arrow.Field("importance", new arrow.Float64(), true),
  new arrow.Field("confidence", new arrow.Float64(), true),
  new arrow.Field("pinned", new arrow.Bool(), true),
  new arrow.Field("created", new arrow.Int64(), true),
  new arrow.Field("updated", new arrow.Int64(), true),
  new arrow.Field("valid_from", new arrow.Int64(), true),
  new arrow.Field("valid_to", new arrow.Int64(), true),
  new arrow.Field("last_used", new arrow.Int64(), true),
  new arrow.Field("used_count", new arrow.Int32(), true),
  new arrow.Field("links", new arrow.List(new arrow.Field("item", new arrow.Utf8())), true),
  new arrow.Field("supersedes", new arrow.List(new arrow.Field("item", new arrow.Utf8())), true),
  new arrow.Field("entities", new arrow.List(new arrow.Field("item", new arrow.Utf8())), true),
  new arrow.Field("tags", new arrow.List(new arrow.Field("item", new arrow.Utf8())), true),
  new arrow.Field("content_hash", new arrow.Utf8(), true),
  new arrow.Field("text", new arrow.Utf8(), true),
]);

// harnmem's own tokenizer, deep-imported from dist: the query fed to LanceDB must
// be the same bigram stream the JS index scores, otherwise recall drops for CJK.
let tokenizeQuery = (q) => q;
try {
  const text = await import(pathToFileURL(join(repo, "packages", "core", "dist", "text.js")).href);
  tokenizeQuery = (q) => [...new Set(text.tokenize(q))].slice(0, 24).join(" ");
} catch { /* synthetic fallback */ }

const readJsonl = (p) =>
  readFileSync(p, "utf8").split("\n").map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
const bytesOf = async (dir) => {
  let total = 0;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    total += e.isDirectory() ? await bytesOf(p) : (await stat(p)).size;
  }
  return total;
};
const pct = (arr, p) => [...arr].sort((a, b) => a - b)[Math.min(arr.length - 1, Math.floor((p / 100) * arr.length))];
const ms = (f) => { const t = performance.now(); return Promise.resolve(f()).then((v) => [performance.now() - t, v]); };
const round = (n) => Math.round(n * 100) / 100;

// ---------------------------------------------------------------- corpus
function loadCorpus() {
  try {
    const memories = readJsonl(join(corpusDir, "memories.jsonl"));
    const queryMeta = readJsonl(join(corpusDir, "queries.jsonl"));
    const queries = queryMeta.map((q) => q.query ?? q.text).filter(Boolean);
    return { memories, queries, queryMeta, source: "evals/corpora/S9_longtail" };
  } catch {
    // Deterministic fallback so the spike runs without the generated corpora.
    let seed = 20261020;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const en = "deploy rollback cache latency budget schema index token query memory shard rank".split(" ");
    const zh = "记忆 检索 索引 部署 回滚 缓存 延迟 预算 模式 令牌 查询 分片 排序".split(" ");
    const word = () => (rnd() < 0.5 ? en : zh)[Math.floor(rnd() * (rnd() < 0.5 ? en.length : zh.length))];
    const memories = Array.from({ length: 10000 }, (_, i) => {
      const created = 1735257600000 + i * 3600_000;
      return {
        id: `mem_fallback_${i}`, type: ["decision", "lesson", "project", "reference"][i % 4],
        category: "decision", scope: i % 5 === 0 ? "user" : "project",
        project: i % 5 === 0 ? null : `proj-${i % 4}`,
        title: `${word()} ${word()} ${word()} ${word()}`,
        description: Array.from({ length: 8 }, word).join(" "),
        content: Array.from({ length: 40 }, word).join(" ") + ` doc${i}`,
        tags: [word()], entities: [word()], importance: 3 + (i % 8), confidence: 0.6 + (i % 4) * 0.1,
        created, updated: created, valid_from: created, valid_to: null, links: [], supersedes: [],
      };
    });
    return { memories, queries, queryMeta: queries.map((q) => ({ query: q, project: null })), source: "fallback-lcg" };
  }
}

// ---------------------------------------------------------------- schema
function shardIdOf(project) {
  // Same spirit as the real store: fnv-1a 64-bit hex prefix.
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < project.length; i++) {
    h ^= BigInt(project.charCodeAt(i));
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `harnmem-${h.toString(16).padStart(16, "0").slice(0, 12)}`;
}

function toRow(m) {
  const created = m.created ?? m.updated ?? 0;
  const updated = m.updated ?? created;
  // Weighted text column: title x3, description x2, then tags/entities/body.
  const text = [
    m.title, m.title, m.title,
    m.description ?? "", m.description ?? "",
    (m.tags ?? []).join(" "), (m.entities ?? []).join(" "),
    (m.content ?? "").slice(0, 8000),
  ].join("\n").slice(0, 32000);
  return {
    id: m.id, shard: m.scope === "user" ? "user" : m.project ? shardIdOf(m.project) : "global",
    type: m.type, category: m.category ?? "decision", scope: m.scope,
    project: m.project ?? "", status: m.status ?? "active",
    title: m.title ?? "", description: m.description ?? "",
    snippet: (m.content ?? "").slice(0, 400), importance: m.importance ?? 6,
    confidence: m.confidence ?? 0.9, pinned: !!m.pinned,
    created, updated, valid_from: m.valid_from ?? created, valid_to: m.valid_to ?? 0,
    last_used: m.last_used ?? 0, used_count: m.used_count ?? 0,
    links: m.links ?? [], supersedes: m.supersedes ?? [], entities: m.entities ?? [],
    tags: m.tags ?? [], content_hash: String(m.content_hash ?? ""), text,
  };
}

// ---------------------------------------------------------------- baseline
// Queries carry their project; the JS backend opens one engine per project so
// each search sees the same scope a real session would (user + current project).
async function baseline(memories, queries, queryMeta) {
  const home = await mkdtemp(join(tmpdir(), "harnmem-base-"));
  const open = (project) => core.HarnMem.open({
    harness: "cli", cwd: repo, home, project: project ?? "proj-alpha", autoExtract: false, now: () => 1792454400000,
  });
  const groups = new Map();
  queryMeta.forEach((meta, i) => {
    const key = meta.project ?? "(current)";
    if (!groups.has(key)) groups.set(key, { project: meta.project ?? null, items: [] });
    groups.get(key).items.push({ i, query: queries[i] ?? meta.query });
  });
  const firstGroup = [...groups.values()][0];
  const first = await open(firstGroup.project ?? undefined);
  const [importMs] = await ms(() =>
    first.importRecords(memories.map((m) => ({ ...m, source: { harness: "cli", ts: m.created ?? 0 } }))),
  );

  const warm = [], coldMs = [], gold = new Array(queries.length).fill(null);
  for (const group of groups.values()) {
    const engine = group.project ? await open(group.project) : first;
    const [cold, r0] = await ms(() => engine.search({ query: group.items[0].query, scope: "all", limit: 10 }));
    coldMs.push(cold);
    gold[group.items[0].i] = r0.results.map((r) => r.id);
    for (let pass = 0; pass < 3; pass++) {
      for (const item of group.items) {
        if (pass === 0 && item === group.items[0]) continue;
        const [dt, res] = await ms(() => engine.search({ query: item.query, scope: "all", limit: 10 }));
        warm.push(dt);
        gold[item.i] = res.results.map((r) => r.id);
      }
    }
    if (engine !== first) await engine.close();
  }
  const stats = await (await open(firstGroup.project ?? undefined)).stats();
  await first.close();
  await rm(home, { recursive: true, force: true });
  return {
    section: "baseline", source: null, records: memories.length, importMs: round(importMs),
    coldFirstQueryMs: round(Math.max(...coldMs)), coldQueries: coldMs.map(round),
    warmP50: round(pct(warm, 50)), warmP95: round(pct(warm, 95)),
    warmMax: round(Math.max(...warm)), indexBytes: stats.index.sizeBytes, overhead: round(stats.index.overhead), gold,
  };
}

// ---------------------------------------------------------------- lancedb
async function lancedbRun(memories, queries, gold, queryMeta) {
  const dir = await mkdtemp(join(tmpdir(), "lancedb-spike-"));
  const d = await connect(dir);
  const [addMs, table] = await ms(async () => {
    const t = await d.createTable("memories", [toRow(memories[0])], { mode: "overwrite", schema: arrowSchema() });
    await t.add(memories.slice(1).map(toRow));
    return t;
  });
  const [ftsMs] = await ms(() => table.createIndex("text", {
    config: Index.fts({ baseTokenizer: "ngram", ngramMin: 2, ngramMax: 2, lowerCase: true }),
  }));
  const dbBytes = await bytesOf(dir);
  d.close();

  // Fresh connection: the cold path a real process pays on first search.
  const [openMs, d2] = await ms(() => connect(dir));
  const t2 = await d2.openTable("memories");
  // Mirror the store's scope: user shard plus the query's project.
  const q = (qt, meta) => {
    const base = t2.search(qt);
    return meta?.project ? base.where(`project = '${meta.project}' OR scope = 'user'`) : base;
  };
  const qt0 = queries[0]; // raw query: the ngram tokenizer bigrams CJK itself
  const [coldMs] = await ms(() => q(qt0, queryMeta[0]).select(["id"]).limit(10).toArray());

  const warm = [], warmStatus = [], warmScope = [], rec10 = [], rec50 = [];
  for (let i = 0; i < queries.length; i++) {
    const qt = queries[i];
    const [dt, rows] = await ms(() => q(qt, queryMeta[i]).select(["id"]).limit(10).toArray());
    warm.push(dt);
    const ids10 = new Set(rows.map((r) => r.id));
    const ids50 = new Set((await q(qt, queryMeta[i]).select(["id"]).limit(50).toArray()).map((r) => r.id));
    const want = gold[i] ?? [];
    rec10.push(want.length ? want.filter((id) => ids10.has(id)).length / want.length : 1);
    rec50.push(want.length ? want.filter((id) => ids50.has(id)).length / want.length : 1);
    const [sMs] = await ms(() => t2.search(qt).where("status = 'active'").select(["id"]).limit(10).toArray());
    warmStatus.push(sMs);
    const [cMs] = await ms(() => t2.search(qt).where("scope = 'user'").select(["id"]).limit(10).toArray());
    warmScope.push(cMs);
  }
  const mem = process.memoryUsage();
  const out = {
    section: "lancedb", rows: memories.length,
    addMs: round(addMs), ftsIndexMs: round(ftsMs), dbBytes,
    openMs: round(openMs), coldFirstQueryMs: round(coldMs),
    warmP50: round(pct(warm, 50)), warmP95: round(pct(warm, 95)),
    p95WhereStatus: round(pct(warmStatus, 95)), p95WhereScope: round(pct(warmScope, 95)),
    recall10: round(rec10.reduce((a, b) => a + b, 0) / rec10.length),
    recall50: round(rec50.reduce((a, b) => a + b, 0) / rec50.length),
    rssMB: Math.round(mem.rss / 1048576), heapMB: Math.round(mem.heapUsed / 1048576),
  };
  d2.close();
  if (!keep) await rm(dir, { recursive: true, force: true });
  return out;
}

// ---------------------------------------------------------------- write path
async function writePath(memories) {
  const dir = await mkdtemp(join(tmpdir(), "lancedb-write-"));
  const d = await connect(dir);
  const rows = memories.slice(0, 500).map(toRow);
  const t = await d.createTable("memories", rows.slice(0, 400), { schema: arrowSchema() });
  await t.add(rows.slice(400));
  await t.createIndex("text", { config: Index.fts({ baseTokenizer: "ngram", ngramMin: 2, ngramMax: 2 }) });

  const patch = rows.slice(0, 100).map((r) => ({ ...r, updated: r.updated + 1 }));
  const [mergeMs, mergeRes] = await ms(() =>
    t.mergeInsert("id").whenMatchedUpdateAll().whenNotMatchedInsertAll().execute(patch),
  );
  const probe = tokenizeQuery(rows[0].title);
  const visible = await t.search(probe).select(["id"]).limit(5).toArray();
  const ids = rows.slice(0, 50).map((r) => `'${r.id}'`).join(",");
  const deleted = new Set(rows.slice(0, 50).map((r) => r.id));
  const [delMs] = await ms(() => t.delete(`id IN (${ids})`));
  const afterDelete = await t.search(probe).select(["id"]).limit(5).toArray();
  const [optMs] = await ms(() => t.optimize());
  const versions = await t.listVersions().catch(() => null);
  let checkout = null, checkoutError = null;
  try {
    const target = versions && versions.length > 1 ? versions[versions.length - 2].version : 1;
    const [cm, count] = await ms(async () => { await t.checkout(target); return t.countRows(); });
    checkout = { version: target, ms: round(cm), rows: count };
    await t.checkoutLatest();
  } catch (e) { checkoutError = String(e.message ?? e); }

  const out = {
    section: "write-path", rows: rows.length,
    mergeMs: round(mergeMs), mergeAttempts: mergeRes?.numAttempts ?? null,
    immediatelySearchable: visible.length > 0,
    deleteMs: round(delMs), goneAfterDelete: afterDelete.every((r) => !deleted.has(r.id)),
    optimizeMs: round(optMs), versions: versions?.length ?? null, checkout, checkoutError,
    dirBytes: await bytesOf(dir),
  };
  d.close();
  if (!keep) await rm(dir, { recursive: true, force: true });
  return out;
}

// ---------------------------------------------------------------- cjk probe
async function cjkProbe() {
  const docs = ["记忆系统里存的是用户偏好", "把索引重建放在后台任务里执行", "部署回滚需要保留上一版本"];
  const out = { section: "cjk-tokenizer", query: "记忆系统" };
  for (const base of ["simple", "ngram", "icu"]) {
    const dir = await mkdtemp(join(tmpdir(), "lancedb-cjk-"));
    const d = await connect(dir);
    const t = await d.createTable("docs", docs.map((text, i) => ({ id: i, text })));
    try {
      const config = base === "ngram"
        ? { baseTokenizer: "ngram", ngramMin: 2, ngramMax: 2 }
        : { baseTokenizer: base };
      await t.createIndex("text", { config: Index.fts(config) });
      const [qms, rows] = await ms(() => t.search(out.query).select(["id"]).limit(5).toArray());
      out[base] = { hits: rows.length, queryMs: round(qms) };
    } catch (e) { out[base] = { error: String(e.message ?? e).slice(0, 160) }; }
    d.close();
    await rm(dir, { recursive: true, force: true });
  }
  return out;
}

// ---------------------------------------------------------------- main
const corpus = loadCorpus();
if (args.has("--cjk")) {
  console.log(JSON.stringify(await cjkProbe(), null, 2));
} else if (args.has("--write-path")) {
  console.log(JSON.stringify(await writePath(corpus.memories), null, 2));
} else {
  let { memories, queries } = corpus;
  if (dup > 1) {
    memories = Array.from({ length: dup }, (_, k) => corpus.memories.map((m) => ({ ...m, id: `${m.id}~${k}` }))).flat();
    queries = corpus.queries;
  }
  const base = await baseline(memories, queries, corpus.queryMeta);
  console.log(JSON.stringify({ ...base, gold: undefined, source: corpus.source }, null, 2));
  console.log(JSON.stringify(await lancedbRun(memories, queries, base.gold, corpus.queryMeta), null, 2));
}

