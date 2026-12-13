// tests/test-doubao-connector.mjs —— 豆包连接器回归（零网络：fetch / 家目录 / 凭据全打桩）。
// 覆盖：凭据接缝（setActiveCredentialProvider 注入，不触碰真实 DPAPI）、配额快照归一（月度/激励窗口）、
// 未登录语义、目录同步（远端发现 + 静态兜底）、签到状态/领取动作、save-models 持久化、connectState。
// 家目录经 USERPROFILE 重定向到临时目录：豆包模块的 seal/cache/profile 全部落在沙箱里。
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLibModule, makeAssert } from "./helpers.mjs";

const assert = makeAssert();
const connectorMod = await loadLibModule("providers/doubao/connector.js");
const settingsMod = await loadLibModule("usage/settings.js");
const { failure } = await loadLibModule("kernel/failure.js");

const AT = Date.parse("2026-12-13T00:00:00.000Z");
let now = AT;
const clock = () => now;

// 家目录沙箱（豆包上游 homeDir() 读 USERPROFILE）。
const SANDBOX_HOME = mkdtempSync(join(tmpdir(), "doubao-home-"));
const REAL_USERPROFILE = process.env.USERPROFILE;
process.env.USERPROFILE = SANDBOX_HOME;

// 凭据接缝：注入内存凭据，绝不触碰真实 DPAPI 文件。
connectorMod.__setDoubaoCredentialProviderForTests({
	read: () => ({ ok: true, header: "sessionid=fixture; sid_tt=fixture", pairs: new Map([["sessionid", "fixture"], ["sid_tt", "fixture"], ["msToken", "token-1"]]) }),
	invalidate() { }
});

// fetch 桩：按 URL 片段分派（配额/发现/签到面板）。上游模块用的是全局 fetch，所以打桩到
// globalThis——连接器选项里的 fetch 只是给自带取数的模块用，这里统一走全局。
let responses = {};
const fetcher = async (url, init) => {
	const handler = Object.entries(responses).find(([prefix]) => url.includes(prefix));
	if (handler === undefined) throw new TypeError("unexpected fetch: " + url.slice(0, 120));
	const value = await (typeof handler[1] === "function" ? handler[1](url, init) : handler[1]);
	if (value instanceof Error) throw value;
	return { ok: value.__status === undefined, status: value.__status ?? 200, json: async () => value, text: async () => JSON.stringify(value) };
};
globalThis.fetch = fetcher;

function memoryIo() {
	const files = new Map();
	return {
		files,
		mkdirSync() { },
		readFileSync: p => { const v = files.get(p); if (v === undefined) { const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; } return v; },
		writeFileSync: (p, c) => files.set(p, c),
		renameSync: (from, to) => files.set(to, files.get(from))
	};
}

const CONFIG_PATH = settingsMod.CONFIG_PATH;
const io = memoryIo();
const connector = connectorMod.createDoubaoConnector({ io, fetch: fetcher, now: clock });

// ── 未登录语义（先撤凭据注入）────────────────────────────────────────────────
{
	connectorMod.__setDoubaoCredentialProviderForTests({ read: () => ({ ok: false, reason: "no file" }), invalidate() { } });
	responses = {};
	let authError = null;
	try { await connector.usageEntry(); } catch (e) { authError = e; }
	assert.equal(authError?.code, "subusage/no-key", "豆包未登录 → no-key（可行动文案）");
	connectorMod.__setDoubaoCredentialProviderForTests({ read: () => ({ ok: true, header: "sessionid=fixture; sid_tt=fixture", pairs: new Map([["sessionid", "fixture"], ["sid_tt", "fixture"], ["msToken", "token-1"]]) }), invalidate() { } });
// 登录缓存 60s TTL：换凭据后用新实例（同 io，配置延续）。
}
const signedIn = connectorMod.createDoubaoConnector({ io, now: clock });

