// tests/test-client-store.mjs —— Client 共享 store 的页面代取限频（零网络：fetch / 时钟 / RPC 全打桩）。
// 探测型路由（逐账号探测上游）成功代取后 5 分钟内的轮询跳过该路由，force 不受限；
// 失败（桥未装 404 / 网络错误）不占用窗口，下一轮照常重试。
// Trae 已改连接器直读（不再页面代取），这里用合成路由覆盖限频机制本身；
// 路由表 / 限频表经 createUsageStore 的 options 注入（生产用模块常量）。
import { loadClientFactory, makeAssert } from "./helpers.mjs";

const assert = makeAssert();
const { exportsObj } = await loadClientFactory();
const { createUsageStore } = exportsObj;

const SYNTHETIC_ID = "synthetic";
const SYNTHETIC_ROUTE = "/plugins/synthetic/status?region=cn";
const ROUTES = { "doubao": "/plugins/doubao/quota", [SYNTHETIC_ID]: SYNTHETIC_ROUTE };
const MIN_INTERVALS = { "/plugins/synthetic/status": 300000 };
const MINUTE = 60000;

// 可控时钟：限频窗口靠 Date.now 判断，推进时钟代替真实等待。
let now = Date.parse("2026-12-13T00:00:00.000Z");
Date.now = () => now;

// fetch 桩：记录命中的路由，响应由 responder 决定（默认 200 + JSON）。
const fetched = [];
let responder = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
globalThis.fetch = async route => { fetched.push(route); return responder(route); };

// RPC 桩：返回空结果，只记录请求（看 sources 里带了哪几家的响应体）。
const calls = [];
const call = async (method, request) => {
	calls.push({ method, request });
	return { updatedAt: new Date(now).toISOString(), settings: { revision: 1, visibility: { providers: {} } }, configured: {}, entries: [] };
};
const sourcesOf = index => (calls[index].request.sources ?? []).map(row => row.providerId);
const store = createUsageStore(call, { routes: ROUTES, minIntervals: MIN_INTERVALS });

// ── 成功代取起算窗口 ────────────────────────────────────────────────────────
await store.refresh([SYNTHETIC_ID], false);
assert.deepEqual(sourcesOf(0), [SYNTHETIC_ID], "点名探测型路由：带 sources 行");
assert.deepEqual(fetched, [SYNTHETIC_ROUTE], "只 fetch 点名的路由");
now += MINUTE;
await store.refresh([SYNTHETIC_ID], false);
assert.deepEqual(sourcesOf(1), [], "成功后 1 分钟再点名：窗口内跳过（不带 sources 行）");
assert.deepEqual(fetched, [SYNTHETIC_ROUTE], "窗口内没有再发 fetch");
assert.equal(calls[1].method, "refresh", "跳过的是页面代取，RPC 本身照常发出（宿主回放上次读数）");
// 窗口到期：恢复代取。
now += 4 * MINUTE + 1;
await store.refresh([SYNTHETIC_ID], false);
assert.deepEqual(sourcesOf(2), [SYNTHETIC_ID], "5 分钟窗口到期恢复代取");
assert.equal(fetched.length, 2, "窗口到期才发第二次 fetch");

// ── force 不受限 ────────────────────────────────────────────────────────────
now += MINUTE;
await store.refresh([SYNTHETIC_ID], true);
assert.deepEqual(sourcesOf(3), [SYNTHETIC_ID], "force 刷新不受限频约束");
assert.equal(fetched.length, 3, "force 发出 fetch");

// ── 失败不占窗口 ────────────────────────────────────────────────────────────
// 先走出上一次成功起算的窗口（窗口内的轮询本来就跳过，与成败无关）。
now += 5 * MINUTE;
// 桥未装（404）：每轮轮询照常重试，刚装好桥不用干等一个窗口。
responder = async () => ({ ok: false, status: 404, json: async () => { throw new Error("not json"); } });
await store.refresh([SYNTHETIC_ID], false);
await store.refresh([SYNTHETIC_ID], false);
assert.deepEqual(sourcesOf(4), [SYNTHETIC_ID], "404 带 sources 行（宿主按桥未装处理）");
assert.deepEqual(sourcesOf(5), [SYNTHETIC_ID], "404 不占窗口：下一轮照常代取");
assert.equal(calls[5].request.sources[0].status, 404, "404 状态码透传给宿主");
assert.equal(calls[5].request.sources[0].body, null, "非 JSON 响应体归 null");
// 网络错误（fetch 抛错）：同样不占窗口。
responder = async () => { throw new Error("network"); };
await store.refresh([SYNTHETIC_ID], false);
await store.refresh([SYNTHETIC_ID], false);
assert.deepEqual(sourcesOf(6), [SYNTHETIC_ID], "网络错误带 sources 行");
assert.deepEqual(sourcesOf(7), [SYNTHETIC_ID], "网络错误不占窗口：下一轮照常代取");
assert.equal(calls[7].request.sources[0].status, 0, "网络错误 status=0 交回宿主");
// 失败后再次成功：窗口从这次成功起算。
responder = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
await store.refresh([SYNTHETIC_ID], false);
now += MINUTE;
await store.refresh([SYNTHETIC_ID], false);
assert.deepEqual(sourcesOf(8), [SYNTHETIC_ID], "失败后下一轮成功代取");
assert.deepEqual(sourcesOf(9), [], "窗口从这次成功起算");

// ── 限频按路径匹配（去掉 ?region= 查询串后查表）──────────────────────────────
assert.equal(fetched.filter(route => route === SYNTHETIC_ROUTE).length >= 2, true, "带查询串的路由命中了按路径登记的限频（反例：整串查表会静默失效）");

// ── 非探测型路由不受限频影响 ────────────────────────────────────────────────
const before = calls.length;
await store.refresh(["doubao"], false);
now += 1000;
await store.refresh(["doubao"], false);
assert.deepEqual(sourcesOf(before), ["doubao"], "非探测型点名：每轮都代取");
assert.deepEqual(sourcesOf(before + 1), ["doubao"], "非探测型连续点名不受限频");

// ── 全量轮询路径（ensureAll）走同一套限频 ───────────────────────────────────
const pollStore = createUsageStore(call, { routes: ROUTES, minIntervals: MIN_INTERVALS });
const pollBefore = calls.length;
const settle = () => new Promise(resolve => setTimeout(resolve, 10));
pollStore.activate();
await settle();
assert.deepEqual(sourcesOf(pollBefore), ["doubao", SYNTHETIC_ID], "首次全量轮询：两条路由都代取");
pollStore.deactivate();
now += MINUTE;
pollStore.activate();
await settle();
pollStore.deactivate();
assert.deepEqual(sourcesOf(pollBefore + 1), ["doubao"], "1 分钟后的全量轮询：跳过窗口内的探测型路由");

assert.summary();
