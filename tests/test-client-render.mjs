// tests/test-client-render.mjs —— Client 渲染冒烟（零 DOM：react / 槽位 / RPC 全打桩，组件离线渲染成纯树）。
// 渲染异常在真机上的表现是药丸整颗消失（PillErrorBoundary 兜底前实际发生过），所以这里对每种
// 条目状态都把「药丸 + 展开的弹层」渲染一遍：不抛异常、文本符合展示口径、节点 key 不重复。
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, makeAssert } from "./helpers.mjs";

const assert = makeAssert();

// ── 离线 react：createElement 造纯树；hooks 用「按组件实例记忆的 cell」模拟，够驱动一次点击展开弹层 ──
const h = (type, props, ...children) => ({ type, props: { ...(props ?? {}), ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}) } });
const cellsByType = new Map();
let active = null, cursor = 0;
const react = {
	createElement: h,
	useState(init) {
		const i = cursor++, cells = active;
		if (!(i in cells)) cells[i] = typeof init === "function" ? init() : init;
		return [cells[i], next => { cells[i] = typeof next === "function" ? next(cells[i]) : next; }];
	},
	useRef(init) {
		const i = cursor++;
		if (!(i in active)) active[i] = { current: init };
		return active[i];
	},
	useEffect() {},
	useSyncExternalStore(subscribe, getSnapshot) { return getSnapshot(); }
};
/** 函数组件直接调用（hooks 落到它自己的 cell），宿主元素递归成可断言的树。 */
function render(node) {
	if (node === null || node === undefined || typeof node === "boolean") return null;
	if (typeof node !== "object") return String(node);
	if (Array.isArray(node)) return node.map(render);
	if (typeof node.type === "function") {
		let cells = cellsByType.get(node.type);
		if (!cells) { cells = []; cellsByType.set(node.type, cells); }
		active = cells; cursor = 0;
		return render(node.type(node.props));
	}
	return { type: node.type, key: node.props.key, props: node.props, children: render(node.props.children ?? null) };
}
const textOf = node => typeof node === "string" ? node
	: Array.isArray(node) ? node.map(textOf).join("")
		: node && typeof node === "object" ? textOf(node.children) : "";
const findAll = (node, pred, out = []) => {
	if (!node || typeof node !== "object") return out;
	if (Array.isArray(node)) { for (const item of node) findAll(item, pred, out); return out; }
	if (pred(node)) out.push(node);
	findAll(node.children, pred, out);
	return out;
};

// ── 装配：捕获槽位注册，RPC 由假服务直接回结果（页面代取的 fetch 打桩成 404）──────────
let captured = null;
globalThis.window = { __ModuleLoader__: { load(spec) { captured = spec; } } };
globalThis.document = { addEventListener() {}, removeEventListener() {} };
globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => { throw new Error("not json"); } });
const file = join(tmpdir(), `dsh-agents-usage-client-render-${process.pid}.mjs`);
writeFileSync(file, readFileSync(join(ROOT, "lib", "client.js"), "utf8"), "utf8");
await import(pathToFileURL(file).href);
if (!captured) throw new Error("__ModuleLoader__.load 未被调用");
const exportsObj = captured.factory(spec => {
	if (spec === "react") return react;
	throw new Error("unexpected require: " + spec);
});

const AT = "2026-12-13T01:01:45.000Z";
const entry = (providerId, label, rest) => ({ providerId, label, state: "ok", coverage: "complete", freshness: "fresh", keySource: "bridge", lastSuccessAt: AT, updatedAt: AT, ...rest });

/** 用给定条目 + 当前模型路由装配一次并渲染药丸；再点一下药丸按钮重渲染，得到展开的弹层。 */
async function mount(entries, routeId) {
	cellsByType.clear();
	const result = { updatedAt: AT, settings: { revision: 1, visibility: { providers: {} } }, configured: {}, entries };
	const service = { read: async () => ({ ok: true, value: result }), refresh: async () => ({ ok: true, value: result }), save: async () => ({ ok: true, value: result }) };
	const directory = { status: "ready", current: { provider: routeId } };
	const slots = new Map();
	const slotsApi = { inject(name, fn) { fn(); }, register(spec, Component) { slots.set(`${spec.name}:${spec.id}`, { spec, Component }); } };
	const ctx = {
		effect() {},
		locale: { register() {}, bind: () => () => undefined, getLocale: () => ({ active: "zh" }) },
		remote: { $mount: () => Promise.resolve() },
		get: () => service,
		slots: slotsApi,
		inject(deps, fn) { fn({ slots: slotsApi, modelDirectories: { directoryFor: () => ({ store: { subscribe: () => () => {}, getSnapshot: () => directory } }) } }); }
	};
	exportsObj.apply(ctx);
	const pill = slots.get("conversation.input.right:agents-usage-pill");
	if (typeof pill?.Component !== "function") throw new Error("药丸未注册到 conversation.input.right");
	const props = pill.spec.inject("session-1");
	await props.usageStore.readSettings();
	const closed = render(h(pill.Component, props));
	const button = findAll(closed, node => node.type === "button")[0];
	const opened = button ? (button.props.onClick(), render(h(pill.Component, props))) : closed;
	return { closed, opened };
}
const includesAll = (text, needles, label) => { for (const needle of needles) assert.equal(text.includes(needle), true, `${label}：「${needle}」`); };
const keysUnique = (tree, label) => {
	const keys = findAll(tree, node => node.key !== undefined).map(node => node.key);
	assert.equal(new Set(keys).size, keys.length, `${label}：节点 key 不重复`);
};

