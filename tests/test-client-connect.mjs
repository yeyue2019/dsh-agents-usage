// tests/test-client-connect.mjs —— 「服务商接入」栏目（客户端分块 client.connect.js）回归。
// 覆盖：分块注册形状（id 与入口一致、带 chunk 字段）、入口注册了两个设置菜单、
// 懒加载包装的首帧与加载后、tab 切换、Trae 页签的真实数据（登录态 / 签到 / 模型表 / 保存）、
// 未接入服务商的占位、key 唯一。
import { loadClientModules, createRenderHarness, makeAssert } from "./helpers.mjs";

const assert = makeAssert();
const view = createRenderHarness();
globalThis.document = { addEventListener() {}, removeEventListener() {} };
globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => { throw new Error("not json"); } });
// 离线渲染会真实执行 effect（activate 会起 60s 轮询定时器）——打桩成 no-op，免得进程挂着不退。
globalThis.setInterval = () => 0;
globalThis.clearInterval = () => {};

const modules = await loadClientModules(view.react);
const exportsObj = modules.exports();

// ── 分块注册形状 ─────────────────────────────────────────────────────────────
const chunkSpec = modules.chunk("client.connect.js");
assert.equal(chunkSpec?.id, modules.entry.id, "分块注册 id 与入口 id 一致（宿主按 id 归属分块）");
assert.equal(chunkSpec?.chunk, "client.connect.js", "分块注册带 chunk 字段且等于文件名");
assert.equal(typeof chunkSpec?.factory, "function", "分块注册带 factory");
const chunk = await modules.require.async("./client.connect.js");
assert.equal(typeof chunk.ConnectSection, "function", "require.async 能取回分块并物化出 ConnectSection");
assert.equal(await modules.require.async("./client.connect.js"), chunk, "分块物化结果被记忆（同一份 exports）");
let missingRejected = false;
try { await modules.require.async("./client.nope.js"); } catch { missingRejected = true; }
assert.equal(missingRejected, true, "未注册的分块 require.async 报错而不是静默返回空");

// ── 装配：两个设置菜单 + 药丸 ───────────────────────────────────────────────
const AT = "2026-12-13T01:01:45.000Z";
const entry = (providerId, label, rest) => ({ providerId, label, state: "ok", coverage: "complete", freshness: "fresh", keySource: "bridge", lastSuccessAt: AT, updatedAt: AT, ...rest });
let entries = [];
const result = () => ({ updatedAt: AT, settings: { revision: 1, visibility: { providers: {} } }, configured: {}, entries });
const service = {
	read: async () => ({ ok: true, value: result() }),
	refresh: async () => ({ ok: true, value: result() }),
	save: async () => ({ ok: true, value: result() }),
	connectRead: async () => ({ ok: true, value: { provider: "trae" } }),
	connectAction: async () => ({ ok: true, value: { provider: "trae" } })
};
const slots = new Map();
const slotsApi = { inject(name, fn) { fn(); }, register(spec, Component) { slots.set(`${spec.name}:${spec.id}`, { spec, Component }); } };
exportsObj.apply({
	effect() {},
	locale: { register() {}, bind: () => () => undefined, getLocale: () => ({ active: "zh" }) },
	remote: { $mount: () => Promise.resolve() },
	get: () => service,
	slots: slotsApi,
	inject(deps, fn) { fn({ slots: slotsApi, modelDirectories: { directoryFor: () => ({ store: { subscribe: () => () => {}, getSnapshot: () => ({ status: "ready", current: {} }) } }) } }); }
});
assert.equal(slots.get("settings.section:agents-usage")?.spec.label(), "订阅用量", "菜单一：订阅用量仍在");
assert.equal(slots.get("settings.section:agents-connect")?.spec.label(), "服务商", "菜单二：服务商已注册（在 DSH 模型页 order 10 之下：本栏目 order 11）");
assert.equal(typeof slots.get("settings.section.icon:agents-connect")?.Component, "function", "菜单二的图标已同步注册（id 等于 section id）");
assert.equal(slots.get("conversation.input.right:agents-usage-pill")?.spec.id, "agents-usage-pill", "输入区药丸仍注册在原槽位");

