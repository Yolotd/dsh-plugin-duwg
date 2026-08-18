/**
 * 每日用量统计 (duwg) — Host 半。
 * 基于用户提供的 duwg-host.js 适配为正式 Cordis 插件：
 *   - 拦截 `llm/stream` 瀑布流，聚合"当天" Token 用量（同一流只计一次）；
 *   - `harness.handle('usage-stats')` 适配为 HTTP 路由 `GET /duwg/usage-stats`；
 *   - 增强：按天持久化到 $DSH_HOME/storages/duwg/usage.json（跨进程保留）。
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** 稳定 Cordis 插件名（idPrefix: duwg）。 */
const name = "duwg";
/** 需要的服务：webServer（usage-stats 路由）。 */
const inject = ["webServer"];

/** 数据文件：$DSH_HOME/storages/duwg/usage.json。 */
function dataFilePath() {
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  return join(home, "storages", "duwg", "usage.json");
}

function apply(ctx) {
  // —— 用户代码（duwg-host.js）：当天用量桶，跨天自动重置 ——
  // 日期统一补零（YYYY-MM-DD），保证与历史数据格式一致
  const pad = (n) => String(n).padStart(2, "0");
  const todayKey = () => {
    const d = new Date();
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  };
  const fresh = () => ({
    date: todayKey(),
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    balanceMax: 0,
    calls: 0,
  });
  let bucket = fresh();
  const roll = () => {
    if (bucket.date !== todayKey()) bucket = fresh();
  };
  const accumulate = (usage) => {
    if (!usage) return;
    roll();
    bucket.input += Number(usage.inputTokens) || 0;
    bucket.output += Number(usage.outputTokens) || 0;
    bucket.cacheRead += Number(usage.cacheReadTokens) || 0;
    bucket.cacheWrite += Number(usage.cacheWriteTokens) || 0;
    // 网关透传的金额字段（usage.cost，来自适配器 pickCost 透传）
    const cost = Number(usage.cost);
    if (Number.isFinite(cost) && cost !== 0) bucket.cost += cost;
    bucket.calls += 1;
  };

  // —— 用户代码：拦截每一次模型调用流，采集 usage 块（同一流只计一次）——
  ctx.on("llm/stream", async function* (options, next) {
    const stream = await next();
    let seen = false;
    for await (const chunk of stream) {
      if (!seen && chunk && chunk.type === "usage") {
        seen = true;
        accumulateP(chunk.usage);
      }
      yield chunk;
    }
  });

  // —— 适配层：持久化（启动读回当天，进程退出/定期落盘）——
  const save = () => {
    try {
      const file = dataFilePath();
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ bucket }, null, 2), "utf8");
    } catch (err) {
      ctx.logger?.warn?.("duwg: persist failed: " + String(err?.message ?? err));
    }
  };
  // 兼容旧数据：历史文件里的日期可能未补零（如 2026-8-18），归一化后比对
  const normalizeDate = (s) => {
    if (typeof s !== "string") return s;
    const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    return m ? m[1] + "-" + pad(m[2]) + "-" + pad(m[3]) : s;
  };
  try {
    const file = dataFilePath();
    if (existsSync(file)) {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      if (saved?.bucket?.date && normalizeDate(saved.bucket.date) === bucket.date) {
        bucket = saved.bucket;
        bucket.cost = Number(bucket.cost) || 0;
        bucket.balanceMax = Number(bucket.balanceMax) || 0;
      }
    }
  } catch {
    /* 忽略损坏的历史文件 */
  }
  let saveTimer = null;
  const scheduleSave = () => {
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      save();
    }, 800);
  };
  // accumulate 后延迟落盘（包装原 accumulate：保留用户逻辑，追加持久化）
  const accumulateP = (usage) => {
    accumulate(usage);
    scheduleSave();
  };
  ctx.on("dispose", () => {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    save();
  });

  // —— 适配层：DeepSeek 账户余额查询（GET /user/balance，带 60s 缓存）——
  const BALANCE_URL = "https://api.deepseek.com/user/balance";
  const BALANCE_TTL_MS = 60000;
  let balanceCache = null; // { value, currency, at }
  const fetchBalance = async () => {
    try {
      const credentials = ctx.get("credentials");
      if (credentials === undefined) return null;
      const cred = await credentials.resolve("DEEPSEEK_API_KEY");
      if (!cred || !cred.value) return null;
      const res = await fetch(BALANCE_URL, {
        headers: { authorization: "Bearer " + cred.value, accept: "application/json" },
      });
      if (!res.ok) return null;
      const json = await res.json();
      const info = json?.balance_infos?.[0];
      if (!info || info.total_balance === undefined) return null;
      return {
        value: String(info.total_balance),
        currency: String(info.currency ?? "CNY"),
      };
    } catch {
      return null;
    }
  };
  const refreshBalance = async () => {
    if (balanceCache !== null && Date.now() - balanceCache.at <= BALANCE_TTL_MS) return;
    const fresh = await fetchBalance();
    if (fresh !== null) {
      balanceCache = { ...fresh, at: Date.now() };
      // 血条上限：当天第一次读到的余额即上限；之后读到更高值（如充值）则抬高上限
      const v = Number(fresh.value);
      if (Number.isFinite(v) && v > 0) {
        if (bucket.balanceMax <= 0 || v > bucket.balanceMax) {
          bucket.balanceMax = v;
          scheduleSave();
        }
      }
    }
  };

  // —— 适配层：harness.handle('usage-stats') → GET /duwg/usage-stats ——
  ctx.effect(() => ctx.webServer.register({
    kind: "prefix",
    path: "/duwg",
    handler: async (req, res) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405);
        res.end();
        return;
      }
      const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
      if (pathname !== "/duwg/usage-stats") {
        res.writeHead(404);
        res.end();
        return;
      }
      // 用户 handle 的返回值（纯 JSON 标量）
      roll();
      await refreshBalance();
      const payload = {
        date: bucket.date,
        input: bucket.input,
        output: bucket.output,
        cacheRead: bucket.cacheRead,
        cacheWrite: bucket.cacheWrite,
        total: bucket.input + bucket.output + bucket.cacheRead + bucket.cacheWrite,
        cost: Number(bucket.cost) || 0,
        calls: bucket.calls,
        balanceMax: Number(bucket.balanceMax) || 0,
        ...(balanceCache !== null ? { balance: { value: balanceCache.value, currency: balanceCache.currency } } : {}),
      };
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(payload));
    },
  }), "duwg: route");
}

export { apply, inject, name };
