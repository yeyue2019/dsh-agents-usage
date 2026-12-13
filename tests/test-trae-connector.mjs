// tests/test-trae-connector.mjs —— Trae 连接器回归（零网络：fetch / 时钟 / 文件系统全打桩）。
// 覆盖：登录态读取（桌面端明文与加密文档、CLI 兜底、未登录、美国区拒绝）、积分快照归一、
// 用量条目（含认证失败语义）、签到动作、目录同步落盘、save-models 持久化、设置双 parse 幂等。
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLibModule, makeAssert } from "./helpers.mjs";

const assert = makeAssert();

const credentialMod = await loadLibModule("providers/trae/credential.js");
const usageMod = await loadLibModule("providers/trae/usage.js");
const connectorMod = await loadLibModule("providers/trae/connector.js");
const settingsMod = await loadLibModule("usage/settings.js");
const decryptMod = await loadLibModule("providers/trae/upstream/decrypt.js");
const { failure } = await loadLibModule("kernel/failure.js");

const HOME = tmpdir();
const AT = Date.parse("2026-12-13T00:00:00.000Z");
let now = AT;
const clock = () => now;

// ── 登录态读取 ───────────────────────────────────────────────────────────────
function fixtureHome(kind) {
	const home = join(tmpdir(), `trae-fixture-${kind}-${process.pid}`);
	// storage.json 的候选路径是 <home>/<appName>/User/globalStorage/storage.json（win32）。
	const dir = join(home, "AppData", "Roaming", "Trae CN", "User", "globalStorage");
	mkdirSync(dir, { recursive: true });
	return { home, file: join(dir, "storage.json") };
}
const AUTH_DOC = {
	token: "access-token-1",
	refreshToken: "refresh-token-1",
	expiredAt: AT + 20 * 24 * 3600 * 1000,
	refreshExpiredAt: AT + 60 * 24 * 3600 * 1000,
	userId: "user-1",
	account: { username: "演示账号" },
	userRegion: { region: "cn" }
};
// identity 需要 machineId（telemetry.machineId 或 machineid 文件），否则抛「no stable machine identity」。
const STORAGE_BASE = { "telemetry.machineId": "a".repeat(64), "iCubeLastVersion": "3.4.28" };

{
	const { home, file } = fixtureHome("plain");
	writeFileSync(file, JSON.stringify({ ...STORAGE_BASE, [decryptMod.TRAE_AUTH_STORAGE_KEY]: JSON.stringify(AUTH_DOC) }), "utf8");
	const login = await credentialMod.readTraeCnLogin({ platform: "win32", home, env: {}, readFile: async p => readFileSync(p, "utf8") });
	assert.equal(login.state, "signed-in", "明文 auth 文档：signed-in");
	assert.equal(login.credential.accountName, "演示账号", "账号名取自 account.username");
	assert.equal(login.credential.edition, "cn", "edition 固定 cn");
	assert.equal(login.identity.deviceId.length >= 16, true, "identity 带设备 id（telemetry 兜底）");
	assert.equal(credentialMod.loginSummary(login, AT).accountName, "演示账号", "登录摘要带账号名");
	assert.equal(credentialMod.loginSummary(login, AT).expired, false, "未过期令牌 expired=false");
}

{
	// 加密文档：用上游自带的 encryptTraeStorageValue 封一个真 Trae 形状的值。
	const { home, file } = fixtureHome("encrypted");
	const sealed = decryptMod.encryptTraeStorageValue(JSON.stringify(AUTH_DOC));
	writeFileSync(file, JSON.stringify({ ...STORAGE_BASE, [decryptMod.TRAE_AUTH_STORAGE_KEY]: sealed }), "utf8");
	const login = await credentialMod.readTraeCnLogin({ platform: "win32", home, env: {}, readFile: async p => readFileSync(p, "utf8") });
	assert.equal(login.state, "signed-in", "加密 auth 文档：signed-in（AES-128-CBC + 完整性校验解出）");
}