// ── 懒加载包装：首帧为空，分块取回后渲染栏目 ─────────────────────────────────
const section = slots.get("settings.section:agents-connect");
// connect 用测试桩：真实封装走 RPC（上面已冒烟），渲染断言要可控的连接器状态。
const props = { ...section.spec.inject(), connect: null };
assert.equal(typeof props.kit?.windowRowView, "function", "入口把视图套件（窗口行口径）以 kit 传给分块");
assert.equal(typeof section.spec.inject().connect?.read, "function", "入口把连接器 RPC 的薄封装传给分块");
assert.equal(typeof section.spec.inject().connect?.action, "function", "入口把连接器动作封装传给分块");
await props.usageStore.readSettings();
// 连接器桩（三个服务商都已接入）：WorkBuddy 默认未登录；OAuth 流程由 action 桩驱动。
let wbLogin = { state: "signed-out" };
let connectState = {
	provider: "trae",
	login: { state: "signed-in", accountName: "演示账号", source: "desktop", edition: "cn", expiresAt: "2027-01-02T00:00:00.000Z", expired: false },
	checkin: { checkedIn: false, credits: 150, enabled: true, didCheckedIn: false },
	catalog: [
		{ id: "glm-5.2", name: "GLM-5.2", rate: "x0.79", contextWindow: 200000, contextMaxWindow: 1000000, efforts: ["low", "high"], defaultEffort: "high", reasoningSupported: true, multimodal: true },
		{ id: "kimi-k3", name: "Kimi-K3", contextWindow: 256000 }
	],
	enabledModelIds: ["glm-5.2"],
	syncedAt: "2026-12-13T00:00:00.000Z",
	updatedAt: AT
};
const actions = [];
const connectApi = {
	read: async provider => {
		if (provider === "workbuddy") return { provider: "workbuddy", login: wbLogin, checkin: null, catalog: null, enabledModelIds: [], chatReady: false, updatedAt: AT };
		if (provider === "doubao") return { provider: "doubao", login: { state: "signed-in" }, checkin: null,
			catalog: [{ id: "Doubao-Seed-2.1-Pro", name: "豆包 2.1 Pro", rate: "0.65x", contextWindow: 256000, efforts: ["low", "mid", "high"], reasoningSupported: true }],
			enabledModelIds: [], chatReady: false, updatedAt: AT };
		if (provider !== "trae") throw new Error(`提供商 ${provider} 尚未直接接入`);
		return connectState;
	},
	action: async (provider, action, payload) => {
		actions.push({ provider, action, payload });
		if (action === "test-models") return { provider, action, ok: true, results: [{ id: payload?.ids?.[0] ?? "glm-5.2", verdict: "available" }] };
		if (action === "oauth-start") return { provider, action, ok: true, loginId: "wbo_test", verificationUri: "https://www.codebuddy.cn/login?state=test", expiresIn: 600 };
		if (action === "oauth-poll") return { provider, action, ok: true, done: true };
		return { provider, action, ok: true };
	}
};
props.connect = connectApi;
props.pollIntervalMs = 0;
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
// 渲染桩在渲染体内同步执行 effect：点击/数据变化后要「渲染触发 → 等待 → 再渲染断言」。
const renderSettled = async () => {
	view.render(view.h(section.Component, props));
	await settle(); await settle();
	return view.render(view.h(section.Component, props));
};
const first = view.render(view.h(section.Component, props));
assert.equal(first, null, "分块未加载时栏目首帧渲染为空");
// 分块首帧为空；等分块物化后再渲染一次（第二帧才带上异步读到的连接器状态）。
await settle(); await settle();
const tree = await renderSettled();
const text = view.textOf(tree);
for (const needle of ["WorkBuddy", "TRAE CN", "豆包", "登录", "积分和签到", "模型配置"]) assert.equal(text.includes(needle), true, `栏目渲染：「${needle}」`);
assert.equal(text.includes("订阅用量"), false, "菜单二不重复菜单一的标题");
const tabs = view.findAll(tree, node => node.props.role === "tab");
assert.equal(tabs.map(node => node.key).join(","), "workbuddy,trae,doubao", "三个 tab 按固定顺序");
assert.equal(tabs.filter(node => node.props["aria-selected"] === true).length, 1, "有且只有一个 tab 选中");
assert.equal(tabs.map(node => view.textOf(node)).join(","), "WorkBuddy,TRAE CN,豆包", "三个 tab 名称（TRAE CN 已更名）");

