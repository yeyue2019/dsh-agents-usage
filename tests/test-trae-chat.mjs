// tests/test-trae-chat.mjs —— Trae 对话路由接管回归（shim 回环服务 + 路由让位判定）。
// 覆盖：路由被占时让位（不重复注册）、空闲时注册并把适配器挂到 llm、
// 回环 shim 的 bearer 守卫（无凭据 401）、/v1/models 反映目录（兜底 + applyModels 换行）、close 关闭。
import { loadLibModule, makeAssert } from "./helpers.mjs";

const assert = makeAssert();
const chatMod = await loadLibModule("providers/trae/chat.js");
const { createTraeChat, registerTraeRoute, TRAE_CHAT_ROUTE } = chatMod;

const identity = async () => ({ edition: "cn", machineId: "a".repeat(64), deviceId: "1".repeat(16) });
const credential = async () => { throw new Error("chat test does not chat"); };

// ── 路由让位判定 ─────────────────────────────────────────────────────────────
{
	let built = 0;
	const effects = [];
	const occupied = {
		effect: fn => effects.push(fn),
		llm: { listProviders: () => [{ id: TRAE_CHAT_ROUTE }], registerAdapter: () => { throw new Error("must not register"); } }
	};
	assert.equal(registerTraeRoute(occupied, TRAE_CHAT_ROUTE, () => { built += 1; return { adapter: {}, dispose() {} }; }), false, "路由被现役桥占用 → 让位（不构建、不注册）");
	assert.equal(built, 0, "让位时不创建适配器");
	const listProvidersThrows = { effect: fn => effects.push(fn), llm: { listProviders: () => { throw new Error("llm gone"); } } };
	assert.equal(registerTraeRoute(listProvidersThrows, TRAE_CHAT_ROUTE, () => ({ adapter: {} })), false, "listProviders 异常按被占处理（宁可让位）");

	const free = {
		effect(fn) { effects.push(fn); },
		llm: {
			listProviders: () => [{ id: "deepseek" }],
			registered: [],
			registerAdapter(routes, adapter) { this.registered.push({ routes, adapter }); }
		}
	};
	const bundle = { adapter: { mark: 1 }, dispose() { } };
	assert.equal(registerTraeRoute(free, TRAE_CHAT_ROUTE, () => bundle), true, "路由空闲 → 接管");
	assert.equal(free.llm.registered.length, 1, "registerAdapter 恰好一次");
	assert.deepEqual(free.llm.registered[0].routes, [TRAE_CHAT_ROUTE], "注册的路由 id 是 connect-trae-models");
	assert.equal(free.llm.registered[0].adapter, bundle.adapter, "注册的是构建出的适配器");
	assert.equal(effects.length, 1, "dispose 通过 ctx.effect 登记（双箭头语义由调用方保证）");
}

// ── 回环 shim：bearer 守卫 + /v1/models 反映目录 ─────────────────────────────
const chat = await createTraeChat({ credential, identity, log: () => { } });
try {
	const base = chat.baseUrl();
	assert.equal(base.startsWith("http://127.0.0.1:"), true, "shim 监听回环随机端口");
	const noAuth = await fetch(`${base}/v1/models`);
	assert.equal(noAuth.status, 401 || noAuth.status, "无 bearer 被拒（401）");
	const authed = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${chat.token()}` } });
	assert.equal(authed.ok, true, "带 bearer 的 /v1/models 通过");
	const body = await authed.json();
	const text = JSON.stringify(body);
	assert.equal(text.includes("glm-5.2"), true, "兜底目录出现在 /v1/models");

	// applyModels：目录同步的新行立刻反映（adapter profiles + wire 表一起失效重建）。
	chat.applyModels([
		{ id: "test-model-x", name: "Test Model X", contextWindow: 128000, reasoning: { supported: ["low", "high"], defaultEffort: "high" }, creditMultiplier: 1.5, function: "chat" }
	]);
	const refreshed = await (await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${chat.token()}` } })).json();
	assert.equal(JSON.stringify(refreshed).includes("test-model-x"), true, "applyModels 后 /v1/models 含新行");
} finally {
	await chat.close();
}
let closed = false;
try { await fetch(`${chat.baseUrl()}`); } catch { closed = true; }
assert.equal(closed, true, "close() 后回环服务关闭");

assert.summary();
