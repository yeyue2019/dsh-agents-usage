// tests/test-workbuddy-chat.mjs —— WorkBuddy 对话路由接管回归（自写适配器 + 上游 shim 装配 + 探针判定）。
// 全部离线：上游客户端/凭据层打桩、shim 用真实回环端口但不触网、探针用合成答案。
import { loadLibModule, makeAssert } from "./helpers.mjs";

const assert = makeAssert();
const adapterMod = await loadLibModule("providers/workbuddy/adapter.js");
const chatMod = await loadLibModule("providers/workbuddy/chat.js");
const probeMod = await loadLibModule("providers/workbuddy/probe.js");
const { WorkBuddyAdapter } = adapterMod;

// ── 适配器纯函数：档位口径 ───────────────────────────────────────────────────
const row = (over = {}) => ({ id: "glm-5.3", name: "GLM-5.3", contextWindow: 200000, maxOutputTokens: 8192, efforts: ["low", "high", "max"], defaultEffort: "high", reasoningSupported: true, multimodal: true, ...over });
assert.deepEqual(adapterMod.supportedLevelsOf(row()), ["off", "low", "high", "max"], "可选档位 = off + 上游声明的档位");
assert.deepEqual(adapterMod.supportedLevelsOf(row({ efforts: [], reasoningSupported: false })), ["off"], "不支持思考的模型只有 off");
assert.equal(adapterMod.normalizeEffort(row(), undefined), "high", "未指名 → 路由默认档（模型支持）");
assert.equal(adapterMod.normalizeEffort(row(), "max"), "max", "显式支持的档位原样");
assert.equal(adapterMod.normalizeEffort(row({ efforts: ["low", "medium"], defaultEffort: "medium" }), undefined), "medium", "路由默认档不被该模型支持 → 用模型自己声明的默认档");
assert.equal(adapterMod.normalizeEffort(row({ efforts: ["low"], defaultEffort: undefined }), undefined), "off", "上游没声明默认档 → 不替用户选档，退回 off");
assert.equal(adapterMod.normalizeEffort(row({ efforts: [], reasoningSupported: false }), undefined), "off", "不支持思考 → off（不发 reasoning_effort）");
assert.equal(adapterMod.normalizeEffort(row(), "medium"), "medium", "显式请求不支持的档位：原样交回（由宿主如实拒绝，不悄悄降级）");

const pi = adapterMod.toPiModel(row(), "http://127.0.0.1:1/v1");
assert.equal(pi.reasoning, true, "支持思考的模型 reasoning=true");
assert.equal(pi.thinkingLevelMap.high, "high", "声明的档位映射到同名 wire 值");
assert.equal(pi.thinkingLevelMap.medium, null, "未声明的档位映射为 null（不提供）");
assert.equal(pi.thinkingLevelMap.off, "off", "off 一律提供（上游拒绝字面 off 时 shim 会删掉 → 不思考）");
assert.equal(pi.contextWindow, 200000, "上下文来自目录");
assert.equal(pi.maxTokens, 8192, "最大输出来自目录");
assert.deepEqual(pi.input, ["text", "image"], "原生多模态 → 接受图片");
assert.equal(adapterMod.toPiModel(row({ contextWindow: undefined }), "x").contextWindow, adapterMod.WORKBUDDY_FALLBACK_CONTEXT_WINDOW, "目录没给上下文 → 安全兜底（不让整条路由失效）");
assert.equal(adapterMod.toPiModel(row({ efforts: [], reasoningSupported: false, multimodal: false }), "x").reasoning, false, "不支持思考的模型 reasoning=false");