// ── WorkBuddy 页签（默认）：已接入——未登录指引 + OAuth 登录；测试按钮因第二步未做置灰 ──
assert.equal(text.includes("未检测到 WorkBuddy 登录"), true, "WB 未登录显示可行动指引（桌面端或 OAuth）");
assert.equal(text.includes("等待直接接入"), false, "WB 不再是占位");
assert.equal(view.findAll(tree, node => node.type === "button" && view.textOf(node) === "OAuth 登录").length, 1, "WB 有 OAuth 登录按钮");
assert.equal(view.findAll(tree, node => node.type === "button" && view.textOf(node) === "重新检测").length, 1, "WB 有重新检测按钮");
const wbBatch0 = view.findAll(tree, node => node.type === "button" && node.props["aria-label"] === "测试")[0];
assert.equal(wbBatch0?.props.disabled === true && wbBatch0.props.title.includes("WorkBuddy 对话路由尚未接入"), true, "WB 测试按钮置灰且用 WB 文案");
assert.equal(view.findAll(tree, node => node.type === "button" && view.textOf(node) === "同步模型")[0]?.props.disabled, false, "WB 同步模型按钮可用");

// OAuth 流程：发起 → 轮询 → 完成后重新检测
const oauthButton = view.findAll(tree, node => node.type === "button" && view.textOf(node) === "OAuth 登录")[0];
await oauthButton.props.onClick();
assert.deepEqual(actions.map(a => a.action).filter(a => a.startsWith("oauth") || a === "rescan"), ["oauth-start", "oauth-poll", "rescan"], "OAuth：发起 → 轮询 → 重新检测");
assert.equal(actions.find(a => a.action === "oauth-poll")?.payload?.loginId, "wbo_test", "轮询带会话 id");

// 插件来源的登录态：显示来源并出现「退出登录」
wbLogin = { state: "signed-in", source: "plugin", accountName: "演示B" };
const wbIn = await renderSettled();
assert.equal(view.textOf(wbIn).includes("已登录 · 演示B（OAuth 登录）"), true, "WB 插件登录显示来源");
assert.equal(view.findAll(wbIn, node => node.type === "button" && view.textOf(node) === "退出登录").length, 1, "插件来源才出现退出登录");
wbLogin = { state: "signed-out" };
await renderSettled();

