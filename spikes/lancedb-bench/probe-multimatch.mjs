import { connect, Index, MultiMatchQuery } from "@lancedb/lancedb";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = await mkdtemp(join(tmpdir(), "lancedb-mm-"));
const d = await connect(dir);
const rows = [
  { id: 1, title: "记忆系统 用户偏好", description: "存储用户偏好与画像" },
  { id: 2, title: "检索 索引 分片", description: "把索引重建放在后台任务里执行" },
  { id: 3, title: "部署 回滚", description: "部署回滚需要保留上一版本" },
];
const t = await d.createTable("m", rows);
for (const col of ["title", "description"]) {
  await t.createIndex(col, { config: Index.fts({ baseTokenizer: "ngram", ngramMin: 2, ngramMax: 2 }) });
}
const q = new MultiMatchQuery("记忆系统", ["title", "description"], { boosts: [3, 1], operator: "OR" });
const rowsOut = await t.search(q).select(["id", "_score"]).limit(5).toArray();
console.log(JSON.stringify({ ok: true, rows: rowsOut }, (k, v) => (typeof v === "bigint" ? String(v) : v)));
await d.close();
await rm(dir, { recursive: true, force: true });