{
	const { home, file } = fixtureHome("us");
	writeFileSync(file, JSON.stringify({ ...STORAGE_BASE, [decryptMod.TRAE_AUTH_STORAGE_KEY]: JSON.stringify({ ...AUTH_DOC, userRegion: { region: "us" } }) }), "utf8");
	const login = await credentialMod.readTraeCnLogin({ platform: "win32", home, env: {}, readFile: async p => readFileSync(p, "utf8") });
	assert.equal(login.state, "error", "美国区凭据：error 而不是发请求");
	assert.equal(login.reason.includes("国内版"), true, "错误原因点名只接入国内版");
}

{
	const { home } = fixtureHome("empty");
	const login = await credentialMod.readTraeCnLogin({ platform: "win32", home, env: {}, readFile: async p => readFileSync(p, "utf8") });
	assert.equal(login.state, "signed-out", "无登录文件：signed-out");
}

// ── 积分快照归一 ─────────────────────────────────────────────────────────────
{
	const snapshot = {
		isCreditsBilling: true,
		summary: { totalAmount: 600, consumedAmount: 150, consumptionRatio: 0.25 },
		packs: [
			{ displayDesc: "体验包", entitlementId: "e1", endTimeMs: AT + 7 * 86400 * 1000, creditsLimit: 100, consumedCredits: 30 },
			{ displayDesc: "无额度包", entitlementId: "e2", endTimeMs: 0 }
		]
	};
	const { windows, extras } = usageMod.normalizeTraeUsageSnapshot(snapshot);
	assert.equal(windows.length, 2, "账号积分 + 有 creditsLimit 的积分包");
	assert.equal(windows[0].label, "账号积分", "总池窗口的可读名是「账号积分」");
	assert.equal(windows[0].detail.used, 150, "总池已用 150");
	assert.equal(windows[1].label, "体验包", "积分包用上游包名");
	assert.equal(windows[1].detail.limit, 100, "积分包上限 100");
	assert.equal(extras[0].value, "最近到期：2026-12-20", "最近到期注记");
	let threw = null;
	try { usageMod.normalizeTraeUsageSnapshot({ summary: { totalAmount: 0, consumedAmount: 0 }, packs: [] }); } catch (e) { threw = e; }
	assert.equal(threw?.code, "subusage/response", "没有可读积分即失败（不画 OK）");
}

// ── 连接器：用量条目 / 签到 / 目录 / 设置 ────────────────────────────────────
function memoryIo() {
	const files = new Map();
	return {
		files,
		mkdirSync() {}, readFileSync: p => { const v = files.get(p); if (v === undefined) { const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; } return v; },
		writeFileSync: (p, c) => files.set(p, c), renameSync: (from, to) => files.set(to, files.get(from))
	};
}
// fetch 桩：按 URL 前缀分派（pay 域 = 积分/签到；目录域 = 模型）。
let responses = {};
let fetchLog = [];
const fetcher = async (url, init) => {
	fetchLog.push({ url, init });
	const handler = Object.entries(responses).find(([prefix]) => url.includes(prefix));
	if (handler === undefined) throw new TypeError("network down");
	const value = await (typeof handler[1] === "function" ? handler[1](url, init) : handler[1]);
	if (value instanceof Error) throw value;
	return { ok: value.__status === undefined, status: value.__status ?? 200, json: async () => value };
};

function connectorHome(kind = "conn") {
	const { home, file } = fixtureHome(kind);
	writeFileSync(file, JSON.stringify({ ...STORAGE_BASE, [decryptMod.TRAE_AUTH_STORAGE_KEY]: JSON.stringify(AUTH_DOC) }), "utf8");
	return home;
}
function makeConnector(home, io) {
	return connectorMod.createTraeConnector({
		platform: "win32", home, env: {},
		readFile: async p => readFileSync(p, "utf8"),
		io, fetch: fetcher, now: clock
	});
}

const io = memoryIo();
const CONFIG_PATH = settingsMod.CONFIG_PATH;
const home = connectorHome();
const trae = makeConnector(home, io);