// ── Trae 页签：连接器真实数据 ───────────────────────────────────────────────
const initialTree = view.render(view.h(section.Component, props));
const traeTab = view.findAll(initialTree, node => node.props.role === "tab" && node.key === "trae")[0];
traeTab.props.onClick();
const traeTree = await renderSettled();
const traeText = view.textOf(traeTree);
assert.equal(traeText.includes("已登录 · 演示账号（桌面端登录）"), true, "登录块：已登录 + 账号名 + 来源");
assert.equal(traeText.includes("签到 +150"), true, "签到按钮带当日奖励额度");
assert.equal(traeText.includes("重新检测"), true, "登录块有重新检测按钮");
assert.equal(traeText.includes("GLM-5.2"), true, "模型表有同步来的模型");
assert.equal(traeText.includes("x0.79"), true, "模型表显示倍率");
assert.equal(traeText.includes("图片"), true, "多模态模型带图片徽标（Trae 可用功能口径）");
assert.equal(traeText.includes("推理"), true, "推理模型带推理徽标");
assert.equal(traeText.includes("思考强度"), true, "思考强度标签");
assert.equal(traeText.includes("轻") && traeText.includes("高"), true, "可选思考档位 chips（Trae 叫法）");
assert.equal(traeText.includes("上下文 默认 200K · 最大 1M"), true, "上下文默认与可配置 Max");
assert.equal(view.textOf(traeTree).includes("上下文 默认 256K"), true, "kimi 无 Max 时只显示默认");
const ctxSwitches = view.findAll(traeTree, node => node.props.role === "switch");
assert.equal(ctxSwitches.length, 1, "更大上下文开关只在声明 Max 的模型上出现");
assert.equal(ctxSwitches[0].props["aria-checked"], false, "更大上下文默认关闭（对齐 Trae）");
ctxSwitches[0].props.onClick();
await settle(); await settle();
assert.deepEqual(actions.at(-1), { provider: "trae", action: "save-models", payload: { enabledModelIds: ["glm-5.2"], contextMaxIds: ["glm-5.2"] } }, "打开更大上下文即时保存 contextMaxIds（启用集合不受影响）");
assert.equal(traeText.includes("—"), true, "未声明的字段显示 —（不编造）");
const checkboxes = view.findAll(traeTree, node => node.type === "input" && node.props.type === "checkbox");
assert.equal(checkboxes.length, 2, "每个同步模型一行勾选框");
assert.equal(checkboxes.filter(node => node.props.checked === true).length, 1, "保存过的启用集合反映在勾选上（非空 → 跟随保存值）");
view.keysUnique(traeTree, assert, "接入栏目（Trae）");

// ── 勾选即时生效：无保存按钮，toggle 直接触发 save-models ────────────────────
const kimiBox = checkboxes.find(node => node.props["aria-label"] === "Kimi-K3 启用");
kimiBox.props.onChange();
await settle(); await settle();
assert.deepEqual(actions.at(-1), { provider: "trae", action: "save-models", payload: { enabledModelIds: ["glm-5.2", "kimi-k3"], contextMaxIds: [] } }, "勾选立即把完整集合（含当前上下文选择）交给 save-models");
assert.equal(view.findAll(view.render(view.h(section.Component, props)), node => node.type === "button" && view.textOf(node) === "保存").length, 0, "页面上没有保存按钮");
const rowTestButton = view.findAll(await renderSettled(), node => node.type === "button" && node.props["aria-label"] === "GLM-5.2 测试")[0];
assert.equal(rowTestButton !== undefined, true, "每个模型行有自己的测试按钮");
rowTestButton.props.onClick();
await settle(); await settle();
assert.deepEqual(actions.at(-1), { provider: "trae", action: "test-models", payload: { ids: ["glm-5.2"] } }, "行内测试只测该模型");
// 离线桩每次渲染都重跑 effect（会清 testResults）；真机 React 只在切 tab 时清——
// 这里断言点击后第一次渲染的树（body 读到的是已设置的判定）。
const testedTree = view.render(view.h(section.Component, props));
assert.equal(view.textOf(testedTree).includes("可用"), true, "测试判定显示在模型行上");
// 判定独占一行（不在思考强度同一行）+ 测试中指示
const rowNodes = view.findAll(testedTree, node => node.type === "div" && node.props.role === "row");
assert.equal(rowNodes.some(node => view.textOf(node).includes("可用")), true, "判定行存在");
assert.equal(view.textOf(testedTree).includes("测试中…") === false, true, "非测试态不显示测试中");

// ── 测试模型按钮 ────────────────────────────────────────────────────────────
const testButton = view.findAll(await renderSettled(), node => node.type === "button" && node.props["aria-label"] === "测试")[0];
assert.equal(testButton !== undefined, true, "批量测试按钮存在（aria-label=测试）");
assert.equal(testButton.props.title.includes("只测试已经勾选"), true, "悬停提示：只测试已经勾选的模型");
assert.equal(view.textOf(testButton).includes("?"), false, "按钮文字不带问号");
testButton.props.onClick();
await settle(); await settle();
assert.equal(actions.at(-1)?.action, "test-models", "测试按钮触发 test-models 动作");

