// 回归检查：规则说明只关闭，真实超限才分趟；0 条且有错误时不能漏下载。
// node tools/gg-mock/reproduce-limit-error.js
//
// 运行真实 content-script.js 的下载循环、全选、弹窗处理和分趟下载，
// 只模拟页面、外部服务与时间；不访问网络，不点击真实网页，不写入浏览器存储。
// 这是故障条件注入，不代表已经查明用户电脑上 GG 为什么拒绝全选。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// 用户日志为东八区；只固定本测试进程的时区，避免宿主 DST 影响日期分批。
process.env.TZ = "Asia/Shanghai";

const ROOT = path.resolve(__dirname, "../..");
const source = fs.readFileSync(path.join(ROOT, "content-script.js"), "utf8");

// 原函数保持不变；直接从当前源码读取，避免测试里另写一份下载流程。
function realFunction(name) {
  const match = source.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, "m"));
  assert.ok(match, `找不到源函数 ${name}`);
  return match[0];
}

function checkLimitDetection() {
  let leaves = [];
  const scope = { querySelectorAll: () => leaves };
  const ctx = {
    console,
    document: {
      querySelectorAll: (selector) => selector === ".cdk-overlay-container" ? [scope] : [],
      querySelector: () => null,
    },
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const name of ["pokercraft-rules.js", "pokercraft-dom.js"]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, name), "utf8"), ctx, { filename: name });
  }
  // 即使未来远端规则仍带旧版的宽泛关键词，DOM 层也不能把说明文字当成错误。
  ctx.GG_RULES.DEFAULT_RULES.selectors.limitErrorLabels.push("最多可下载", "you can download at most", "download limit");
  for (const text of [
    "下载限制", "游戏摘要最多可下载最近 12 个月内的 500 个摘要。",
    "Download Limitations", "You can download at most 500 summaries within the last 12 months.",
  ]) {
    leaves = [{
      textContent: text, children: [], isConnected: true,
      getBoundingClientRect: () => ({ width: 200, height: 30 }),
    }];
    assert.equal(ctx.GGDom.findLimitError(), null, `规则说明不能当成超限错误：${text}`);
  }
  leaves[0].textContent = "选中数量超过允许的最大数量 10";
  assert.equal(ctx.GGDom.findLimitError().max, 10, "真正的超限错误仍需识别");
  console.log("[识别通过] 真实 DOM 适配层区分规则说明和明确超限错误。");
}

async function checkLearnedCaps() {
  const storage = { ggLearnedCap: { tournament: 14 } };
  const ctx = {
    currentPageType: () => "tournament", log() {},
    chrome: { storage: { local: {
      get(keys, callback) { callback(storage); },
      set(value, callback) { Object.assign(storage, value); if (callback) callback(); },
    } } },
  };
  vm.createContext(ctx);
  vm.runInContext(source.match(/^const LEARNED_CAP_KEY = .+;$/m)[0], ctx);
  for (const name of ["loadLearnedCap", "saveLearnedCap"]) vm.runInContext(realFunction(name), ctx);
  assert.equal(await ctx.loadLearnedCap(), null, "不能沿用 1.4.1 从说明框误学的 14 行上限");
  await ctx.saveLearnedCap(8);
  assert.equal(await ctx.loadLearnedCap(), 8, "新版仍应保留从真实超限错误学到的上限");
  assert.equal(storage.ggLearnedCap.tournament, 14);
  console.log("[缓存通过] 忽略旧版误学的 14 行上限，新版真实上限可正常保存。");
}

async function checkDownloadSettled() {
  for (const blocked of [false, true]) {
    let dialog = true;
    const ctx = {
      stopFlag: false, waitIfPaused: async () => {},
      D: { findLimitDialog: () => dialog ? { text: "Download Limitations" } : null },
      dismissLimitDialog: async () => { if (!blocked) dialog = false; return true; },
    };
    vm.createContext(ctx);
    vm.runInContext(realFunction("waitForDownloadSettled"), ctx);
    assert.equal(await ctx.waitForDownloadSettled("游戏概要"), !blocked,
      "下载后规则说明关不掉时，不能标记收尾完成");
  }
  console.log("[收尾通过] 下载后说明框关闭才算收尾，关闭失败保留未完成。");
}