// 用量条目：登录态 → 积分端点 → 归一化。
responses = {
	"web_user_ent_usage": { usage_summary: { total_amount: 600, consumed_amount: 60 }, user_entitlement_pack_list: [] },
	"checkin_credits/status": { checked_in: false, enable: true, credits: 150, did_checked_in: false },
	"checkin_credits/claim": { code: 0, message: "ok" }
};
const entry = await trae.usageEntry();
assert.equal(entry.state, "ok", "用量条目 ok");
assert.equal(entry.providerId, "trae", "条目 providerId trae");
assert.equal(entry.windows[0].detail.limit, 600, "条目窗口：总池 600");
assert.equal(entry.keySource, "connector", "条目 keySource=connector");

// 认证失败语义：401 → auth 不可重试。
responses = { "web_user_ent_usage": { __status: 401 } };
let authError = null;
try { await trae.usageEntry(); } catch (e) { authError = e; }
assert.equal(authError?.code, "subusage/auth", "401 → subusage/auth（不回落）");
assert.equal(authError?.details?.retryable, false, "auth 失败不可重试");
// 5xx → 可重试（retainPrevious 由外层 service 缓存处理）。
responses = { "web_user_ent_usage": { __status: 503 } };
let httpError = null;
try { await trae.usageEntry(); } catch (e) { httpError = e; }
assert.equal(httpError?.details?.retryable, true, "5xx 可重试");
// 网络失败（fetch 抛 TypeError）→ network 可重试。
responses = {};
let netError = null;
try { await trae.usageEntry(); } catch (e) { netError = e; }
assert.equal(netError?.code, "subusage/network", "fetch 抛错 → subusage/network");

// connectState：登录 + 签到 + 无目录。
responses = {
	"web_user_ent_usage": { usage_summary: { total_amount: 600, consumed_amount: 60 }, user_entitlement_pack_list: [] },
	"checkin_credits/status": { checked_in: false, enable: true, credits: 150, did_checked_in: false }
};
now += 61000; // 登录缓存过期，强制重读（上一段把网络打挂过，这里恢复响应）
const state1 = await trae.connectState("trae");
assert.equal(state1.login.state, "signed-in", "connectState 登录态 signed-in");
assert.equal(state1.checkin?.credits, 150, "connectState 带签到状态（+150）");
assert.equal(state1.catalog, undefined, "未同步时目录缺席（不编造）");
assert.deepEqual(state1.enabledModelIds, [], "未保存过启用集合为空数组");
let unsupported = null;
try { await trae.connectState("doubao"); } catch (e) { unsupported = e; }
assert.equal(unsupported?.code, "subusage/unknown-provider", "未接入服务商的 connectState 报错（service 层另有 unsupported 短路）");

// 签到动作：claim 成功。
responses = { ...responses, "checkin_credits/claim": { code: 0, message: "ok" } };
const checkinResult = await trae.connectAction("trae", "checkin");
assert.equal(checkinResult.ok, true, "签到动作成功");
// 签到幂等码 9095（本机今日已签）→ already 而不是失败。
responses = { ...responses, "checkin_credits/claim": { code: 9095, message: "device already checked in" } };
const checkinAgain = await trae.connectAction("trae", "checkin");
assert.equal(checkinAgain.already, true, "9095 → already（如实说本机已签，不算失败）");
// 其它业务码 → 带语义失败。
responses = { ...responses, "checkin_credits/claim": { code: 4011, message: "rate limited" } };
let checkinError = null;
try { await trae.connectAction("trae", "checkin"); } catch (e) { checkinError = e; }
assert.equal(checkinError?.code, "subusage/response", "非 0/9095 业务码 → 失败");