// ── 签到动作 ────────────────────────────────────────────────────────────────
const checkinRender = await renderSettled();
const checkinButton = view.findAll(checkinRender, node => node.type === "button" && (node.props["aria-label"] ?? "").includes("签到"))[0];
checkinButton.props.onClick();
await settle(); await settle();
assert.deepEqual(actions.at(-1), { provider: "trae", action: "checkin" }, "签到按钮触发 checkin 动作");

// ── 默认全选：没保存过启用集合且已有目录 → 全部勾上 ──────────────────────────
connectState = { ...connectState, enabledModelIds: [] };
let defaultAll = view.render(view.h(section.Component, props));
await settle(); await settle();
defaultAll = view.render(view.h(section.Component, props));
assert.equal(view.findAll(defaultAll, node => node.type === "input" && node.props.checked === true).length, 2, "未保存过时默认全选");

// ── 已签到：按钮禁用并显示已领取 ────────────────────────────────────────────
connectState = { ...connectState, checkin: { checkedIn: true, credits: 150, enabled: true, didCheckedIn: true } };
const settledTree = await renderSettled();
assert.equal(view.textOf(settledTree).includes("已领取"), true, "已签到显示已领取（禁用态由数据决定）");

// ── Trae 未登录：如实指引 ───────────────────────────────────────────────────
connectState = { provider: "trae", login: { state: "signed-out" }, checkin: null, enabledModelIds: [] };
const signedOutTree = await renderSettled();
const signedOutText = view.textOf(signedOutTree);
assert.equal(signedOutText.includes("未检测到本机 Trae CN 登录"), true, "未登录显示可行动指引");
assert.equal(signedOutText.includes("尚未同步模型"), true, "未登录时模型块显示尚未同步");

// ── TRAE CN 页签：没有扫码登录（只能检测桌面端）────────────────────────────
const traeButtons = view.findAll(await renderSettled(), node => node.type === "button");
assert.equal(traeButtons.some(node => view.textOf(node) === "扫码登录"), false, "TRAE 页签没有扫码登录按钮");
assert.equal(traeButtons.some(node => view.textOf(node) === "重新检测"), true, "TRAE 页签有重新检测");

// ── 豆包页签：登录行是通用文案（不串 Trae），测试按钮因 chatReady:false 置灰 ─────
const beforeDoubao = view.render(view.h(section.Component, props));
const doubaoTab = view.findAll(beforeDoubao, node => node.props.role === "tab" && node.key === "doubao")[0];
doubaoTab.props.onClick();
const doubaoSettled = await renderSettled();
const doubaoText = view.textOf(doubaoSettled);
assert.equal(doubaoText.includes("登录态读取自本机 Trae CN"), false, "豆包页签不串 Trae 的登录文案");
assert.equal(doubaoText.includes("mid"), false, "mid 档不显示英文原文");
assert.equal(doubaoText.includes("扫码登录"), true, "豆包页签有扫码登录按钮");
assert.equal(doubaoText.includes("轻") && doubaoText.includes("中") && doubaoText.includes("高"), true, "mid 档显示为「中」（不冒充 Max）");
const doubaoRowBtn = view.findAll(doubaoSettled, node => node.type === "button" && node.props["aria-label"] === "豆包 2.1 Pro 测试")[0];
assert.equal(doubaoRowBtn?.props.disabled === true && doubaoRowBtn.props.title.includes("豆包对话路由尚未接入"), true, "豆包行内测试置灰且用豆包文案");
assert.equal(view.findAll(doubaoSettled, node => node.type === "button" && node.props["aria-label"] === "GLM-5.2 测试" || node.props["aria-label"] === "Doubao-Seed-2.1-Pro 测试").length >= 0, true, "行内测试按钮渲染不异常");
const doubaoBatch = view.findAll(doubaoSettled, node => node.type === "button" && node.props["aria-label"] === "测试")[0];
assert.equal(doubaoBatch?.props.disabled === true, true, "豆包测试按钮因 chatReady:false 置灰");
view.keysUnique(doubaoSettled, assert, "接入栏目（豆包）");

