// network-probe.js
//
// 运行在页面的 MAIN world（见 manifest.json 里 world:"MAIN" 的那条 content_scripts）。
//
// 为什么需要它：
//   判断"列表加载完了没"一直靠猜——等转圈、等 DOM 不再变、等若干秒不变。
//   实测 PokerCraft 从清空表格到填入数据能超过 2 秒，转圈还未必检测得到，
//   于是插件在空窗期里判成"没有数据"，不提示下载就推进了水位线。
//   把等待时间调大只是把阈值往后挪，网慢一点照样失效。
//
//   真正确定的信号是网络本身：请求发出了、请求结束了。
//   所以在页面里包一层 fetch / XMLHttpRequest，只统计在途请求数，
//   不读也不改任何请求内容。
//
// 跨 world 通信：
//   content script 在 isolated world，拿不到这里的变量，但两边共享同一个 DOM。
//   所以把状态写到 <html> 的 data-* 属性上，content script 读 DOM 即可。
//
// 安全边界：
//   这是纯旁路包装 —— 原样转发参数、原样返回结果、异常原样抛出。
//   任何一步出问题都吞掉，绝不能因为统计代码把 PokerCraft 本身弄坏。

(function () {
  "use strict";

  // 防止重复注入（补注入场景下可能跑第二遍）
  if (window.__GG_NET_PROBE__) return;
  window.__GG_NET_PROBE__ = true;

  const root = document.documentElement;
  let inflight = 0;
  let lastDoneAt = 0;
  let totalSeen = 0;
  // 失败的请求数（网络错误、被中止、HTTP 4xx/5xx）：列表请求失败时页面同样显示 0 行，
  // 不能当成"没数据"。只看状态码，不读内容。
  let totalFailed = 0;

  // —— 下载诊断（2026-12 改版后点下载菜单没反应，要看 GG 到底做了什么）——
  // 只记最近 40 件事：请求的方法 + 路径（去掉 ?query，避免把 token 之类写进日志）+ 状态码 + 用时，
  // 以及 window.open、<a>.click() 这类触发下载的调用。只给插件自己的日志用，不外发。
  const recent = [];
  function shortUrl(u) {
    try {
      const url = new URL(String(u), location.href);
      if (url.protocol === "blob:" || url.protocol === "data:") return url.protocol;
      return (url.origin === location.origin ? "" : url.host) + url.pathname;
    } catch (e) {
      return String(u).split("?")[0].slice(0, 120);
    }
  }
  function note(entry) {
    try {
      entry.t = Date.now();
      recent.push(entry);
      if (recent.length > 40) recent.shift();
      root.dataset.ggNetRecent = JSON.stringify(recent);
    } catch (e) { /* 诊断失败不影响页面 */ }
  }

  function publish() {
    try {
      root.dataset.ggInflight = String(inflight);
      root.dataset.ggLastDone = String(lastDoneAt);
      root.dataset.ggNetSeen = String(totalSeen);
      root.dataset.ggNetFailed = String(totalFailed);
    } catch (e) {
      /* 写 DOM 失败也不能影响页面 */
    }
  }

  function start() {
    inflight++;
    totalSeen++;
    publish();
  }

  function done(failed) {
    inflight = Math.max(0, inflight - 1);
    lastDoneAt = Date.now();
    if (failed) totalFailed++;
    publish();
  }

  // —— fetch ——
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function (...args) {
      let counted = false;
      const t0 = Date.now();
      let entry = null;
      try {
        const a0 = args[0];
        const method = (args[1] && args[1].method) || (a0 && a0.method) || "GET";
        entry = { k: "fetch", m: String(method).toUpperCase(), u: shortUrl(a0 && a0.url ? a0.url : a0) };
      } catch (e) { /* 读不到就不记 */ }
      try {
        start();
        counted = true;
      } catch (e) {
        /* 统计失败就当没统计 */
      }
      let p;
      try {
        p = origFetch.apply(this, args);
      } catch (e) {
        if (counted) done();
        throw e;
      }
      if (!counted) return p;
      return p.then(
        (res) => {
          let failed = false;
          try { failed = !!res && res.ok === false; } catch (e) { /* 读不到状态就当成功 */ }
          if (entry) { entry.s = res ? res.status : 0; entry.ms = Date.now() - t0; note(entry); }
          done(failed);
          return res;
        },
        (err) => {
          if (entry) { entry.s = "err"; entry.ms = Date.now() - t0; note(entry); }
          done(true);
          throw err;
        }
      );
    };
  }

  // —— XMLHttpRequest ——
  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype && typeof XHR.prototype.open === "function") {
    const origOpen = XHR.prototype.open;
    XHR.prototype.open = function (method, url, ...rest) {
      try { this.__ggDiag = { k: "xhr", m: String(method || "GET").toUpperCase(), u: shortUrl(url) }; } catch (e) { /* 同上 */ }
      return origOpen.call(this, method, url, ...rest);
    };
  }
  if (XHR && XHR.prototype && typeof XHR.prototype.send === "function") {
    const origSend = XHR.prototype.send;
    XHR.prototype.send = function (...args) {
      let counted = false;
      const t0 = Date.now();
      try {
        start();
        counted = true;
        const xhr = this;
        const finish = () => {
          if (!counted) return;
          counted = false;
          let failed = false;
          try { failed = xhr.status === 0 || xhr.status >= 400; } catch (e) { /* 同上 */ }
          try {
            const d = xhr.__ggDiag;
            if (d) { d.s = xhr.status; d.ms = Date.now() - t0; note(d); }
          } catch (e) { /* 同上 */ }
          done(failed);
        };
        this.addEventListener("loadend", finish);
      } catch (e) {
        /* 挂不上监听就别统计，免得计数只增不减 */
        if (counted) {
          counted = false;
          done();
        }
      }
      try {
        return origSend.apply(this, args);
      } catch (e) {
        if (counted) {
          counted = false;
          done();
        }
        throw e;
      }
    };
  }

  // —— 弹窗和 <a> 下载 ——
  try {
    const origOpenWin = window.open;
    if (typeof origOpenWin === "function") {
      window.open = function (url, ...rest) {
        let w = null;
        try {
          w = origOpenWin.call(this, url, ...rest);
        } finally {
          const path = shortUrl(url);
          note({ k: "window.open", u: path, s: w ? "ok" : "blocked" });
          const match = w && /^\/embedded\/download\/(summary|hand)\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i.exec(path);
          if (match) {
            try {
              root.dataset.ggDownloadOpen = JSON.stringify({ kind: match[1].toLowerCase(), ticket: match[2].toLowerCase(), at: Date.now() });
            } catch (e) { /* 诊断失败不影响页面 */ }
          }
        }
        return w;
      };
      root.dataset.ggDownloadOpen = "";
    }
  } catch (e) { /* 同上 */ }
  try {
    const A = window.HTMLAnchorElement && window.HTMLAnchorElement.prototype;
    if (A && typeof A.click === "function") {
      const origClick = A.click;
      A.click = function (...args) {
        try {
          note({ k: "a.click", u: shortUrl(this.href), s: this.hasAttribute("download") ? "download" : (this.target || "self") });
        } catch (e) { /* 同上 */ }
        return origClick.apply(this, args);
      };
    }
  } catch (e) { /* 同上 */ }

  publish();
})();