// 目录同步：远端目录骨架（data.list[].function/models，字段按 parseTraeRemoteModel 的口径）
// + wire 名册（config_info_list 空列表，骨架已够展示）+ 官方名册缺席（失败可缺）→ 落盘。
const DIRECTORY_ROWS = [
	{
		name: "glm-5.2", display_name: "GLM-5.2", multimodal: true, context_window_tokens: { dev: 200000, max: 1000000 }, max_mode: true,
		// features 是内嵌 JSON 字符串（上游 parseFeatures 只认字符串）。
		features: JSON.stringify({ consumption_rate: { enable: true, data: { rate: 0.79 } }, reasoning: { enable: true } }),
		reasoning_effort_config: { options: ["light", "high"], default_level: "high" }
	},
	{
		name: "kimi-k3", display_name: "Kimi-K3", context_window_tokens: { dev: 256000 },
		features: JSON.stringify({})
	}
];
responses = {
	"solo.trae.cn": { data: { list: [{ function: "chat", models: DIRECTORY_ROWS }] } },
	"mchost.guru": { config_info_list: [] },
	"web_user_ent_usage": { usage_summary: { total_amount: 600, consumed_amount: 60 }, user_entitlement_pack_list: [] },
	"checkin_credits/status": { checked_in: false, enable: true, credits: 150, did_checked_in: false }
};
const syncResult = await trae.connectAction("trae", "sync-models");
assert.equal(syncResult.ok, true, "目录同步动作成功");
assert.equal(syncResult.catalog.length >= 2, true, "同步出目录行（骨架两行）");
const glm = syncResult.catalog.find(row => row.id === "glm-5.2");
assert.equal(glm?.name, "GLM-5.2", "行名取 display_name");
assert.equal(glm?.rate, "x0.79", "倍率取 consumption_rate（enable 时）");
assert.equal(glm?.contextWindow, 200000, "上下文取 context_window_tokens.dev");
assert.deepEqual(glm?.efforts, ["low", "high"], "档位经 EFFORT_MAP 归一（light→low）");
assert.equal(glm?.defaultEffort, "high", "默认思考档位随行透传");
assert.equal(glm?.multimodal, true, "图片理解标记随行透传");
assert.equal(glm?.contextMaxWindow, 1000000, "Max 上下文（max_mode 时）随行透传");
const kimi = syncResult.catalog.find(row => row.id === "kimi-k3");
assert.equal(kimi?.efforts === undefined, true, "未声明档位的行不编造档位");
const savedRaw = JSON.parse(io.files.get(CONFIG_PATH));
assert.equal(savedRaw.connect.trae.catalog.length >= 1, true, "目录已持久化到 connect.trae.catalog");
assert.equal(typeof savedRaw.connect.trae.syncedAt === "string", true, "同步时间已持久化");

// save-models：白名单 + 去重 + 持久化；目录快照保留。
const saved1 = await trae.connectAction("trae", "save-models", { enabledModelIds: ["glm-5.2", "kimi-k3", 42, "glm-5.2"] });
assert.deepEqual(saved1.enabledModelIds, ["glm-5.2", "kimi-k3"], "启用集合去重且只收字符串");
const savedRaw2 = JSON.parse(io.files.get(CONFIG_PATH));
assert.equal(savedRaw2.connect.trae.catalog.length >= 1, true, "save-models 不洗掉目录快照");
// 第二次 save 带 contextMaxIds：启用集合与目录都保留，contextMax 落盘。
await trae.connectAction("trae", "save-models", { enabledModelIds: ["glm-5.2", "kimi-k3"], contextMaxIds: ["glm-5.2"] });
const savedRaw3 = JSON.parse(io.files.get(CONFIG_PATH));
assert.deepEqual(savedRaw3.connect.trae.enabledModelIds, ["glm-5.2", "kimi-k3"], "启用集合保留");
assert.deepEqual(savedRaw3.connect.trae.contextMaxIds, ["glm-5.2"], "contextMaxIds 落盘");
assert.equal(savedRaw3.connect.trae.catalog.length >= 1, true, "带 contextMaxIds 的保存不影响目录");
// 第三次 save：contextMaxIds 清空 → 不落属性（白名单幂等）。
await trae.connectAction("trae", "save-models", { enabledModelIds: ["glm-5.2", "kimi-k3"], contextMaxIds: [] });
const savedRaw4 = JSON.parse(io.files.get(CONFIG_PATH));
assert.equal(savedRaw4.connect.trae.contextMaxIds === undefined, true, "空 contextMaxIds 不落属性");

// rescan：强制重读登录态。
responses = {};
const rescan = await trae.connectAction("trae", "rescan");
assert.equal(rescan.ok, true, "rescan 成功（重新读桌面端文件）");