// ── Trae（真机形状：只有账号积分窗口，无余额行）──────────────────────────────
const trae = await mount([entry("trae", "Trae 账号池", {
	windows: [{ kind: "period", percent: 0, status: "ok", label: "账号积分", detail: { used: 0, limit: 600, unit: "credits" } }],
	extras: [{ kind: "note", value: "最近到期：2026-12-31" }]
})], "connect-trae-models");
assert.equal(textOf(trae.closed).includes("100%"), true, "Trae 药丸显示剩余百分比");
assert.equal(findAll(trae.closed, node => node.type === "span" && node.props.style?.width === 34).length, 1, "Trae 药丸有一根迷你余量条");
includesAll(textOf(trae.opened), ["账号积分 · 剩余 100%", "额度充足", "已用 0 / 总计 600 credits", "最近到期：2026-12-31"], "Trae 弹层");
assert.equal(textOf(trae.opened).includes("余额"), false, "Trae 弹层没有余额行");
assert.equal(findAll(trae.opened, node => node.props.role === "progressbar").map(node => node.props["aria-valuenow"]).join(","), "100", "Trae 弹层有一根进度条（剩余 100%）");
keysUnique(trae.opened, "Trae 弹层");

// ── WorkBuddy（月度包窗口带桥侧包名：横幅摘要点名包名而不是档位名）──────────
const wb = await mount([entry("workbuddy", "WorkBuddy", {
	windows: [{ kind: "month", percent: 0, status: "ok", label: "Buddy AI 个人体验版", resetsAt: "2027-01-01T00:00:00.000Z", detail: { used: 0, limit: 500, remaining: 500, unit: "credits" } }],
	extras: []
})], "workbuddy");
includesAll(textOf(wb.opened), ["Buddy AI 个人体验版 · 剩余 100%", "已用 0 / 总计 500 credits", "重置于"], "WB 弹层");
assert.equal(textOf(wb.opened).includes("余额"), false, "WB 弹层没有余额行");

// ── 豆包（月度 + 两根同名激励窗口：同档位多窗口，key 不能撞）────────────────
const doubao = await mount([entry("doubao", "豆包", {
	windows: [
		{ kind: "month", percent: 0.1, status: "ok", label: "活动周送额度", detail: { used: 1, limit: 1000 } },
		{ kind: "period", percent: 10, status: "ok", label: "激励额度", detail: { used: 100, limit: 1000 } },
		{ kind: "period", percent: 10, status: "ok", label: "激励额度", detail: { used: 100, limit: 1000 } }
	],
	extras: [{ kind: "plan", value: "免费体验" }]
})], "dsh-connect-doubao-plus");
assert.equal(findAll(doubao.closed, node => node.props.style?.overflow === "hidden").length, 3, "豆包药丸三根迷你余量条");
assert.equal(findAll(doubao.opened, node => node.props.role === "progressbar").length, 3, "豆包弹层三根进度条");
includesAll(textOf(doubao.opened), ["免费体验", "活动周送额度", "已用 1 / 总计 1000"], "豆包弹层");
assert.equal(textOf(doubao.opened).includes("余额"), false, "豆包弹层没有余额行");
keysUnique(doubao.opened, "豆包弹层");
keysUnique(doubao.closed, "豆包药丸");

// ── 直连 provider 的余额行保留（去掉余额只针对桥接三家）──────────────────────
const deepseek = await mount([entry("deepseek", "DeepSeek", { keySource: "account", windows: [], extras: [{ kind: "balance", value: "42.50 CNY" }] })], "deepseek");
assert.equal(textOf(deepseek.closed).includes("42.50 CNY"), true, "DeepSeek 药丸显示余额");
includesAll(textOf(deepseek.opened), ["余额", "42.50 CNY"], "DeepSeek 弹层");

// ── 失败态 / 未接路由 ───────────────────────────────────────────────────────
const failed = await mount([{ providerId: "trae", label: "Trae 账号池", state: "error", errorCode: "subusage/auth", error: "Trae 未登录", windows: [], extras: [], updatedAt: AT }], "connect-trae-models");
assert.equal(textOf(failed.closed).includes("✕"), true, "失败态药丸显示 ✕");
includesAll(textOf(failed.opened), ["读取失败", "Trae 未登录"], "失败态弹层");
const globalRoute = await mount([], "connect-trae-models-global");
assert.equal(globalRoute.closed, null, "国际池路由不显示药丸");

assert.summary();