// ── 配额快照 → 窗口条目 ──────────────────────────────────────────────────────
const QUOTA_BODY = {
	data: {
		window_limit_section: {
			window_limit_groups: [{ window_limits: [{ window_type: 4, used_percent: 62, start_time: 0, end_time: AT / 1000 + 14 * 86400, used_amount: "310", total_amount: "500", usage_exhausted: false }] }]
		},
		incentive_quota_section: {
			window_limit_groups: [{ window_limits: [{ window_type: 3, used_percent: 20, start_time: 0, end_time: AT / 1000 + 2 * 86400, used_amount: "20", total_amount: "100", usage_exhausted: false }] }]
		},
		current_subscription: { display: { short_name: "免费体验" } }
	}
};
responses = { "quota/summary": QUOTA_BODY };
const entry = await signedIn.usageEntry();
assert.equal(entry.state, "ok", "用量条目 ok");
assert.equal(entry.providerId, "doubao", "条目 providerId doubao");
assert.equal(entry.windows.length, 2, "月度 + 激励两根窗口");
const monthly = entry.windows.find(w => w.label === "月度额度");
assert.equal(monthly?.percent, 62, "月度已用 62%（used_percent 口径）");
const incentive = entry.windows.find(w => w.label === "激励额度");
assert.equal(incentive?.percent, 20, "激励已用 20%");
assert.equal(monthly?.detail?.limit, 500, "月度总额 500");
assert.equal(entry.keySource, "connector", "keySource=connector");

// 5xx → 可重试失败
responses = { "quota/summary": { __status: 503 } };
let httpError = null;
try { await signedIn.usageEntry(); } catch (e) { httpError = e; }
assert.equal(httpError?.details?.retryable === true || httpError?.code === "subusage/http", true, "5xx → http 可重试");

// ── 目录同步 ────────────────────────────────────────────────────────────────
responses = {
	"brief_list": { data: { entry_list: [
		{ action_bar_key: "coco_deep_thinking", active_switch_conf: { menu_conf_v2: { model_list: { item_list: [
			{ model_item_key: "Doubao-Seed-2.1-Pro", name: "Doubao Seed 2.1 Pro", tag_list: [{ text: "0.65x" }], reasoning_effort_config: { option_list: [{ level: 4, name: "中" }, { level: 5, name: "高" }] } },
			{ model_item_key: "Doubao-Seed-Code", name: "Doubao Seed Code", tag_list: [{ text: "0.06x" }] }
		] } } } }
	] } },
	"quota/summary": QUOTA_BODY
};
const syncResult = await signedIn.connectAction("doubao", "sync-models");
assert.equal(syncResult.ok, true, "目录同步动作成功");
assert.equal(syncResult.catalog.length >= 1, true, "同步出目录行");
const pro = syncResult.catalog.find(row => row.id === "Doubao-Seed-2.1-Pro");
assert.equal(typeof pro?.rate === "string" && pro.rate.includes("0.65"), true, "倍率取自 tag_list");
assert.equal(Array.isArray(pro?.efforts) && pro.efforts.length === 2, true, "思考档位随行（ reasoning_effort_config）");
assert.equal(typeof pro?.contextWindow, "number", "上下文随行（豆包全模型常量 256K）");
const code = syncResult.catalog.find(row => row.id === "Doubao-Seed-Code");
assert.equal(code?.rate?.includes("0.06"), true, "第二个模型行也在");
const savedRaw = JSON.parse(io.files.get(CONFIG_PATH));
assert.equal(savedRaw.connect.doubao.catalog.length >= 1, true, "目录持久化到 connect.doubao.catalog");
assert.equal(typeof savedRaw.connect.doubao.syncedAt === "string", true, "同步时间持久化");