// ── 设置双 parse 幂等（connect 段）────────────────────────────────────────────
const parsed = settingsMod.parseSettings(savedRaw);
const reparsed = settingsMod.parseSettings(parsed);
assert.equal(JSON.stringify(parsed) === JSON.stringify(reparsed), true, "connect 段双 parse 幂等");

// ── 目录实时生效（勾选/上下文 → onModelsSynced）与模型测试 ────────────────────
const synced = [];
const io2 = memoryIo();
const trae2 = connectorMod.createTraeConnector({
	platform: "win32", home: connectorHome("sync2"), env: {},
	readFile: async p => readFileSync(p, "utf8"), io: io2, fetch: fetcher, now: clock,
	onModelsSynced: models => synced.push(models)
});
responses = {
	"solo.trae.cn": { data: { list: [{ function: "chat", models: DIRECTORY_ROWS }] } },
	"mchost.guru": { config_info_list: [] }
};
await trae2.connectAction("trae", "sync-models");
assert.equal(synced.length, 1, "同步后向适配器灌入一次");
assert.equal(synced[0].length >= 2, true, "未保存过启用集合 → 服务全部");
await trae2.connectAction("trae", "save-models", { enabledModelIds: ["glm-5.2"], contextMaxIds: [] });
assert.equal(synced.length, 2, "勾选即时重灌适配器");
assert.deepEqual(synced[1].map(m => m.id), ["glm-5.2"], "启用集合过滤实时生效");
await trae2.connectAction("trae", "save-models", { enabledModelIds: ["glm-5.2"], contextMaxIds: ["glm-5.2"] });
assert.equal(synced[2][0].contextWindow, 1000000, "更大上下文映射服务窗口");
let testErr = null;
try { await trae2.connectAction("trae", "test-models"); } catch (e) { testErr = e; }
assert.equal(testErr?.code, "subusage/unknown-provider", "未接管对话路由时测试按钮如实拒绝");
const probeBodies = [];
trae2.setChatStream(async body => {
	probeBodies.push(JSON.parse(body));
	return { ok: true, response: { text: async () => JSON.stringify({ choices: [{ message: { content: "ok" } }] }) } };
});
responses = { ...responses, "web_user_ent_usage": { usage_summary: { total_amount: 600, consumed_amount: 60 }, user_entitlement_pack_list: [] } };
const testResult = await trae2.connectAction("trae", "test-models");
assert.deepEqual(testResult.results.map(r => [r.id, r.verdict]), [["glm-5.2", "available"]], "探针：最小请求判可用");
// 按当前配置发：默认思考档进请求体；开了更大上下文的模型附带 1 万 token 输入。
assert.equal(probeBodies[0].reasoning_effort, "high", "探针带上该模型配置的默认思考强度");
assert.equal(probeBodies[0].messages[0].content.startsWith("ping x x"), true, "更大上下文打开 → 附带输入（上游最小探测档）");
assert.equal(probeBodies[0].messages[0].content.length > 10_000, true, "附带输入量级正确（1 万 token 档）");
await trae2.connectAction("trae", "save-models", { enabledModelIds: ["glm-5.2"], contextMaxIds: [] });
await trae2.connectAction("trae", "test-models", { ids: ["glm-5.2"] });
assert.equal(probeBodies.at(-1).reasoning_effort, "high", "行内单测同样带思考强度");
assert.equal(probeBodies.at(-1).messages[0].content, "ping", "更大上下文关闭 → 最小输入");
await trae2.connectAction("trae", "save-models", { enabledModelIds: ["glm-5.2"], contextMaxIds: ["glm-5.2"] });
rmSync(join(tmpdir(), "trae-fixture-sync2-" + process.pid), { recursive: true, force: true });

// ── 清理 fixture ─────────────────────────────────────────────────────────────
for (const kind of ["plain", "encrypted", "us", "empty", "conn"]) {
	try { rmSync(join(tmpdir(), `trae-fixture-${kind}-${process.pid}`), { recursive: true, force: true }); } catch {}
}

assert.summary();