async function checkSelectAllCount() {
  let checked = false;
  let samples = 0;
  const toggle = { click() { checked = true; } };
  const summary = {};
  const history = {};
  const sessions = () => checked && samples >= 2 ? 454 : 1;
  const ctx = {
    stopFlag: false,
    waitIfPaused: async () => {},
    describeEl: () => 'checkbox',
    log() {}, logWarning() {},
    D: {
      findSelectAllCheckbox: () => toggle,
      isSelectAllChecked: () => checked,
      isAttached: () => true,
      findSummaryButton: () => summary,
      findHistoryButton: () => history,
      isMenuItem: () => true,
      selectionInfo: () => ({ sessions: sessions(), hands: sessions() === 1 ? 36 : 30210 }),
      downloadCount: (b) => b === summary ? sessions() : (sessions() === 1 ? 36 : 30210),
      findLimitError: () => null,
      findLimitDialog: () => null,
      async waitFor(read) {
        while (samples < 5) {
          if (read()) return true;
          samples++;
        }
        return false;
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(realFunction('selectAllAndVerify'), ctx);
  const result = await ctx.selectAllAndVerify(454);
  assert.equal(result.ok, true);
  assert.equal(result.summaryCount, 454, '刚全选后的旧计数 1 不得写进下载记录');
  assert.equal(result.historyCount, 30210);
  console.log('[全选计数通过] 等新版页脚反映全部场次后再下载。');
}

async function checkDownloadPopup() {
  const ticket = "00000000-0000-0000-0000-000000000010";
  const href = `https://my.pokercraft.com/embedded/download/summary/${ticket}`;
  const button = {};
  const ledger = [];
  let clicks = 0;
  let trackedTicket;
  const ctx = {
    URL,
    location: { href, origin: new URL(href).origin },
    document: { documentElement: { dataset: {} } },
    open: () => clicks > 1 ? {} : null,
    D: {
      findLimitDialog: () => null,
      findSummaryButton: () => button,
      isMenuItem: () => true,
      isDownloadReady: () => true,
      downloadCount: () => 493,
      waitFor: async (read) => read(),
    },
    stopFlag: false,
    GG_LEDGER: { localIso: (ms) => new Date(ms).toISOString() },
    waitIfPaused: async () => {},
    ggDownloadIds: async () => [],
    async clickDownloadAutomatically() {
      const at = Date.now();
      clicks++;
      ctx.open(href);
      return at;
    },
    waitForDownloadSettled: async () => true,
    diagnoseDownloadClick() {}, sendToBackground() {}, statClick() {}, log() {}, logWarning() {},
    recordLedger: (...args) => ledger.push(args),
    trackDownloadStart: (at, seen, label, id) => { trackedTicket = id; },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "network-probe.js"), "utf8"), ctx);
  for (const name of ["readSiteDownloadTicket", "promptDownload"]) vm.runInContext(realFunction(name), ctx);
  assert.equal(await ctx.promptDownload('summary', 493, '2026-02-19', '2026-03-21', {}), true);
  assert.equal(clicks, 2, "点击未打开下载窗口时，应停留在当前批次等下一次点击");
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0][3].siteDownloadTicket, ticket);
  assert.equal(trackedTicket, ticket);
  console.log("[下载确认通过] 只在 GG 成功打开下载窗口后记录文件编号。");
}

async function checkNativeDownloadClick() {
  const calls = [];
  const button = {};
  const toggle = {};
  let open = false;
  let pauseOnClick = false;
  const ctx = {
    D: {
      isMenuItem: () => true,
      findDownloadMenuToggle: () => toggle,
      isVisible: (el) => el === toggle || open,
    },
    stopFlag: false,
    waitIfPaused: async () => {},
    async sendToBackground({ action }) { calls.push(action); return { ok: true }; },
    async clickNativeDownloadControl(find) {
      const el = find();
      calls.push(el === toggle ? 'download icon' : 'export item');
      if (pauseOnClick) { pauseOnClick = false; return null; }
      if (el === toggle) open = true;
      return Date.now();
    },
  };
  vm.createContext(ctx);
  vm.runInContext(realFunction('clickDownloadAutomatically'), ctx);
  assert.ok(await ctx.clickDownloadAutomatically(() => button));
  assert.deepEqual(calls, ['ggNativeDownloadAttach', 'download icon', 'export item', 'ggNativeDownloadDetach']);
  calls.length = 0;
  assert.ok(await ctx.clickDownloadAutomatically(() => button));
  assert.deepEqual(calls, ['ggNativeDownloadAttach', 'export item', 'ggNativeDownloadDetach']);
  calls.length = 0;
  pauseOnClick = true;
  assert.ok(await ctx.clickDownloadAutomatically(() => button));
  assert.deepEqual(calls, [
    'ggNativeDownloadAttach', 'export item', 'ggNativeDownloadDetach',
    'ggNativeDownloadAttach', 'export item', 'ggNativeDownloadDetach',
  ]);
  console.log('[自动下载通过] 两步原生点击依次执行，已有菜单时直接点击下载项。');
}

