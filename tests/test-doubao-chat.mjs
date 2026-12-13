// tests/test-doubao-chat.mjs —— 豆包对话路由接管回归（shim 回环服务 + 探针判定）。
// 覆盖：装配（回环端口 / bearer 守卫）、close 关闭、探针判定六种结论与「凭据被拒即停」、
// 超时归「本次未测出」。全部离线：凭据注入、家目录沙箱、探针用合成 Response。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLibModule, makeAssert } from "./helpers.mjs";

const assert = makeAssert();
// 豆包上游 homeDir() 读 USERPROFILE：沙箱化，绝不触碰真实凭据/缓存。
const SANDBOX_HOME = mkdtempSync(join(tmpdir(), "doubao-chat-home-"));
const REAL_USERPROFILE = process.env.USERPROFILE;
process.env.USERPROFILE = SANDBOX_HOME;

const chatMod = await loadLibModule("providers/doubao/chat.js");
const probeMod = await loadLibModule("providers/doubao/probe.js");

// ── 装配：回环 shim + bearer 守卫 ────────────────────────────────────────────
const chat = await chatMod.createDoubaoChat({
	resolveCredentials: () => ({ ok: true, header: "sessionid=fixture", pairs: new Map([["sessionid", "fixture"]]) })
});
try {
	const base = chat.baseUrl();
	assert.equal(base.startsWith("http://127.0.0.1:"), true, "shim 监听回环随机端口");
	assert.equal(typeof chat.token() === "string" && chat.token().length > 0, true, "进程内 bearer secret");
	const noAuth = await fetch(`${base}/healthz`);
	assert.equal(noAuth.status, 401, "无 bearer 被拒（401）");
	const authed = await fetch(`${base}/healthz`, { headers: { authorization: `Bearer ${chat.token()}` } });
	assert.equal(authed.ok, true, "带 bearer 的 /healthz 通过");
	assert.equal(chatMod.DOUBAO_CHAT_ROUTE, "doubao", "路由 id 为 doubao（与现役桥一致，保住已有会话）");
	assert.equal(typeof chat.probe, "function", "探针入口存在（走 shim 的 OpenAI 兼容端点）");
	assert.equal(typeof chat.setEnabledModelIds === "function" && typeof chat.invalidate === "function", true, "勾选与目录变更入口存在");
} finally {
	await chat.close();
}
let closed = false;
try { await fetch(`${chat.baseUrl()}/healthz`); } catch { closed = true; }
assert.equal(closed, true, "close() 后回环服务关闭");

// ── 探针判定（合成 Response，不触网）──────────────────────────────────────────
const res = (status, text) => new Response(text, { status });
const chatOf = (...responses) => { const queue = [...responses]; return { probe: async () => queue.shift() }; };
const verdicts = async (responses, ids = ["m1"], options = {}) => (await probeMod.probeDoubaoModels(chatOf(...responses), ids, options)).map(row => row.verdict);
const sse = payload => `data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`;
const DONE_ONLY = "data: [DONE]\n\n";

assert.deepEqual(await verdicts([res(200, sse({ choices: [{ delta: { content: "hi" } }] }))]), ["available"], "有内容 → 可用");
assert.deepEqual(await verdicts([res(200, sse({ error: { message: "滑块验证", type: "RISK_CHALLENGE" } }))]), ["rate_limited"], "风控滑块 → 被限流");
assert.deepEqual(await verdicts([res(200, sse({ error: { message: "额度", type: "RATE_LIMIT" } }))]), ["rate_limited"], "额度用尽 → 被限流");
assert.deepEqual(await verdicts([res(200, sse({ error: { message: "boom", type: "SERVER" } }))]), ["unknown"], "服务端错误帧 → 本次未测出（不冤枉模型）");
assert.deepEqual(await verdicts([res(200, sse({ error: { message: "策略", type: "CONTENT_BLOCKED" } }))]), ["unknown"], "策略拒绝 → 本次未测出");
assert.deepEqual(await verdicts([res(200, DONE_ONLY)]), ["unknown"], "流结束无输出 → 本次未测出");
assert.deepEqual(await verdicts([res(401, JSON.stringify({ error: { message: "Doubao is not signed in" } })), res(200, sse({ choices: [{ delta: { content: "x" } }] }))], ["m1", "m2"]), ["auth"], "401 → 凭据被拒且整批即停");
assert.deepEqual(await verdicts([res(429, JSON.stringify({ error: { message: "额度已用尽" } })), res(200, sse({ choices: [{ delta: { content: "x" } }] }))], ["m1", "m2"]), ["rate_limited", "available"], "429 → 被限流，继续测下一个");
assert.deepEqual(await verdicts([res(404, "{}")]), ["unsupported"], "404 → 上游不提供");
assert.deepEqual(await verdicts([res(503, "{}")]), ["unknown"], "5xx → 本次未测出");
// 超时：signal abort → 归「本次未测出」并写明时长。
const slow = { probe: (request, signal) => new Promise((_, reject) => { signal.addEventListener("abort", () => reject(new Error("aborted"))); }) };
const timedOut = await probeMod.probeDoubaoModels(slow, ["m1"], { timeoutMs: 20 });
assert.equal(timedOut[0].verdict, "unknown", "超时 → 本次未测出");
assert.equal(timedOut[0].detail.includes("no answer within"), true, "超时结论写明等待时长");
// 思考强度：按目录行默认档传（未配置时用上游默认档 high）。
const seen = [];
const spy = { probe: async request => { seen.push(request); return res(200, sse({ choices: [{ delta: { content: "x" } }] })); } };
await probeMod.probeDoubaoModels(spy, ["m1"], { effortOf: id => (id === "m1" ? "mid" : undefined) });
assert.equal(seen[0].reasoningEffort, "mid", "探针带上目录行的默认思考强度");
await probeMod.probeDoubaoModels(spy, ["m2"], {});
assert.equal(seen[1].reasoningEffort, probeMod.DOUBAO_DEFAULT_EFFORT, "未配置时用上游默认档 high");

// ── 清理 ────────────────────────────────────────────────────────────────────
process.env.USERPROFILE = REAL_USERPROFILE;
try { rmSync(SANDBOX_HOME, { recursive: true, force: true }); } catch { }

assert.summary();