// 通告给宿主的档位信息（patch）与请求归一（normalize）
const inst = new WorkBuddyAdapter({}, () => []);
const patched = inst.patch({ provider: "workbuddy", id: "glm-5.3" }, row());
assert.deepEqual(patched.reasoning.efforts.map(e => e.id), ["off", "low", "high", "max"], "通告的档位与可选档一致");
assert.equal(patched.reasoning.defaultEffort, "high", "通告默认档 = 上游声明");
const noThink = inst.patch({ provider: "workbuddy", id: "x" }, row({ efforts: [], reasoningSupported: false }));
assert.deepEqual(noThink.reasoning.efforts.map(e => e.id), ["off"], "不支持思考的模型只通告 off");
assert.equal("defaultEffort" in noThink.reasoning, false, "只通告 off 时不带 defaultEffort（宿主不会把它物化进请求）");
assert.equal(inst.normalize({ model: "x", reasoningEffort: undefined }, row({ efforts: [], reasoningSupported: false })).reasoningEffort, "off", "请求归一：不支持思考 → off");

// ── 装配：上游 shim（真实回环端口）+ 自写适配器 ──────────────────────────────
const probeCalls = [];
const client = {
	chatStream: async () => { throw new Error("chat not exercised in this test"); },
	probeChat: async (credential, bodyJson, signal) => { probeCalls.push({ credential, body: JSON.parse(bodyJson), signal }); return { ok: false, status: 401, retryAfter: null, body: "unauthorized" }; },
	refreshToken: async () => { throw new Error("refresh not exercised"); }
};
let signedIn = true;
const store = { resolve: async () => { if (!signedIn) throw new Error("workbuddy: not signed in"); return { accessToken: "at", refreshToken: "rt", expiresAtMs: Date.now() + 3600_000, domain: "www.codebuddy.cn", uid: "u-1", source: "desktop", filePath: "d" }; } };
const announced = [];
const chat = await chatMod.createWorkBuddyChat({ client, store, onCatalogChanged: () => announced.push(true) });
try {
	const base = chat.baseUrl();
	assert.equal(base.startsWith("http://127.0.0.1:"), true, "shim 监听回环随机端口");
	assert.equal(typeof chat.token() === "string" && chat.token().length > 0, true, "进程内 bearer secret");
	assert.equal(chatMod.WORKBUDDY_CHAT_ROUTE, "workbuddy", "路由 id 为 workbuddy（与现役桥一致，保住已有会话）");
	// 未登录：shim 自己回 401（不把错误吞成 500）
	signedIn = false;
	const unauthorized = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${chat.token()}`, "content-type": "application/json" }, body: JSON.stringify({ model: "glm-5.3", messages: [{ role: "user", content: "hi" }] }) });
	assert.equal(unauthorized.status, 401, "凭据层未登录 → shim 回 401");
	signedIn = true;
	// 目录同步后 /v1/models 反映新行
	chat.applyModels([{ id: "glm-5.3", name: "GLM-5.3", contextWindow: 200000, maxTokens: 8192, reasoning: { supportedEfforts: ["low", "high"], defaultEffort: "high" } }, { id: "hy3", name: "Hy3", contextWindow: 128000, maxTokens: 4096 }]);
	const models = await (await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${chat.token()}` } })).json();
	assert.deepEqual(models.data.map(m => m.id), ["glm-5.3", "hy3"], "/v1/models 反映同步的目录");
	assert.equal(announced.length >= 1, true, "目录变更广播（选择器实时刷新）");
	// 勾选变更同样广播
	const before = announced.length;
	chat.setEnabledModelIds(["glm-5.3"]);
	assert.equal(announced.length, before + 1, "勾选变更广播");
	// 探针委托给上游 probeChat（带凭据与请求体）
	const answer = await chat.probe({ credential: { accessToken: "at" }, body: probeMod.workbuddyProbeBody("glm-5.3", "high") }, undefined);
	assert.equal(answer.status, 401, "探针返回上游答案");
	assert.equal(probeCalls[0].body.model, "glm-5.3", "探针请求体带模型");
	assert.equal(probeCalls[0].body.reasoning_effort, "high", "探针按配置带思考强度");
	assert.equal(probeCalls[0].body.stream, true, "上游要求流式");
	assert.deepEqual(probeMod.workbuddyProbeBody("hy3", undefined), { model: "hy3", messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: true }, "无默认档时不带 reasoning_effort（不编造）");
} finally {
	await chat.close();
}
let closed = false;
try { await fetch(`${chat.baseUrl()}/v1/models`); } catch { closed = true; }
assert.equal(closed, true, "close() 后回环服务关闭");