// ── save-models ─────────────────────────────────────────────────────────────
const saved1 = await signedIn.connectAction("doubao", "save-models", { enabledModelIds: ["Doubao-Seed-2.1-Pro", 42, "Doubao-Seed-2.1-Pro"] });
assert.deepEqual(saved1.enabledModelIds, ["Doubao-Seed-2.1-Pro"], "启用集合去重且只收字符串");
const savedRaw2 = JSON.parse(io.files.get(CONFIG_PATH));
assert.equal(savedRaw2.connect.doubao.catalog.length >= 1, true, "save-models 不洗掉目录快照");

// ── 签到状态（面板读取，不启动浏览器）───────────────────────────────────────
responses = {
	"campaign/v3/detail": { data: { tasks: [{ daily_checkin: { checked_in_today: true } }], checkin_info: { reward_amount: 150 } } },
	"quota/summary": QUOTA_BODY
};
const state = await signedIn.connectState("doubao");
assert.equal(state.login.state, "signed-in", "connectState 登录态 signed-in");
assert.equal(state.checkin === null || typeof state.checkin === "object", true, "签到状态为对象或未知（不阻塞）");
assert.deepEqual(state.enabledModelIds, ["Doubao-Seed-2.1-Pro"], "connectState 带启用集合");
let unsupported = null;
try { await connector.connectState("trae"); } catch (e) { unsupported = e; }
assert.equal(unsupported === null, true, "trae 走它自己的连接器（豆包 connectState 不越界）");

// ── 对话桥：chatReady / 测试 / 钩子 ───────────────────────────────────────────
{
	const synced = [];
	const selected = [];
	const probes = [];
	const bridged = connectorMod.createDoubaoConnector({
		io, now: clock,
		onModelsSynced: () => synced.push(true),
		onSelectionChanged: ids => selected.push(ids)
	});
	let testErr = null;
	try { await bridged.connectAction("doubao", "test-models"); } catch (e) { testErr = e; }
	assert.equal(testErr?.code, "subusage/unknown-provider", "未接管对话路由时测试按钮如实拒绝");
	assert.equal((await bridged.connectState("doubao")).chatReady, false, "未接桥 chatReady=false");
	bridged.setChatBridge({
		probe: async request => {
			probes.push(request);
			return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', { status: 200 });
		}
	});
	assert.equal((await bridged.connectState("doubao")).chatReady, true, "接桥后 chatReady=true");
	const testResult = await bridged.connectAction("doubao", "test-models");
	assert.deepEqual(testResult.results.map(r => [r.id, r.verdict]), [["Doubao-Seed-2.1-Pro", "available"]], "探针：可用");
	assert.equal(probes[0].reasoningEffort, "high", "探针带上目录行的默认思考强度");
	const single = await bridged.connectAction("doubao", "test-models", { ids: ["Doubao-Seed-2.1-Pro"] });
	assert.equal(single.results.length, 1, "行内单测只测该模型");
	await bridged.connectAction("doubao", "save-models", { enabledModelIds: ["Doubao-Seed-2.1-Pro"] });
	assert.deepEqual(selected.at(-1), ["Doubao-Seed-2.1-Pro"], "勾选即时通知对话适配器");
	await bridged.connectAction("doubao", "save-models", { enabledModelIds: [] });
	assert.equal(selected.at(-1), undefined, "空集合 = 从未配置 → 通知服务全部");
	await bridged.connectAction("doubao", "sync-models");
	assert.equal(synced.length, 1, "同步后通知适配器失效");
}

// ── 设置双 parse 幂等 ───────────────────────────────────────────────────────
const parsed = settingsMod.parseSettings(savedRaw);
const reparsed = settingsMod.parseSettings(parsed);
assert.equal(JSON.stringify(parsed) === JSON.stringify(reparsed), true, "connect 段双 parse 幂等");

// ── 清理 ────────────────────────────────────────────────────────────────────
connectorMod.__setDoubaoCredentialProviderForTests(undefined);
process.env.USERPROFILE = REAL_USERPROFILE;
try { rmSync(SANDBOX_HOME, { recursive: true, force: true }); } catch { }

assert.summary();