async function checkNativeDownloadBridge() {
  const bgSource = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");
  const calls = [];
  const sender = { tab: { id: 7 }, frameId: 0, documentId: 'current', url: 'https://my.pokercraft.com/tournament' };
  const ctx = {
    nativeDownloadSessions: new Map(),
    setTimeout() {}, clearTimeout() {},
    chrome: {
      tabs: { get: async () => ({ url: sender.url }) },
      debugger: {
        async attach(target) { calls.push(['attach', target.tabId]); },
        async sendCommand(target, command, params) { calls.push([command, target.tabId, params.type]); },
        async detach(target) { calls.push(['detach', target.tabId]); },
      },
    },
  };
  vm.createContext(ctx);
  for (const name of ['nativeDownloadInput', 'releaseNativeDownload']) {
    vm.runInContext(bgSource.match(new RegExp(`^async function ${name}\\([^]*?^}`, 'm'))[0], ctx);
  }
  const attach = { action: 'ggNativeDownloadAttach' };
  const click = { action: 'ggNativeDownloadClick', x: 20, y: 30 };
  await assert.rejects(ctx.nativeDownloadInput(attach, { ...sender, url: 'https://example.com/' }), /只能从 PokerCraft/);
  await assert.rejects(ctx.nativeDownloadInput(attach, { ...sender, frameId: 2 }), /只能从 PokerCraft/);
  await ctx.nativeDownloadInput(attach, sender);
  await assert.rejects(ctx.nativeDownloadInput(click, { ...sender, documentId: 'old' }), /原生输入已断开/);
  await ctx.nativeDownloadInput(click, sender);
  await ctx.nativeDownloadInput({ action: 'ggNativeDownloadDetach' }, sender);
  assert.deepEqual(calls, [
    ['attach', 7], ['Input.dispatchMouseEvent', 7, 'mousePressed'],
    ['Input.dispatchMouseEvent', 7, 'mouseReleased'], ['detach', 7],
  ]);
  assert.equal(ctx.nativeDownloadSessions.size, 0);
  console.log('[原生输入通过] 仅接受当前 PokerCraft 顶层文档，点击后解除连接。');
}

