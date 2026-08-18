/**
 * 每日用量统计 (duwg) — Client 半（DOM 挂载版，性能优化版）。
 * 优化内容：
 *   - 居中显示：小部件整体与每一行内容水平居中，与输入框同宽（width:100%）；
 *   - 万/亿 显示：总量与分项用 万/亿 单位（保留 2 位小数），悬停可见精确值；
 *   - 全局总消耗：数据来自 Host 全局聚合（所有会话），标签明确为"今日总消耗"；
 *   - 快速更新：小部件只挂载一次，由定时器驱动刷新，数字原地更新（不重建 DOM），
 *     不再在每次 DOM 变化时发请求，也不整体重绘，避免卡顿与"像读不到数据"的假象。
 * 数据：GET /duwg/usage-stats（host 半聚合）。
 */
window.__ModuleLoader__.load({
  id: "dsh-plugin-duwg",
  factory: (require) => {
    "use strict";
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const POLL_MS = 2000;

    // —— 样式：居中布局 ——
    const STYLE_ID = "duwg-style";
    const injectStyles = () => {
      if (document.getElementById(STYLE_ID)) return;
      const tag = document.createElement("style");
      tag.id = STYLE_ID;
      tag.textContent = `
.du-widget { display: flex; flex-direction: column; align-items: center; width: 100%; box-sizing: border-box; gap: 2px; padding: 2px 2px 4px; font-size: 12px; line-height: 1.4; color: var(--dsw-alias-label-primary); text-align: center; }
/* 普通行：内容整体居中（跟随输入框中线） */
.du-line { display: flex; align-items: center; justify-content: center; gap: 8px; flex-wrap: wrap; width: 100%; box-sizing: border-box; }
/* 进度条行：三列 grid（1fr auto 1fr）—— 中间的进度条严格居中于输入框中线，
   两行的条（等宽 309px）中心重合 → 上下精确对齐，且整体保持居中 */
.du-line-grid { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 8px; }
.du-line-grid > .du-label { justify-self: end; text-align: right; }
.du-line-grid > .du-pct, .du-line-grid > .du-hp-text { justify-self: start; text-align: left; }
/* 全部颜色使用官方主题变量（无硬编码 fallback），随亮/暗主题自动变化 */
.du-label { color: var(--dsw-alias-label-secondary); flex: none; width: 76px; text-align: right; }
.du-total { font-weight: 700; font-size: 13px; line-height: 1.35; color: var(--dsw-alias-brand-primary); }
.du-sub { color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.du-cost { font-weight: 600; color: var(--dsw-alias-state-warning-primary); }
.du-num { font-variant-numeric: tabular-nums; }
.du-bar { display: flex; gap: 3px; }
.du-block { box-sizing: border-box; width: 10px; height: 14px; border-radius: 2px; }
.du-block.on { background: var(--dsw-alias-state-success-primary); }
.du-block.off { background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l2); }
.du-pct { font-weight: 600; color: var(--dsw-alias-state-success-primary); min-width: 46px; text-align: right; }
.du-hp { gap: 8px; }
/* 余额血条与缓存命中率条等宽（24 方块 × 10px + 23 间隙 × 3px = 309px）+ label 区定宽，左端精确对齐 */
.du-hp-track { box-sizing: border-box; position: relative; width: 309px; height: 12px; border-radius: 6px; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l2); overflow: hidden; flex: 0 0 auto; }
.du-hp-fill { position: absolute; left: 0; top: 0; height: 100%; width: 0%; border-radius: 6px; background: var(--dsw-alias-state-success-primary); transition: width 0.4s ease; }
.du-hp.low .du-hp-fill { background: var(--dsw-alias-state-danger-primary); }
.du-hp.mid .du-hp-fill { background: var(--dsw-alias-state-warning-primary); }
`;
      document.head.appendChild(tag);
    };

    // —— 数量格式化 ——
    const fmt = (n) => (Number(n) || 0).toLocaleString("en-US");
    // 万/亿 简化显示（<1万 显示精确千分位；>=1万 用万/亿保留 2 位小数），保留精确值供悬停
    const fmtW = (n) => {
      n = Number(n) || 0;
      const exact = fmt(n);
      if (n < 1e4) return { text: exact, exact };
      if (n >= 1e8) {
        const x = Math.round((n / 1e8) * 100) / 100;
        return { text: String(x) + "亿", exact };
      }
      const x = Math.round((n / 1e4) * 100) / 100;
      return { text: String(x) + "万", exact };
    };
    /** 金额显示：小数值保留足够精度，避免显示成 0 */
    const fmtCost = (n) => {
      n = Number(n);
      if (!Number.isFinite(n)) return "0";
      if (n === 0) return "0";
      const abs = Math.abs(n);
      const digits = abs >= 1000 ? 0 : abs >= 1 ? 2 : abs >= 0.01 ? 4 : 6;
      return n.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: digits });
    };
    /** 日期补零显示（兼容 host 未重启前的 YYYY-M-D 格式） */
    const fmtDate = (s) => {
      if (typeof s !== "string") return s;
      const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
      return m ? m[1] + "-" + m[2].padStart(2, "0") + "-" + m[3].padStart(2, "0") : s;
    };
    const BLOCKS = 24;

    // —— host.call('usage-stats') 适配为 fetch ——
    const fetchStats = () =>
      fetch("/duwg/usage-stats", { headers: { accept: "application/json" } })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);

    let widget = null;      // 已挂载的 .du-widget 元素
    let refs = null;        // 可原地更新的节点引用
    let pollTimer = null;
    let observer = null;
    let disposed = false;
    let fetching = false;   // 防止请求叠加
    let lastStats = null;   // 上次成功数据（请求失败时保留显示）

    /** 一次性构建 widget 骨架，并缓存各数值节点的引用。 */
    function mount(anchor) {
      if (disposed) return;
      if (widget) {
        try { widget.remove(); } catch (err) { /* 节点可能已分离 */ }
        widget = null;
        refs = null;
      }
      const root = document.createElement("div");
      root.className = "du-widget";
      refs = {};

      // 第 1 行：今日总消耗 + 日期 + 调用次数
      const l1 = document.createElement("div");
      l1.className = "du-line";
      const l1Label = document.createElement("span");
      l1Label.className = "du-label";
      l1Label.textContent = "今日总消耗";
      const totalEl = document.createElement("span");
      totalEl.className = "du-total du-num";
      totalEl.textContent = "—";
      refs.total = totalEl;
      const costEl = document.createElement("span");
      costEl.className = "du-sub du-cost";
      costEl.style.display = "none";
      refs.cost = costEl;
      const sub1 = document.createElement("span");
      sub1.className = "du-sub";
      refs.sub1 = sub1;
      l1.append(l1Label, totalEl, costEl, sub1);
      root.appendChild(l1);

      // 第 2 行：分项（输入=未命中 / 缓存命中 / 缓存写入 / 输出），万/亿 显示 + 精确值提示
      const l2 = document.createElement("div");
      l2.className = "du-line";
      const sub2 = document.createElement("span");
      sub2.className = "du-sub";
      const parts = [
        ["输入 ", "in", "（未命中）"],
        [" · 缓存命中 ", "cr", ""],
        [" · 输出 ", "out", ""],
      ];
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        sub2.appendChild(document.createTextNode(part[0]));
        const num = document.createElement("span");
        num.className = "du-num";
        refs[part[1]] = num;
        sub2.appendChild(num);
        sub2.appendChild(document.createTextNode(part[2]));
      }
      // 缓存写入：单独包一层，仅当适配器/网关实际返回该字段（>0）时才显示
      const cwWrap = document.createElement("span");
      cwWrap.appendChild(document.createTextNode(" · 缓存写入 "));
      const cwNum = document.createElement("span");
      cwNum.className = "du-num";
      refs.cw = cwNum;
      cwWrap.appendChild(cwNum);
      sub2.appendChild(cwWrap);
      refs.cwWrap = cwWrap;
      l2.appendChild(sub2);
      root.appendChild(l2);

      // 第 3 行：缓存命中率（24 格方块 + 百分比）；grid 三列布局，条居中
      const l3 = document.createElement("div");
      l3.className = "du-line du-line-grid";
      const l3Label = document.createElement("span");
      l3Label.className = "du-label";
      l3Label.textContent = "缓存命中率";
      const bar = document.createElement("div");
      bar.className = "du-bar";
      refs.blocks = [];
      for (let i = 0; i < BLOCKS; i++) {
        const block = document.createElement("span");
        block.className = "du-block off";
        block.title = "未命中";
        refs.blocks.push(block);
        bar.appendChild(block);
      }
      const pct = document.createElement("span");
      pct.className = "du-pct";
      pct.textContent = "–";
      refs.pct = pct;
      l3.append(l3Label, bar, pct);
      root.appendChild(l3);

      // 第 4 行：余额血条（上限=当天首次读到的余额，按比例扣减；不显示最大值）；grid 三列布局，条居中
      const l4 = document.createElement("div");
      l4.className = "du-line du-line-grid du-hp";
      const l4Label = document.createElement("span");
      l4Label.className = "du-label";
      l4Label.textContent = "余额";
      const track = document.createElement("div");
      track.className = "du-hp-track";
      const fill = document.createElement("div");
      fill.className = "du-hp-fill";
      track.appendChild(fill);
      const hpText = document.createElement("span");
      hpText.className = "du-sub du-num du-hp-text";
      l4.append(l4Label, track, hpText);
      root.appendChild(l4);
      refs.hpLine = l4;
      refs.hpFill = fill;
      refs.hpText = hpText;

      widget = root;
      anchor.appendChild(root);
    }

    /** 原地更新数值（不重建 DOM，最快、无闪烁）。 */
    function render(stats) {
      if (!widget || !refs) return;
      if (!stats) {
        refs.total.textContent = "—";
        refs.total.title = "";
        refs.sub1.textContent = "用量数据加载中…";
        refs.cost.style.display = "none";
        refs.hpLine.style.display = "none";
        refs.cwWrap.style.display = "none";
        for (const key of ["in", "cr", "cw", "out"]) {
          refs[key].textContent = "—";
          refs[key].title = "";
        }
        refs.pct.textContent = "–";
        return;
      }
      const input = Number(stats.input) || 0;        // 未命中输入
      const output = Number(stats.output) || 0;
      const cacheRead = Number(stats.cacheRead) || 0; // 命中输入
      const cacheWrite = Number(stats.cacheWrite) || 0;
      const total = Number(stats.total) || input + output + cacheRead + cacheWrite;
      const calls = Number(stats.calls) || 0;
      const rate = cacheRead + input > 0 ? cacheRead / (cacheRead + input) : 0;
      const filled = Math.round(rate * BLOCKS);

      const t = fmtW(total);
      refs.total.textContent = t.text;
      refs.total.title = "精确值: " + t.exact;
      refs.sub1.textContent = (stats.date ? fmtDate(stats.date) + " · " : "") + "调用 " + fmt(calls) + " 次";

      // 消费金额（网关透传 cost；官方 DeepSeek API 无此字段时隐藏）
      const cost = Number(stats.cost) || 0;
      if (cost > 0) {
        refs.cost.textContent = "· 消费 " + fmtCost(cost);
        refs.cost.title = "消费金额（单位以网关设置为准）: " + String(cost);
        refs.cost.style.display = "";
      } else {
        refs.cost.style.display = "none";
      }

      // 余额血条：上限=当天首次读到的余额（不显示），当前值按比例扣减
      const bal = stats.balance;
      const balMax = Number(stats.balanceMax) || 0;
      if (bal && bal.value !== undefined && bal.value !== null && String(bal.value) !== "" && balMax > 0) {
        const v = Number(bal.value);
        const pct = Math.max(0, Math.min(100, (v / balMax) * 100));
        refs.hpLine.style.display = "";
        refs.hpFill.style.width = pct.toFixed(1) + "%";
        const money = (Number(v) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const cur = bal.currency && bal.currency !== "CNY" ? bal.currency : "";
        refs.hpText.textContent = pct.toFixed(0) + "% · 余额 " + money + (bal.currency === "CNY" ? "元" : cur ? " " + cur : "");
        refs.hpText.title = "余额（DeepSeek user/balance）: " + bal.value + (bal.currency ? " " + bal.currency : "");
        refs.hpLine.className = "du-line du-line-grid du-hp" + (pct < 20 ? " low" : pct < 50 ? " mid" : "");
      } else {
        refs.hpLine.style.display = "none";
      }

      const nums = { in: input, cr: cacheRead, cw: cacheWrite, out: output };
      for (const key of ["in", "cr", "cw", "out"]) {
        const n = fmtW(nums[key]);
        refs[key].textContent = n.text;
        refs[key].title = "精确值: " + n.exact;
      }
      // 缓存写入仅在 >0 时显示（DeepSeek 官方 API 恒为 0）
      refs.cwWrap.style.display = cacheWrite > 0 ? "" : "none";

      refs.pct.textContent = (rate * 100).toFixed(1) + "%";
      // 方块仅在命中数变化时更新 class，避免重复重排
      for (let i = 0; i < BLOCKS; i++) {
        const on = i < filled;
        const block = refs.blocks[i];
        if (block.classList.contains("on") !== on) {
          block.classList.toggle("on", on);
          block.classList.toggle("off", !on);
          block.title = on ? "命中" : "未命中";
        }
      }
    }

    /** 挂载或修复 widget 位置（不在此处请求数据，避免每次 DOM 变化都发请求）。 */
    function ensure() {
      if (disposed) return;
      const textareas = Array.from(document.querySelectorAll("textarea"));
      const textarea = textareas.find((t) => t.getClientRects().length > 0) || textareas[0];
      if (!textarea) return;
      let anchor = textarea.closest('[class*="composerStack"]');
      if (!anchor) {
        anchor = textarea.parentElement?.parentElement?.parentElement?.parentElement;
      }
      if (!anchor) return;
      // 已挂载且仍在正确的锚点下：无需重建
      if (widget && widget.isConnected && widget.parentElement === anchor) return;
      mount(anchor);
      refresh();
    }

    /** 定时器驱动的数据刷新：只发一次请求、原地更新。 */
    function refresh() {
      if (disposed || fetching || !widget) return;
      fetching = true;
      fetchStats().then((stats) => {
        fetching = false;
        if (disposed || !widget) return;
        if (stats === null && lastStats !== null) return; // 请求失败：保留上次数据
        lastStats = stats;
        render(stats);
      }).catch(() => {
        fetching = false;
      });
    }

    function apply(ctx) {
      injectStyles();
      ensure();
      observer = new MutationObserver(ensure);
      observer.observe(document.documentElement, { childList: true, subtree: true });
      if (pollTimer === null) {
        pollTimer = setInterval(refresh, POLL_MS);
      }
      ctx.on("dispose", () => {
        disposed = true;
        if (observer) observer.disconnect();
        if (pollTimer !== null) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        if (widget) widget.remove();
      });
    }

    const inject = [];
    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