// ── 启动即有模型：initialRows（设置里存下的目录行）不必等后台同步 ───────────────
{
	const seeded = await chatMod.createWorkBuddyChat({
		client, store,
		initialRows: [
			{ id: "glm-5.3", name: "GLM-5.3", contextWindow: 200000, efforts: ["low", "high"], defaultEffort: "high", reasoningSupported: true },
			{ id: "hy3", name: "Hy3", contextWindow: 128000 },
			null,
			{ id: "" }
		],
		enabledModelIds: ["glm-5.3"],
		onCatalogChanged: () => { }
	});
	try {
		// 测试镜像里的 PiAiAdapter 桩没有 listModels；适配器通告的模型就是它手里的展示行。
		const ids = async () => seeded.adapter.rowsOf().map(row => row.id);
		assert.deepEqual(await ids(), ["glm-5.3"], "启动即通告存下的目录行（按勾选过滤，脏行丢弃）");
		seeded.applyModels([{ id: "hy4std", name: "Hy4", contextWindow: 128000, maxTokens: 4096 }]);
		assert.deepEqual(await ids(), [], "同步后换成真实名册（勾选里没有的新模型不出现）");
		seeded.setEnabledModelIds(undefined);
		assert.deepEqual(await ids(), ["hy4std"], "勾选集合回到未配置 → 服务全部");
	} finally {
		await seeded.close();
	}
}

// ── 探针判定（合成答案，不触网）──────────────────────────────────────────────
const answer = (over = {}) => ({ ok: false, status: 200, retryAfter: null, ...over });
const streamOf = text => new Response(text).body;
const probeOf = (...answers) => { const queue = [...answers]; return async () => queue.shift(); };
const verdicts = async (answers, ids = ["m1"], options = {}) => (await probeMod.probeWorkBuddyModels(probeOf(...answers), ids, options)).map(r => r.verdict);

assert.deepEqual(await verdicts([answer({ ok: true, response: { body: streamOf("data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n") } })]), ["available"], "上游开始回答 → 可用");
assert.deepEqual(await verdicts([answer({ ok: true, response: { body: streamOf("") } })]), ["unknown"], "流没有输出 → 本次未测出");
assert.deepEqual(await verdicts([answer({ status: 401, body: "unauthorized" }), answer({ ok: true, response: { body: streamOf("x") } })], ["m1", "m2"]), ["auth"], "401 → 凭据被拒且整批即停");
assert.deepEqual(await verdicts([answer({ status: 429, body: "slow" })]), ["rate_limited"], "429 → 被限流");
assert.deepEqual(await verdicts([answer({ status: 404, body: "no model" })]), ["unsupported"], "404 → 上游不提供");
assert.deepEqual(await verdicts([answer({ status: 400, body: '{"code":11128,"msg":"request illegal"}' })]), ["unknown"], "渠道校验（11128）与模型无关 → 本次未测出");
assert.deepEqual(await verdicts([answer({ status: 503, body: "bad gateway" })]), ["unknown"], "5xx → 本次未测出");
const timedOut = await probeMod.probeWorkBuddyModels((id, effort, signal) => new Promise((_, reject) => { signal.addEventListener("abort", () => reject(new Error("aborted"))); }), ["m1"], { timeoutMs: 20 });
assert.equal(timedOut[0].verdict, "unknown", "超时 → 本次未测出");
assert.equal(timedOut[0].detail.includes("no answer within"), true, "超时结论写明等待时长");

assert.summary();
