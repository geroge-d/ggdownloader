// tools/test_ledger.js
// 下载记录（download-ledger.js）怎么算"这段日期下过"的检查。打包前 build.py 会跑。
//
//   node tools/test_ledger.js

const path = require("path");
const assert = require("assert");

global.self = global;
global.chrome = { storage: { local: {} } };
require(path.join(__dirname, "..", "download-ledger.js"));
const L = self.GG_LEDGER;

const base = { pageType: "tournament", status: "clicked", runId: "r1", batch: 2, from: "2026-09-05", to: "2026-09-10" };
const rec = (o) => Object.assign({}, base, o);
const covered = (list, kind) => {
  const c = L.summarize(list).find((x) => x.kind === kind);
  return c ? c.covered.map((r) => `${r.from}~${r.to}`) : [];
};
const WHOLE = ["2026-09-05~2026-09-10"];
// 同步记录只按 confirmed 推进：核对通过、而且导入完成
const confirmed = (list, kind) => {
  const c = L.summarize(list).find((x) => x.kind === kind);
  return c ? c.confirmed.map((r) => `${r.from}~${r.to}`) : [];
};
const ok = (imp) => Object.assign({ status: "ok" }, imp ? { import: imp } : {});

const cases = {
  "普通记录算下过": () => {
    assert.deepStrictEqual(covered([rec({ kind: "summary" })], "summary"), WHOLE);
  },
  "旧版分趟记录（没有 chunkOf）照旧算": () => {
    assert.deepStrictEqual(covered([rec({ kind: "history", chunk: "1", rowRange: "1-20" })], "history"), WHOLE);
  },
  "分趟没走完、也没标 chunkDone：不算": () => {
    const list = [
      rec({ kind: "history", chunk: "2", rowRange: "1-86", chunkOf: 279 }),
      rec({ kind: "history", chunk: "3", rowRange: "87-142", chunkOf: 279 }),
    ];
    assert.deepStrictEqual(covered(list, "history"), []);
  },
  "标了 chunkDone：算": () => {
    const list = [
      rec({ kind: "history", chunk: "2", rowRange: "1-86", chunkOf: 279, chunkDone: true }),
      rec({ kind: "history", chunk: "3", rowRange: "87-279", chunkOf: 279, chunkDone: true }),
    ];
    assert.deepStrictEqual(covered(list, "history"), WHOLE);
  },
  "没标 chunkDone 但各趟的行连起来是整张表（1.3.7 概要那遍下完、手牌失败）：概要算，手牌不算": () => {
    const list = [
      rec({ kind: "summary", chunk: "1", rowRange: "1-175", chunkOf: 175 }),
      rec({ kind: "history", status: "failed", chunk: "未完成" }),
    ];
    assert.deepStrictEqual(covered(list, "summary"), WHOLE);
    assert.deepStrictEqual(covered(list, "history"), []);
  },
  "同一组里有一趟浏览器下载中断：行连不起来，不算": () => {
    const list = [
      rec({ kind: "history", chunk: "1", rowRange: "1-100", chunkOf: 200 }),
      rec({ kind: "history", chunk: "2", rowRange: "101-200", chunkOf: 200, download: { state: "interrupted" } }),
    ];
    assert.deepStrictEqual(covered(list, "history"), []);
  },
  "别的批次（runId 不同）的趟不能拼进这一组": () => {
    const list = [
      rec({ kind: "history", chunk: "1", rowRange: "1-100", chunkOf: 200 }),
      rec({ kind: "history", runId: "r2", chunk: "2", rowRange: "101-200", chunkOf: 200 }),
    ];
    assert.deepStrictEqual(covered(list, "history"), []);
  },
  "点了下载但实时GTO 还没核对：算下过，不算入库": () => {
    const list = [rec({ kind: "history", clickedAtMs: 1 })];
    assert.deepStrictEqual(covered(list, "history"), WHOLE);
    assert.deepStrictEqual(confirmed(list, "history"), []);
  },
  "核对通过、还在导入：不算入库": () => {
    const list = [rec({ kind: "history", clickedAtMs: 1, verify: ok({ state: "queued" }) })];
    assert.deepStrictEqual(confirmed(list, "history"), []);
    assert.strictEqual(L.summarize(list)[0].importing, 1);
  },
  "核对通过、导入完成（或部分失败）：算入库": () => {
    assert.deepStrictEqual(confirmed([rec({ kind: "history", clickedAtMs: 1, verify: ok({ state: "done", hands: 5 }) })], "history"), WHOLE);
    assert.deepStrictEqual(confirmed([rec({ kind: "history", clickedAtMs: 1, verify: ok({ state: "partial", hands: 5 }) })], "history"), WHOLE);
  },
  "旧版实时GTO 不报导入：核对通过就算": () => {
    assert.deepStrictEqual(confirmed([rec({ kind: "history", clickedAtMs: 1, verify: ok() })], "history"), WHOLE);
  },
  "导入失败：按没下到算，要补": () => {
    const list = [rec({ kind: "history", clickedAtMs: 1, verify: ok({ state: "failed", hands: 0 }) })];
    const c = L.summarize(list)[0];
    assert.deepStrictEqual(c.confirmed, []);
    assert.deepStrictEqual(c.pending.map((r) => `${r.from}~${r.to}`), WHOLE);
    assert.strictEqual(c.importBad, 1);
  },
  "导入失败后补下载导入完成：算入库": () => {
    const list = [
      rec({ kind: "history", clickedAtMs: 1, verify: ok({ state: "failed" }) }),
      rec({ kind: "history", runId: "repair", clickedAtMs: 2, verify: ok({ state: "done" }) }),
    ];
    assert.deepStrictEqual(confirmed(list, "history"), WHOLE);
  },
  "分趟一趟导入完、另一趟还在导入：不算": () => {
    const list = [
      rec({ kind: "history", clickedAtMs: 1, chunk: "1", rowRange: "1-100", chunkOf: 200, chunkDone: true, verify: ok({ state: "done" }) }),
      rec({ kind: "history", clickedAtMs: 2, chunk: "2", rowRange: "101-200", chunkOf: 200, chunkDone: true, verify: ok({ state: "queued" }) }),
    ];
    assert.deepStrictEqual(confirmed(list, "history"), []);
  },
  "确认无数据：算入库": () => {
    assert.deepStrictEqual(confirmed([rec({ kind: "history", status: "no_data" })], "history"), WHOLE);
  },
  "新版下载按 GG 文件编号配对，文件乱序、手动下载和旧记录都不串批": () => {
    const first = "00000000-0000-0000-0000-000000000001";
    const second = "00000000-0000-0000-0000-000000000002";
    const notStarted = "00000000-0000-0000-0000-000000000003";
    const manual = "00000000-0000-0000-0000-000000000004";
    const clicks = [
      rec({ kind: "summary", clickedAtMs: 1000 }),
      rec({ kind: "summary", clickedAtMs: 2000, siteDownloadTicket: first }),
      rec({ kind: "summary", clickedAtMs: 3000, siteDownloadTicket: second }),
      rec({ kind: "history", clickedAtMs: 4000, siteDownloadTicket: notStarted }),
    ];
    const downloads = [
      { id: 20, startTime: 6000, file: `C:\\Downloads\\${second}.zip` },
      { id: 10, startTime: 7000, file: `C:\\Downloads\\${first} (1).zip` },
      { id: 30, startTime: 8000, file: `C:\\Downloads\\${manual}.zip` },
    ];
    assert.deepStrictEqual(L.attachDownloads(clicks, downloads).map((entry) => entry.download?.id),
      [30, 10, 20, undefined]);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(cases)) {
  try {
    fn();
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n     " + e.message.split("\n").join("\n     "));
  }
}
if (failed) {
  console.log(`下载记录检查：${failed} 项没通过`);
  process.exit(1);
}
console.log(`下载记录检查通过：${Object.keys(cases).length} 项`);