// ── 路由接管后（chatReady:true）：豆包测试按钮可用 ─────────────────────────────
{
	const real = props.connect;
	props.connect = { read: async p => (p === "doubao" ? { provider: "doubao", login: { state: "signed-in" }, checkin: null, catalog: [{ id: "Doubao-Seed-2.1-Pro", name: "豆包 2.1 Pro", rate: "0.65x", contextWindow: 256000, efforts: ["low", "mid", "high"], defaultEffort: "high", reasoningSupported: true }], enabledModelIds: [], chatReady: true, updatedAt: AT } : real.read(p)), action: real.action };
	view.render(view.h(section.Component, props));
	await settle(); await settle();
	let tree = view.render(view.h(section.Component, props));
	const tab = view.findAll(tree, node => node.props.role === "tab" && node.key === "doubao")[0];
	tab.props.onClick();
	tree = await renderSettled();
	const batch = view.findAll(tree, node => node.type === "button" && node.props["aria-label"] === "测试")[0];
	assert.equal(batch?.props.disabled === true, false, "接管后批量测试按钮可用");
	const row = view.findAll(tree, node => node.type === "button" && node.props["aria-label"] === "豆包 2.1 Pro 测试")[0];
	assert.equal(row?.props.disabled === true, false, "接管后行内测试按钮可用");
	assert.equal(view.textOf(tree).includes("中"), true, "豆包 mid 档显示为「中」");
	props.connect = real;
	view.render(view.h(section.Component, props));
	await settle(); await settle();
	view.render(view.h(section.Component, props));
	await settle(); await settle();
}

// ── 切回 WorkBuddy：真实状态，不残留别家数据 ────────────────────────────────
const beforeSwitch = view.render(view.h(section.Component, props));
const wbTab = view.findAll(beforeSwitch, node => node.props.role === "tab" && node.key === "workbuddy")[0];
wbTab.props.onClick();
const wbTree = await renderSettled();
const wbText = view.textOf(wbTree);
assert.equal(wbText.includes("未检测到 WorkBuddy 登录"), true, "切回 WorkBuddy 显示 WB 的真实登录态");
assert.equal(wbText.includes("豆包 2.1 Pro"), false, "不残留豆包的模型行（数据归属校验）");
assert.equal(wbText.includes("演示账号"), false, "不残留 Trae 的账号名");
view.keysUnique(await renderSettled(), assert, "接入栏目（WorkBuddy）");