async function simulate(mode, promptRecovery = false, rowCount = 35) {
  const logs = [];
  const ledger = [];
  let journal = [];
  let now = new Date(2026, 10, 2, 12).getTime();
  let dialog = false;
  let checked = false;
  let count = 0;
  let queries = 0;
  let prompts = 0;
  let limitChecks = 0;
  let syncWrites = 0;
  let pendingDialogAt = Infinity;
  const learnedCaps = [];
  const selected = new Set();
  const rows = Array.from({ length: rowCount }, (_, index) => ({ index }));
  const limitRows = mode === "single-row-limit" ? 0 : mode === "one-row-ok" ? 1 : 10;
  const informational = ["info", "info-before-count", "info-chunk", "info-blocked"].includes(mode);
  const limited = !informational && !["normal", "zero"].includes(mode);
  const hasDialog = () => {
    if (now >= pendingDialogAt) { dialog = true; pendingDialogAt = Infinity; }
    return dialog;
  };
  const updateSelection = () => {
    checked = selected.size === rows.length;
    count = mode === "zero" ? 0 : selected.size;
    if (informational && selected.size) {
      dialog = true;
      if (mode === "info-before-count") count = 0;
    }
    if (limited && selected.size > limitRows) {
      if (mode !== "positive-limit") count = 0;
      if (mode === "delayed-limit") pendingDialogAt = now + 900;
      else dialog = true;
    }
  };
  const write = (level) => (message, context = "loopDownload") => {
    logs.push({ at: now, level, context, message: String(message) });
  };
  const warning = write("warning");
  const button = {
    textContent: "Download",
    closest: () => null,
    classList: { contains: () => false },
  };
  const historyButton = { textContent: "0 Game Histories" };
  const header = {
    click() {
      if (hasDialog()) return;
      if (checked) selected.clear();
      else rows.forEach((row) => selected.add(row));
      updateSelection();
    },
  };
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const wait = async (ms) => { now += ms; };
  const D = {
    findSelectAllCheckbox: () => header,
    isSelectAllChecked: () => checked,
    isAttached: () => true,
    findSummaryButton: () => button,
    findHistoryButton: () => historyButton,
    isMenuItem: () => false,
    downloadCount: (el) => el === historyButton ? 0 : count,
    isDownloadReady: (el) => !hasDialog() && (el === historyButton ? 0 : count) > 0,
    findLimitDialog: () => hasDialog() ? { text: "下载限制：游戏摘要最多可下载最近 12 个月内的 500 个摘要。" } : null,
    findLimitError() {
      limitChecks++;
      return hasDialog() && limited ? { text: "选中数量超过允许的最大数量", max: mode === "positive-limit" ? 10 : null } : null;
    },
    closeLimitDialog() {
      if (!["blocked-dialog", "info-blocked"].includes(mode)) {
        dialog = false;
        if (mode === "info-before-count") count = selected.size;
      }
      return "escape";
    },
    findRowCheckboxes: () => rows,
    clearSelection() {
      if (hasDialog()) return;
      selected.clear();
      updateSelection();
    },
    toggleRow(row) {
      if (hasDialog() && !informational) return;
      if (selected.has(row)) selected.delete(row);
      else selected.add(row);
      updateSelection();
    },
    clickSelectAllAlone() { header.click(); return true; },
    selectAllState: () => `checked=${checked}`,
    async waitFor(predicate, timeout = 6000, interval = 300) {
      const deadline = now + timeout;
      do {
        const result = predicate();
        if (result) return result;
        await wait(Math.min(interval, deadline - now));
      } while (now < deadline);
      return false;
    },
    findCustomPresetButton: () => null,
    findDateSelect: () => button,
    isVisible: () => true,
    selectTrigger: (el) => el,
    listOpenOptions: () => [{ textContent: "定制范围" }],
    findCustomRangeOption: () => button,
    findShowButton: () => button,
    tableFingerprint: () => "35-rows",
    netState: () => ({ inflight: 0 }),
    countRows: () => rowCount,
    rowDates: () => [],
    runningRowDates: () => [],
  };
  const ctx = {
    Date: Clock,
    console: { log() {}, table() {} },
    stopFlag: false,
    pauseFlag: false,
    currentStatus: {},
    runStats: null,
    syncRunningFrom: null,
    loopAbortMessage: null,
    GG_LEDGER: {
      getAll: async () => ledger,
      localIso: (ms) => new Clock(ms).toISOString(),
      async update(transform) {
        const next = transform(ledger);
        ledger.splice(0, ledger.length, ...next);
      },
    },
    GG_SYNC: {
      async get() { return {}; },
      async rewind() { syncWrites++; },
      async advance() { syncWrites++; },
    },
    RUNNING_MAX_DAYS: 30,
    HANDS_MODEL_MIN_SAMPLES: 3,
    EMPTY_CONFIRM_MS: 8000,
    summaryHandsBound: false,
    chunkFailedKinds: null,
    D, wait,
    waitIfPaused: async () => {},
    randomBetween: (min) => min,
    describeEl: () => "input.mdc-checkbox__native-control",
    currentPageType: () => "tournament",
    currentPageConfig: () => ({ hasSummary: true }),
    loadLearnedCap: async () => mode === "info-chunk" ? 10 : null,
    saveLearnedCap: async (value) => { learnedCaps.push(value); },
    learnHandsPerRow: async () => null,
    loadLoadSpeed: async () => null,
    loadDensity: async () => null,
    saveLoadSpeed: async () => {},
    saveDensity: async () => {},
    statBatch() {},
    recordLedger: (rec, kind, status, extra) => ledger.push({ ...rec, kind, status, ...extra }),
    updateStatus() {},
    log: write("info"),
    logSuccess: write("success"),
    logWarning: warning,
    logStepFailure: (message) => write("error")(message, "loopDownload"),
    // 异常不能被真实循环的 catch 转成另一种失败，掩盖测试环境漏配。
    logError(error, context) {
      if (typeof error !== "string") throw error;
      write("error")(error, context);
    },
    simulateHumanClick: async () => {},
    setDateRange: async () => true,
    verifyFilterApplied: () => ({ ok: true }),
    async waitForTableSettled() {
      queries++;
      checked = false;
      count = 0;
      selected.clear();
      return { stable: true, changed: true, rows: rowCount, viaNetwork: true, fired: true };
    },
    async promptDownload(kind, expectedCount, startStr, endStr, rec) {
      assert.equal(hasDialog(), false, "有遮罩时不能进入下载提示");
      assert.ok(expectedCount > 0, "不能提示下载 0 条");
      assert.equal(expectedCount, selected.size, "记录条数必须对应当前选中的行");
      prompts++;
      ledger.push({ ...rec, kind, status: "clicked", count: expectedCount });
      return true;
    },
    chrome: { storage: { local: { set(value) {
      if (value.ggSyncJournal) journal = value.ggSyncJournal.journal;
    } } } },
  };
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "gg-limits.js"), "utf8"), ctx);
  ctx.L = ctx.GG_LIMITS;
  // 以日志中的 14 天首批重放；其余日期与跨度计算仍由真实 GG_LIMITS 执行。
  ctx.L.AUTO.FIRST_SPAN_MAX = 14;
  for (const name of ["selectAllAndVerify", "dismissLimitDialog", "downloadInChunks", "loopDownload"]) {
    vm.runInContext(realFunction(name), ctx, { filename: `content-script.js:${name}` });
  }
  // 与用户首批相同日期，第二批用于观察弹窗是否拖到下一批才关闭。
  // repair 入口跳过 RTGTO 握手；全选与批次失败处理使用同一段真实循环代码。
  const result = promptRecovery
    ? await vm.runInContext(`(${realFunction("promptDownload")})`, ctx)("summary", rowCount, "2025-11-02", "2025-11-15", null)
    : await ctx.loopDownload({
      repair: true, from: "2025-11-02", to: "2025-11-29", kinds: ["summary"],
    });
  return { result, logs, ledger, journal, queries, prompts, limitChecks, syncWrites, learnedCaps, dialog: hasDialog() };
}

