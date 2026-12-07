// download-ledger.js
// 下载记录：按"页面类型 × 数据类型"逐条记下每一段日期是怎么处理的。
// content script 负责写，侧边栏负责展示和导出。
//
// 为什么要有它：扩展只能看到"用户点了下载按钮"，看不到文件到底有没有下成功 ——
// 网络一断，GG 那边的下载就失败了，而扩展照样以为这段已经同步过。
// 所以把每一段日期的处理结果完整留档，导出给实时GTO（RtGTO）分析模块，
// 用实际导入的数据去核对哪几段缺了。
//
// 每条记录的 status：
//   clicked  用户点了下载，GG 的后续弹窗也处理完了（文件是否到手扩展无法确认）
//   no_data  页面确认这段日期没有对局，不需要下载
//   failed   这段日期没能完成下载（页面异常、按钮失效等），需要补
//
// 实时GTO核对出漏下的区间后，导入它的结果（parseMissing），扩展按 planRepair 切段补下载；
// 补下载的记录 mode=repair，不会改动同步进度（水位线）。
//
// 日期都是 PokerCraft 筛选框里的日期（YYYY-MM-DD，含首尾两天），按浏览器本地时区。

(function () {
  "use strict";

  const STORAGE_KEY = "ggDownloadLedger";
  // 一整年的同步大约一两百条，留 8000 条足够；再多就丢最旧的，免得撑爆 storage 配额
  const MAX_ENTRIES = 8000;

  // 超过上限时删最旧的，但"没下到 / 失败"的记录留到最后才删：补下载清单靠它们，
  // 删掉了那段日期就再也不会被补（重启浏览器也不会丢，记录都在本地存储里）
  function trimOldest(list, n) {
    const bad = (e) => e.status === "failed" || (e.verify && VERIFY_BAD.includes(e.verify.status)) ||
      IMPORT_BAD.includes(importState(e));
    for (let i = 0; i < list.length && n > 0; ) {
      if (!bad(list[i])) { list.splice(i, 1); n--; } else i++;
    }
    if (n > 0) list.splice(0, n);
  }
  const FORMAT_VERSION = 1;

  const KINDS = ["summary", "history"];
  const PAGE_TYPES = ["tournament", "rushAndCash", "holdem", "plo", "battleRoyale", "spinAndGold", "aof", "shortDeck"];
  // 有"游戏概要"的分类，其余只有手牌
  const SUMMARY_PAGE_TYPES = ["tournament", "battleRoyale", "spinAndGold"];

  function readAll() {
    return new Promise((resolve) => {
      chrome.storage.local.get([STORAGE_KEY], (res) => {
        const list = res && res[STORAGE_KEY];
        resolve(Array.isArray(list) ? list : []);
      });
    });
  }

  function writeAll(list) {
    return new Promise((resolve) => {
      chrome.storage.local.set({ [STORAGE_KEY]: list }, () => {
        if (chrome.runtime.lastError) {
          console.error("[下载记录] 保存失败:", chrome.runtime.lastError);
        }
        resolve();
      });
    });
  }

  /** 带时区偏移的本地时间，例如 2026-09-24T10:29:43+08:00 */
  function localIso(ts) {
    const d = new Date(ts);
    const p = (n) => String(Math.abs(n)).padStart(2, "0");
    const off = -d.getTimezoneOffset();
    return (
      `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` +
      `T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}` +
      `${off >= 0 ? "+" : "-"}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`
    );
  }

  // 写入串行化：同一页面里连续 add 时，读-改-写不能交错，否则会丢记录
  let chain = Promise.resolve();

  const makeId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  function downloadTicket(file) {
    // Chrome 在重名文件后加 (1)、(2) 等后缀。
    const m = /(?:^|[\\/])([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?: \(\d+\))?\.zip$/i.exec(file || "");
    return m ? m[1].toLowerCase() : null;
  }

  // 实时GTO核对后判定为"没下到"的状态；count_diff 只是条数对不上，算警告不算缺
  const VERIFY_BAD = ["interrupted", "not_detected", "file_missing", "unreadable", "wrong_kind", "wrong_range"];
  const VERIFY_OK = ["ok", "count_diff"];

  // 实时GTO（protocol 3 起）核对通过后还要导入数据库，核对结果带 import.state：
  //   queued 还在排队/导入中   done 全部入库   partial 入库了但有部分失败
  //   failed 一手都没进库       missing 没导入、文件也没了
  // 旧版实时GTO 不报导入，没有 import 字段：核对通过就算数（和以前一样）。
  const IMPORT_WAITING = ["queued", "unknown"];
  const IMPORT_BAD = ["failed", "missing"];
  const importState = (e) => (e.verify && e.verify.import && e.verify.import.state) || null;

  /**
   * 这条下载的数据是不是确实进了实时GTO：核对通过，而且导入完成（实时GTO 报了导入的话）。
   * 同步记录只按这种记录推进 —— 点了下载、甚至核对过条数，都不等于手牌已经在库里
   * （线上 1.3.10：25 次下载全部核对完整，手牌列表却是空的，同步记录照样推到了今天）。
   * 旧版本记的（没有点击时间，没法核对）照旧算。
   */
  function importedOk(e) {
    if (!e.clickedAtMs) return true;
    if (!e.verify || !VERIFY_OK.includes(e.verify.status)) return false;
    const st = importState(e);
    return !st || st === "done" || st === "partial";
  }

  /**
   * 一条记录"实际上"算什么：点了下载但浏览器下载中断、或实时GTO核对没找到文件，
   * 都按 failed 算 —— 这几天需要补。
   */
  function effectiveStatus(e) {
    if (e.status !== "clicked") return e.status;
    if (e.verify && VERIFY_BAD.includes(e.verify.status)) return "failed";
    // 核对通过但导入失败（或没导入文件就没了）：数据不在库里，和没下到一样要重下
    if (IMPORT_BAD.includes(importState(e))) return "failed";
    if (e.download && e.download.state === "interrupted") return "failed";
    return "clicked";
  }

  // —— 日期区间运算（按天） ——

  const DAY = 86400000;
  const toDay = (s) => Math.round(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / DAY);
  const fromDay = (n) => new Date(n * DAY).toISOString().slice(0, 10);

  /** 一组 {from,to} 展开成天的集合 */
  function daySet(ranges) {
    const set = new Set();
    for (const r of ranges) {
      if (!r.from || !r.to) continue;
      for (let d = toDay(r.from), e = toDay(r.to); d <= e; d++) set.add(d);
    }
    return set;
  }

  /**
   * 一条记录真正下齐了的日期：有比赛还没打完的记录只算到 runningFrom 前一天
   * （runningFrom 不晚于 from 时一天都不算），那几天要等比赛结束后重下。
   */
  function settledSpan(e) {
    if (!e.runningFrom || !e.from || e.runningFrom > e.to) return e;
    if (e.runningFrom <= e.from) return { from: null, to: null };
    return { from: e.from, to: fromDay(toDay(e.runningFrom) - 1) };
  }

  /** 天的集合合并回连续区间 */
  function toRanges(set) {
    const days = [...set].sort((a, b) => a - b);
    const out = [];
    for (const d of days) {
      const last = out[out.length - 1];
      if (last && d === last.e + 1) last.e = d;
      else out.push({ s: d, e: d });
    }
    return out.map((r) => ({ from: fromDay(r.s), to: fromDay(r.e), days: r.e - r.s + 1 }));
  }

  const Ledger = {
    STORAGE_KEY,
    FORMAT_VERSION,
    KINDS,
    PAGE_TYPES,
    localIso,
    downloadTicket,

    /**
     * 追加一条记录。必填：pageType, kind, from, to, status。
     * 其余字段（runId, batch, count, rows, chunk, rowRange, chunkOf, chunkDone, availableFrom, settled, runningFrom, note）可选。
     * chunkOf：分趟下载时这一组共几行；chunkDone：整组每一趟都下完了（没有它，这一趟不算下过这段日期）。
     * runningFrom：这天起有比赛还没打完（照样下载了，但数据不全），这条记录只算覆盖了它之前的日期。
     */
    add(entry) {
      const rec = Object.assign(
        {
          mode: "sync",       // sync 正常同步 / repair 按核对结果补下载
          runId: null,
          batch: null,
          pageType: null,
          kind: null,
          from: null,
          to: null,
          status: null,
          count: null,
          rows: null,
          chunk: null,
          rowRange: null,
          availableFrom: null,
          settled: null,
          runningFrom: null,
          note: "",
        },
        entry,
        { id: (entry && entry.id) || makeId(), at: localIso(Date.now()) }
      );
      chain = chain.then(async () => {
        const list = await readAll();
        list.push(rec);
        if (list.length > MAX_ENTRIES) trimOldest(list, list.length - MAX_ENTRIES);
        await writeAll(list);
      });
      return chain;
    },

    getAll() {
      return chain.then(readAll);
    },

    clear() {
      chain = chain.then(() => writeAll([]));
      return chain;
    },

    /** 改写全部记录（mutator 返回新数组）。和 add 共用一条串行链，不会互相覆盖。 */
    update(mutator) {
      chain = chain.then(async () => {
        const list = await readAll();
        const next = mutator(list.map((e) => (e.id ? e : Object.assign({}, e, { id: makeId() }))));
        if (Array.isArray(next)) await writeAll(next);
      });
      return chain;
    },

    VERIFY_BAD,
    IMPORT_WAITING,
    IMPORT_BAD,
    effectiveStatus,
    importedOk,
    importState,

    /** 等下载开始的宽限期从哪儿算：点击时刻；配错类型被解开后从解开时重新算。 */
    graceStart(e) {
      return Math.max(e.clickedAtMs || 0, e.unpinnedAtMs || 0);
    },

    /**
     * 把浏览器下载（background.js 记的 ggDownloads）对到"点了下载"的记录上。
     *
     * 新版菜单对应的下载窗口和 ZIP 使用同一个 GG 文件编号。旧的下载记录按点击时间匹配，
     * 跳过已经知道归属的 ZIP。已经对上的保持不变，只刷新状态。
     * 返回新数组，每条 clicked 记录多一个 download 字段（对不上的为 null）。
     *
     * 但下载不一定按点击顺序开始：手牌包大，GG 打包慢，下一批概要的下载可能先开始，
     * 按先后配就会两两配反。实时GTO 核对后知道文件实际是什么（download.fileKind，
     * 或配错后记在 rejectedDownloads 里），类型不符的下载不再配给这次点击。
     */
    attachDownloads(list, downloads) {
      const byId = new Map((downloads || []).map((d) => [d.id, d]));
      const used = new Set();
      const out = list.map((e) => Object.assign({}, e));
      for (const e of out) {
        if (e.download && e.download.id != null) {
          used.add(e.download.id);
          const fresh = byId.get(e.download.id);
          if (fresh) e.download = Object.assign({}, e.download, fresh);
        }
      }
      // 实时GTO 告诉过我们的文件类型：summary / history / mixed
      const knownKind = new Map();
      for (const e of out) {
        for (const r of e.rejectedDownloads || []) if (r && r.fileKind) knownKind.set(r.id, r.fileKind);
        if (e.download && e.download.id != null && e.download.fileKind) knownKind.set(e.download.id, e.download.fileKind);
      }
      const fits = (e, d) => {
        if ((e.rejectedDownloads || []).some((r) => r && r.id === d.id)) return false;
        const k = knownKind.get(d.id);
        return !k || k === "mixed" || k === e.kind;
      };
      const reservedTickets = new Set(out.map((e) => e.siteDownloadTicket).filter(Boolean));
      const pool = (downloads || []).filter((d) => !used.has(d.id)).sort((a, b) => a.startTime - b.startTime);
      const clicks = out
        .filter((e) => e.status === "clicked" && e.clickedAtMs && !(e.download && e.download.id != null))
        .sort((a, b) => a.clickedAtMs - b.clickedAtMs);
      const WINDOW = 15 * 60 * 1000;
      for (const e of clicks) {
        const i = pool.findIndex((d) => {
          if (!fits(e, d)) return false;
          const ticket = downloadTicket(d.file);
          if (e.siteDownloadTicket) return ticket === e.siteDownloadTicket;
          return !reservedTickets.has(ticket) && d.startTime >= e.clickedAtMs - 3000 && d.startTime <= e.clickedAtMs + WINDOW;
        });
        if (i >= 0) {
          e.download = Object.assign({}, pool[i]);
          pool.splice(i, 1);
        } else if (!e.download) {
          e.download = null;
        }
      }
      return out;
    },

    /**
     * 按"页面类型 × 数据类型"汇总：
     *   covered   点过下载或确认无数据的日期（扩展认为处理过的）
     *   clicked   点过下载的日期
     *   pending   失败过、而且之后也没补上的日期 —— 一定缺数据
     *   confirmed 数据确实进了实时GTO 的日期（核对通过且导入完成，或确认无数据）—— 同步记录只按它推进
     */
    summarize(list) {
      const out = [];
      for (const pageType of PAGE_TYPES) {
        for (const kind of KINDS) {
          const mine = list.filter((e) => e.pageType === pageType && e.kind === kind);
          if (!mine.length) continue;
          // 分趟下载的一组没走完（中途停了、页面关了）：每一趟只下了其中几行，记录上的日期却是整段，
          // 不能算这段日期下过 —— 这一遍下完才会给每一趟补上 chunkDone。没标上但各趟的行连起来
          // 正好是第 1 行到最后一行，也算下完（1.3.7 只在整批下完才标，概要那遍下完、手牌失败时漏标）。
          // 旧记录没有 chunkOf，照旧算
          const groupDone = new Map();
          const groupOf = (e) => [e.runId || "", e.batch || "", e.from, e.to].join("|");
          const rowsCovered = (g) => {
            const marks = new Array(g[0].chunkOf + 1).fill(false);
            for (const e of g) {
              const m = /^(\d+)-(\d+)$/.exec(e.rowRange || "");
              if (m) for (let r = +m[1]; r <= Math.min(+m[2], e.chunkOf); r++) marks[r] = true;
            }
            return marks.slice(1).every(Boolean);
          };
          const chunkOk = (e) => {
            if (!e.chunkOf || e.chunkDone) return true;
            const k = groupOf(e);
            if (!groupDone.has(k)) {
              const g = mine.filter((x) => x.chunkOf && groupOf(x) === k && effectiveStatus(x) === "clicked");
              groupDone.set(k, g.some((x) => x.chunkDone) || rowsCovered(g));
            }
            return groupDone.get(k);
          };
          const clicked = mine.filter((e) => effectiveStatus(e) === "clicked" && chunkOk(e));
          const noData = mine.filter((e) => e.status === "no_data");
          const failed = mine.filter((e) => effectiveStatus(e) === "failed");
          const allClicked = mine.filter((e) => e.status === "clicked");

          const clickedDays = daySet(clicked.map(settledSpan));
          const coveredDays = daySet(clicked.map(settledSpan).concat(noData));
          // 没下到的日期。分趟下载的每一趟只下了其中几行，记录上的日期却是整段：
          // 某一趟下到了不能算别的趟也下到了（不管是不是同一次同步）——以前兄弟趟、
          // 甚至上一次同步的某一趟都会把缺的那一趟"覆盖"掉，补下载的一趟被取消了照样显示完成。
          // 分趟的记录只有整组（同一次、同一批、同一段日期）每一趟都没问题，才算这段日期下齐了。
          const groupKey = (e) => [e.runId || "", e.batch || "", e.from, e.to].join("|");
          const brokenGroups = new Set(mine.filter((e) => e.chunk && effectiveStatus(e) === "failed").map(groupKey));
          const coverList = clicked.concat(noData).filter((x) => !x.chunk || !brokenGroups.has(groupKey(x)));
          const pendingDays = new Set();
          for (const f of failed) {
            const cover = daySet(coverList.filter((x) => x !== f));
            for (const d of daySet([f])) if (!cover.has(d)) pendingDays.add(d);
          }

          // 确实入库了的日期：核对通过且导入完成的下载 + 确认无数据的。
          // 还没导入完 / 没核对的那条覆盖的日期，除非别的（不同组的）已入库下载也覆盖了，都不算
          const confirmedList = clicked.filter(importedOk).concat(noData);
          const confirmedDays = daySet(confirmedList.map(settledSpan));
          for (const u of clicked.filter((e) => !importedOk(e))) {
            const cover = daySet(confirmedList
              .filter((x) => !(x.chunk || x.chunkOf) || groupKey(x) !== groupKey(u)).map(settledSpan));
            for (const d of daySet([settledSpan(u)])) if (!cover.has(d)) confirmedDays.delete(d);
          }
          for (const d of pendingDays) confirmedDays.delete(d);

          out.push({
            pageType,
            kind,
            downloadClicks: allClicked.length,
            itemsSelected: clicked.reduce((n, e) => n + (e.count || 0), 0),
            lastClickedAt: allClicked.length ? allClicked[allClicked.length - 1].at : null,
            // 浏览器报告下载中断的次数（扩展自己就能看到）
            interrupted: allClicked.filter((e) => e.download && e.download.state === "interrupted").length,
            // 实时GTO核对：确认下到的 / 判定没下到的 / 还没核对的
            verifiedOk: allClicked.filter((e) => e.verify && (e.verify.status === "ok" || e.verify.status === "count_diff")).length,
            verifyBad: allClicked.filter((e) => e.verify && VERIFY_BAD.includes(e.verify.status)).length,
            // 只算能核对的（有点击时间，才能和浏览器下载对上；旧版本记的没有）
            unverified: allClicked.filter((e) => e.clickedAtMs && (!e.verify || e.verify.status === "downloading")).length,
            // 核对通过、实时GTO 还在导入的 / 导入失败的
            importing: allClicked.filter((e) => e.verify && VERIFY_OK.includes(e.verify.status) &&
              IMPORT_WAITING.includes(importState(e))).length,
            importBad: allClicked.filter((e) => IMPORT_BAD.includes(importState(e))).length,
            covered: toRanges(coveredDays),
            confirmed: toRanges(confirmedDays),
            clicked: toRanges(clickedDays),
            noData: toRanges(daySet(noData)),
            pending: toRanges(pendingDays),
          });
        }
      }
      return out;
    },

    /** 导出给其他程序核对用的 JSON 对象 */
    buildExport(list, meta) {
      return Object.assign(
        {
          format: "gg-download-ledger",
          formatVersion: FORMAT_VERSION,
          exportedAt: localIso(Date.now()),
          timezone: (Intl.DateTimeFormat().resolvedOptions() || {}).timeZone || null,
          dateSemantics: "from/to 为 PokerCraft 日期筛选的起止日（含首尾），按浏览器本地时区",
          statusSemantics: {
            clicked: "用户点击了下载且 GG 弹窗已处理完；文件是否真正下载成功需另行核实",
            no_data: "页面确认该日期段没有对局，无需下载",
            failed: "该日期段未能完成下载，需要补下",
          },
          // 实时GTO核对完，按这个格式把漏下的区间交回扩展补下载
          missingRangesFormat: {
            format: "gg-missing-ranges",
            formatVersion: 1,
            example: {
              format: "gg-missing-ranges",
              formatVersion: 1,
              missing: [
                { pageType: "tournament", kind: "history", from: "2026-07-01", to: "2026-07-03" },
                { pageType: "plo", from: "2026-08-10", to: "2026-08-10" },
              ],
            },
            notes: "pageType: tournament/rushAndCash/holdem/plo/battleRoyale/spinAndGold/aof/shortDeck；kind: summary/history（summary 只有 tournament/battleRoyale/spinAndGold 有），省略表示该分类有的都补",
          },
        },
        meta || {},
        { categories: Ledger.summarize(list), entries: list }
      );
    },

    /**
     * 解析实时GTO分析模块给出的"漏下区间"。
     *
     * 约定格式（也接受直接给数组）：
     *   { "format": "gg-missing-ranges", "formatVersion": 1,
     *     "missing": [ { "pageType": "tournament", "kind": "history", "from": "2026-07-01", "to": "2026-07-03" } ] }
     *
     * pageType 接受 tournament/mtt、rushAndCash/rush、holdem/nlh、plo/omaha、
     * battleRoyale/battle-royale/br、spinAndGold/spin-and-gold/spin、aof、shortDeck/short-deck；
     * kind 接受 summary / history，不写表示这段日期两类都要补（只有锦标赛类有概要，其余只有手牌）。
     * 返回 { items, errors }，items 已展开成单一 kind。
     */
    parseMissing(data) {
      const PT = {
        tournament: "tournament", mtt: "tournament",
        rushandcash: "rushAndCash", "rush-and-cash": "rushAndCash", rush: "rushAndCash",
        holdem: "holdem", nlh: "holdem",
        plo: "plo", omaha: "plo",
        battleroyale: "battleRoyale", "battle-royale": "battleRoyale", br: "battleRoyale",
        spinandgold: "spinAndGold", "spin-and-gold": "spinAndGold", spin: "spinAndGold",
        aof: "aof",
        shortdeck: "shortDeck", "short-deck": "shortDeck",
      };
      const KD = {
        summary: "summary", summaries: "summary",
        history: "history", histories: "history", hands: "history", hand: "history", handhistory: "history",
      };
      const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
      const raw = Array.isArray(data) ? data : data && Array.isArray(data.missing) ? data.missing : null;
      const items = [];
      const errors = [];
      if (!raw) {
        errors.push('找不到 missing 数组');
        return { items, errors };
      }
      raw.forEach((r, i) => {
        const pageType = r && PT[String(r.pageType || "").toLowerCase()];
        if (!pageType) return errors.push(`第 ${i + 1} 条：不认识的 pageType ${r && r.pageType}`);
        if (!isDate(r.from) || !isDate(r.to) || r.from > r.to) {
          return errors.push(`第 ${i + 1} 条：日期不对（${r.from} ~ ${r.to}）`);
        }
        let kinds;
        if (r.kind === undefined || r.kind === null || r.kind === "" || r.kind === "both") {
          kinds = SUMMARY_PAGE_TYPES.includes(pageType) ? ["summary", "history"] : ["history"];
        } else {
          const k = KD[String(r.kind).toLowerCase()];
          if (!k) return errors.push(`第 ${i + 1} 条：不认识的 kind ${r.kind}`);
          if (k === "summary" && !SUMMARY_PAGE_TYPES.includes(pageType)) {
            return errors.push(`第 ${i + 1} 条：只有锦标赛 / 神秘大逃杀 / 黄金转盘有游戏概要`);
          }
          kinds = [k];
        }
        for (const kind of kinds) items.push({ pageType, kind, from: r.from, to: r.to });
      });
      return { items, errors };
    },

    /**
     * 导入的漏下区间里，还有哪些没补上。
     * 导入之后（since 之后）点过下载、或页面确认没数据的日期算补上了。
     * 返回 [{ pageType, kind, ranges:[{from,to,days}] }]，已补完的类别不出现。
     */
    outstanding(items, list, since) {
      const sinceMs = since ? Date.parse(since) : 0;
      const out = [];
      for (const pageType of PAGE_TYPES) {
        for (const kind of KINDS) {
          const want = items.filter((e) => e.pageType === pageType && e.kind === kind);
          if (!want.length) continue;
          const done = daySet(list.filter((e) =>
            e.pageType === pageType && e.kind === kind &&
            (effectiveStatus(e) === "clicked" || e.status === "no_data") &&
            Date.parse(e.at) >= sinceMs));
          const left = new Set([...daySet(want)].filter((d) => !done.has(d)));
          if (left.size) out.push({ pageType, kind, ranges: toRanges(left) });
        }
      }
      return out;
    },

    /**
     * 把某个页面类型的待补区间切成可以直接跑的段：
     * 相邻日期要补的类别相同就并成一段（例如 7/1~7/3 两类都要补、7/4 只补手牌 => 两段）。
     * clamp(kind) 返回该类别能补的最早/最晚日期 { min, max }，超出的部分单独返回，由调用方解释原因。
     */
    planRepair(outstandingList, pageType, clamp) {
      const byDay = new Map();
      const skipped = [];
      for (const c of outstandingList.filter((x) => x.pageType === pageType)) {
        const { min, max } = clamp(c.kind);
        for (const r of c.ranges) {
          for (let d = toDay(r.from), e = toDay(r.to); d <= e; d++) {
            const s = fromDay(d);
            if (min && s < min) { skipped.push({ kind: c.kind, day: d, why: "expired" }); continue; }
            if (max && s > max) { skipped.push({ kind: c.kind, day: d, why: "not_synced" }); continue; }
            if (!byDay.has(d)) byDay.set(d, new Set());
            byDay.get(d).add(c.kind);
          }
        }
      }
      const days = [...byDay.keys()].sort((a, b) => a - b);
      const segments = [];
      for (const d of days) {
        const kinds = KINDS.filter((k) => byDay.get(d).has(k));
        const last = segments[segments.length - 1];
        if (last && d === last.e + 1 && last.kinds.join() === kinds.join()) last.e = d;
        else segments.push({ s: d, e: d, kinds });
      }
      const group = (why) => {
        const res = [];
        for (const kind of KINDS) {
          const set = new Set(skipped.filter((x) => x.why === why && x.kind === kind).map((x) => x.day));
          if (set.size) res.push({ kind, ranges: toRanges(set) });
        }
        return res;
      };
      return {
        segments: segments.map((g) => ({ from: fromDay(g.s), to: fromDay(g.e), days: g.e - g.s + 1, kinds: g.kinds })),
        expired: group("expired"),
        notSynced: group("not_synced"),
      };
    },

    CSV_COLUMNS: [
      "at", "mode", "runId", "batch", "pageType", "kind", "from", "to", "status",
      "count", "rows", "chunk", "rowRange", "chunkOf", "chunkDone", "availableFrom", "settled", "runningFrom", "note",
      "id", "clickedAt", "downloadState", "downloadFile", "verifyStatus", "verifyDetail",
    ],

    toCSV(list) {
      const esc = (v) => {
        if (v === null || v === undefined) return "";
        const s = String(v);
        return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const cols = Ledger.CSV_COLUMNS;
      const lines = [cols.join(",")];
      // 下载和核对结果是嵌套字段，CSV 里摊平成几列
      const val = (e, c) => {
        if (c === "downloadState") return e.download && e.download.state;
        if (c === "downloadFile") return e.download && e.download.file;
        if (c === "verifyStatus") return e.verify && e.verify.status;
        if (c === "verifyDetail") return e.verify && e.verify.detail;
        return e[c];
      };
      for (const e of list) lines.push(cols.map((c) => esc(val(e, c))).join(","));
      // 带 BOM，Excel 打开中文不乱码
      return "﻿" + lines.join("\r\n") + "\r\n";
    },
  };

  if (typeof window !== "undefined") window.GG_LEDGER = Ledger;
  if (typeof self !== "undefined") self.GG_LEDGER = Ledger;
})();