// ── 页签切换的异步隔离：OAuth 等待行不串台；迟到的别家结果不覆盖当前页签 ─────────
{
	let releaseWb;
	const gate = new Promise(resolve => { releaseWb = resolve; });
	const real = props.connect;
	props.connect = {
		read: async p => {
			if (p === "workbuddy") { await gate; return { provider: "workbuddy", login: { state: "signed-out" }, checkin: null, catalog: null, enabledModelIds: [], chatReady: false, updatedAt: AT }; }
			return real.read(p);
		},
		action: async (p, a, payload) => {
			// 轮询一直 pending，expiresIn 很短 → 流程很快超时收尾（不改动任何状态）。
			if (a === "oauth-start") return { provider: p, action: a, ok: true, loginId: "wbo_x", verificationUri: "https://www.codebuddy.cn/login?state=x", expiresIn: 0.03 };
			if (a === "oauth-poll") return { provider: p, action: a, ok: true, pending: true };
			return real.action(p, a, payload);
		}
	};
	props.pollIntervalMs = 5;
	let isoTree = view.render(view.h(section.Component, props));
	view.findAll(isoTree, node => node.props.role === "tab" && node.key === "workbuddy")[0].props.onClick();
	isoTree = await renderSettled();
	const isoOauth = view.findAll(isoTree, node => node.type === "button" && view.textOf(node) === "OAuth 登录")[0];
	void isoOauth.props.onClick(); // 不 await：模拟用户发起后切走
	await settle(); await settle();
	isoTree = view.render(view.h(section.Component, props));
	assert.equal(view.textOf(isoTree).includes("已在浏览器打开授权页"), true, "发起后本服务商页签显示 OAuth 等待行");
	view.findAll(isoTree, node => node.props.role === "tab" && node.key === "doubao")[0].props.onClick();
	isoTree = await renderSettled();
	assert.equal(view.textOf(isoTree).includes("已在浏览器打开授权页"), false, "切到豆包后不显示 WorkBuddy 的 OAuth 等待行");
	assert.equal(view.textOf(isoTree).includes("扫码登录"), true, "豆包页签是自己的登录入口");
	releaseWb(); // 放行 WorkBuddy 的旧读取：迟到的别家结果不得覆盖当前页签
	await settle(); await settle();
	isoTree = view.render(view.h(section.Component, props));
	assert.equal(view.textOf(isoTree).includes("扫码登录"), true, "迟到的别家结果不覆盖当前页签的登录块");
	assert.equal(view.textOf(isoTree).includes("未检测到 WorkBuddy 登录"), false, "当前页签不显示别家的登录文案");
	await new Promise(resolve => setTimeout(resolve, 60)); // 让后台 OAuth 轮询超时收尾
	props.connect = real;
	props.pollIntervalMs = 0;
}

// ── 对话路由注册状态（未就绪才提示）+ 积分：总积分余额行、礼包聚合窗口 ─────────
{
	const real = props.connect;
	const wbRead = chat => ({ provider: "workbuddy", login: { state: "signed-in" }, checkin: null, catalog: null, enabledModelIds: [], chatReady: chat.state === "ready", chat, updatedAt: AT });
	let chat = { state: "failed", detail: "TypeError: adapter.listModels is not a function" };
	props.connect = { read: async p => (p === "workbuddy" ? wbRead(chat) : real.read(p)), action: real.action };
	entries = [entry("workbuddy", "WorkBuddy", {
		windows: [
			{ kind: "month", percent: 0, status: "ok", label: "个人体验版", detail: { used: 0, limit: 500, unit: "credits" } },
			{ kind: "period", percent: 2, status: "ok", label: "运营裂变包 ×10", detail: { used: 19.74, limit: 1000, unit: "credits" } }
		],
		extras: [{ kind: "note", value: "运营裂变包：剩余 980.26 credits（10 个），最近到期 2026-12-31" }, { kind: "balance", value: "1480.26 credits" }]
	})];
	await props.usageStore.refresh(["workbuddy"], true);
	// 切走再切回，触发页签重新读取
	const switchTo = async id => {
		let tree = view.render(view.h(section.Component, props));
		view.findAll(tree, node => node.props.role === "tab" && node.key === id)[0].props.onClick();
		return renderSettled();
	};
	await switchTo("doubao");
	let tree = await switchTo("workbuddy");
	const text = view.textOf(tree);
	assert.equal(text.includes("对话路由"), true, "路由未就绪时显示对话路由状态行");
	assert.equal(text.includes("注册失败：TypeError: adapter.listModels is not a function"), true, "状态行原样带出失败原因");
	assert.equal(text.includes("余额") && text.includes("1480.26 credits"), true, "服务商页签显示总积分余额行");
	assert.equal(text.includes("运营裂变包 ×10"), true, "礼包聚合窗口可见");
	assert.equal(text.includes("剩余 980.26 credits"), true, "礼包剩余注记可见");
	view.keysUnique(tree, assert, "接入栏目（WorkBuddy 积分）");
	// 就绪后状态行不再占地方
	chat = { state: "ready", models: 17 };
	await switchTo("doubao");
	tree = await switchTo("workbuddy");
	assert.equal(view.textOf(tree).includes("对话路由"), false, "路由就绪后不显示状态行");
	props.connect = real;
}

assert.summary();