async function main() {
  checkLimitDetection();
  await checkLearnedCaps();
  await checkDownloadSettled();
  await checkSelectAllCount();
  await checkDownloadPopup();
  await checkNativeDownloadClick();
  await checkNativeDownloadBridge();
  for (const mode of ["info", "info-before-count", "info-chunk"]) {
    const info = await simulate(mode);
    assert.equal(info.result.ok, true, `${mode}: 关闭规则说明后应继续下载`);
    assert.deepEqual(info.learnedCaps, [], "不能因规则说明学习上限");
    assert.equal(info.ledger.reduce((sum, e) => sum + e.count, 0), 70);
    assert.equal(info.logs.some((e) => /GG 提示超限|只勾 1 行仍然超限|全选受到限制/.test(e.message)), false);
    if (mode !== "info-chunk") assert.equal(info.prompts, 2, "规则说明不应触发拆小");
    console.log(`[说明框通过] ${mode}: 关闭后继续，不因说明框额外缩小或学习上限。`);
  }
  const normal = await simulate("normal");
  assert.equal(normal.result.ok, true, "正常场景应完成");
  assert.equal(normal.prompts, 2, "正常场景每批应提示概要下载");
  assert.equal(normal.journal.length, 2);
  assert.ok(normal.journal.every((e) => e.结局 === "完成"));
  console.log("[对照通过] 35 行可正常全选：两批均完成，并进入下载提示。");

  let recovered;
  for (const mode of ["limit", "delayed-limit", "positive-limit"]) {
    const replay = await simulate(mode);
    assert.equal(replay.result.ok, true, `${mode}: 0 条且有弹窗时应恢复分趟下载`);
    assert.ok(replay.prompts > 2, "受限后应拆小下载，而不是跳过批次");
    assert.ok(replay.journal.every((e) => e.结局 === "完成"));
    assert.equal(replay.ledger.reduce((sum, e) => sum + e.count, 0), 70, "两批各 35 行必须全部下完");
    for (const batch of [1, 2]) {
      const entries = replay.ledger.filter((e) => e.batch === batch);
      let next = 1;
      for (const entry of entries) {
        const [from, to] = entry.rowRange.split("-").map(Number);
        assert.equal(from, next, "分趟行区间不能重复或漏行");
        assert.ok(to - from + 1 <= 10, "超限后应缩小到可下载的行数");
        assert.equal(entry.chunkDone, true, "整组下完才算完成");
        next = to + 1;
      }
      assert.equal(next, 36);
    }
    assert.deepEqual(replay.learnedCaps, mode === "positive-limit" ? [10] : [], "0 条时不能把通用弹窗里的 500 场当成本次真实限制");
    assert.equal(replay.syncWrites, 0);
    assert.equal(replay.logs.some((e) => /全选后条数仍为 0/.test(e.message)), false);
    const dismissedAt = replay.logs.findIndex((e) => /已关闭.*下载限制/.test(e.message));
    const completeAt = replay.logs.findIndex((e) => /批次 1 结束 \[完成\]/.test(e.message));
    assert.ok(dismissedAt >= 0 && completeAt > dismissedAt, "当前批次就应处理弹窗并完成");
    console.log(`[恢复通过] ${mode}: 及时处理弹窗，分趟下完全部 70 行。`);
    if (mode === "limit") recovered = replay;
  }
  if (process.argv.includes("--verbose")) {
    console.log("\n以下日志由当前 content-script.js 实际产生（模拟时间）：");
    for (const entry of recovered.logs) {
      if (entry.context === "batch" || entry.context === "limit") {
        console.log(`[${entry.context}] ${entry.level}: ${entry.message}`);
      }
    }
  }

  // 同样的 0 条也可能没有弹窗：日志症状本身不能证明故障来源。
  const zero = await simulate("zero");
  assert.equal(zero.result.ok, false);
  assert.equal(zero.prompts, 0);
  assert.equal(zero.logs.some((e) => e.context === "limit"), false);
  assert.equal(zero.logs.filter((e) => /全选后条数仍为 0/.test(e.message)).length, 8);
  assert.ok(zero.ledger.every((e) => e.status === "failed"));
  console.log("\n[边界通过] 不弹窗但始终 0 条：仍按普通勾选失败处理，不误报完成。");
  for (const mode of ["single-row-limit", "blocked-dialog", "info-blocked"]) {
    const failed = await simulate(mode);
    assert.equal(failed.result.ok, false, `${mode}: 无法恢复时不能算成功`);
    assert.equal(failed.prompts, 0);
    assert.ok(failed.ledger.every((e) => e.status === "failed"));
    assert.equal(failed.syncWrites, 0);
    console.log(`[边界通过] ${mode}: 明确记为未下载，不误报完成。`);
  }
  const prompt = await simulate("limit", true);
  assert.equal(prompt.result, false, "下载阶段重新全选受限时，应返回未完成，不能无限重试");
  assert.equal(prompt.dialog, false);
  assert.equal(prompt.prompts, 0);
  console.log("[边界通过] 下载阶段重新全选受限：关闭弹窗并返回未完成，不无限等待。");
  const narrow = await simulate("one-row-ok", false, 100);
  assert.equal(narrow.result.ok, true, "100 行、实际每趟只允许 1 行时，应继续缩小到 1 行");
  assert.equal(narrow.prompts, 200);
  assert.ok(narrow.ledger.every((e) => e.count === 1 && e.chunkDone));
  for (const batch of [1, 2]) {
    assert.deepEqual(narrow.ledger.filter((e) => e.batch === batch).map((e) => e.rowRange),
      Array.from({ length: 100 }, (_, i) => `${i + 1}-${i + 1}`));
  }
  assert.ok(narrow.logs.filter((e) => /勾第.*出现.*下载限制/.test(e.message)).length <= 12,
    "恢复后应沿用本批已缩小的行上限，不能每一趟重新撞限");
  console.log("[边界通过] 100 行且每趟只允许 1 行：缩到 1 行后沿用该大小，不漏行或重复撞限。");
  console.log("回归检查通过；用户环境触发 GG 限制的具体原因仍需现场验证。");
}

if (require.main === module) {
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}

module.exports = { simulate };
