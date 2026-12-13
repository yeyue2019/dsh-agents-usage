// tests/test-workbuddy-connector.mjs —— WorkBuddy 连接器回归（零网络：上游客户端 / 文件系统 / 封存全打桩）。
// 覆盖：凭据取舍（桌面端 vs 自有副本）、续期落盘（封存）、加密桌面文件无密钥、国际版拒绝、
// 积分归一（月度包 + 一次性礼包聚合窗口；不画余额行）、失败语义、签到、目录同步、勾选、OAuth 发起/轮询、退出。
import { loadLibModule, makeAssert } from "./helpers.mjs";

const assert = makeAssert();
const credentialMod = await loadLibModule("providers/workbuddy/credential.js");
const connectorMod = await loadLibModule("providers/workbuddy/connector.js");
const settingsMod = await loadLibModule("usage/settings.js");
const upstreamMod = await loadLibModule("providers/workbuddy/upstream/upstream.js");
const { createSecretBox } = await loadLibModule("kernel/secret-box.js");

const AT = Date.parse("2026-12-13T00:00:00.000Z");
let now = AT;
const clock = () => now;

// ── 内存文件系统（凭据层用异步 io；设置用同步 io）──────────────────────────────
function memoryFs() {
	const files = new Map();
	const enoent = () => { const error = new Error("ENOENT"); error.code = "ENOENT"; return error; };
	return {
		files,
		mkdir: async () => { },
		readFile: async path => { const value = files.get(path); if (value === undefined) throw enoent(); return value; },
		writeFile: async (path, content) => { files.set(path, content); },
		rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from); },
		rm: async path => { files.delete(path); },
		// 同步面（usage/settings.js）
		mkdirSync() { }, readFileSync(path) { const value = files.get(path); if (value === undefined) throw enoent(); return value; },
		writeFileSync: (path, content) => { files.set(path, content); }, renameSync: (from, to) => { files.set(to, files.get(from)); files.delete(from); }
	};
}

const DESKTOP_PATH = "/virtual/wb/workbuddy-desktop.info";
const OWN_PATH = "/virtual/dsh/workbuddy-account.json";
const desktopDoc = (over = {}) => JSON.stringify({
	auth: { accessToken: "desk-at", refreshToken: "desk-rt", expiresAt: Math.floor((AT + 20 * 86400_000) / 1000), refreshExpiresAt: Math.floor((AT + 60 * 86400_000) / 1000), domain: "www.codebuddy.cn", lastRefreshTime: Math.floor((AT - 3600_000) / 1000), ...(over.auth ?? {}) },
	account: { uid: "u-1", nickname: "登录别名", displayName: "演示账号", uin: "100000000001", ...(over.account ?? {}) }
});

function makeStore(fs, over = {}) {
	return credentialMod.createWorkBuddyCredentialStore({
		io: fs, box: createSecretBox({ platform: "linux", io: fs, keyPath: "/virtual/dsh/key" }),
		now: clock, candidates: () => [DESKTOP_PATH], env: {}, ownPath: OWN_PATH, ...over
	});
}

// ── pickCredential：取舍规则 ────────────────────────────────────────────────
{
	const base = { accessToken: "a", refreshToken: "r", expiresAtMs: 1, domain: "www.codebuddy.cn", uid: "u-1", source: "desktop", filePath: "d" };
	assert.equal(credentialMod.pickCredential(undefined, { ...base, source: "dsh" })?.source, "dsh", "只有自有副本 → 用它");
	assert.equal(credentialMod.pickCredential(base, undefined)?.source, "desktop", "只有桌面端 → 用它");
	assert.equal(credentialMod.pickCredential({ ...base, lastRefreshAtMs: 10 }, { ...base, source: "dsh", lastRefreshAtMs: 20 })?.source, "dsh", "同账号：最近签发者胜（自有副本更新）");
	assert.equal(credentialMod.pickCredential({ ...base, lastRefreshAtMs: 30 }, { ...base, source: "dsh", lastRefreshAtMs: 20 })?.source, "desktop", "同账号：桌面端后来自己刷新过 → 用桌面端");
	assert.equal(credentialMod.pickCredential({ ...base, uid: "u-1" }, { ...base, source: "dsh", uid: "u-2", lastRefreshAtMs: 1 })?.source, "dsh", "不同账号：自有副本是显式登录 → 用它");
}

// ── 凭据层：桌面端读取 / 加密无密钥 / 国际版 / 续期落盘 ──────────────────────
{
	const fs = memoryFs();
	fs.files.set(DESKTOP_PATH, desktopDoc());
	const store = makeStore(fs);
	const status = await store.status();
	assert.equal(status.state, "signed-in", "桌面端明文登录文件 → signed-in");
	assert.equal(status.source, "desktop", "来源 desktop");
	assert.equal(status.accountName, "演示账号", "显示名优先 displayName");
	assert.equal((await store.resolve()).accessToken, "desk-at", "resolve 返回桌面端令牌");
	assert.equal((await store.status()).state, "signed-in", "未临期不续期");
}
{
	const fs = memoryFs();
	fs.files.set(DESKTOP_PATH, JSON.stringify({ auth: { accessToken: { $wbEncrypted: 1, envelope: "x" }, refreshToken: { $wbEncrypted: 1, envelope: "y" } }, account: { uid: "u-1" } }));
	const store = makeStore(fs, { readAtRestKey: async () => undefined });
	assert.equal((await store.status()).state, "encrypted", "加密桌面文件取不到密钥 → encrypted（不是「未登录」）");
	let error = null;
	try { await store.resolve(); } catch (e) { error = e; }
	assert.equal(error?.code, "subusage/auth", "resolve 对加密文件报 auth（文案指向安装桌面端，而不是「未配置」）");
}
{
	const fs = memoryFs();
	fs.files.set(DESKTOP_PATH, desktopDoc({ auth: { domain: "www.workbuddy.ai" } }));
	const store = makeStore(fs);
	assert.equal((await store.status()).state, "wrong-region", "国际版凭据 → wrong-region");
	let error = null;
	try { await store.resolve(); } catch (e) { error = e; }
	assert.equal(error?.code, "subusage/auth", "国际版凭据 resolve 报 auth（不发请求）");
}
{
	// 临期 → 续期 → 落自有副本（封存）；重启后（清内存）从副本读回。
	const fs = memoryFs();
	fs.files.set(DESKTOP_PATH, desktopDoc({ auth: { expiresAt: Math.floor((AT + 60_000) / 1000) } }));
	const store = makeStore(fs);
	let refreshed = 0;
	const credential = await store.resolve({ refresh: async () => { refreshed += 1; return { accessToken: "new-at", refreshToken: "new-rt", expiresInSec: 3600, refreshExpiresInSec: 86400 }; } });
	assert.equal(refreshed, 1, "临期触发一次续期");
	assert.equal(credential.accessToken, "new-at", "续期后的令牌生效");
	assert.equal(credential.source, "dsh", "续期结果来源标为 dsh");
	const raw = JSON.parse(fs.files.get(OWN_PATH));
	assert.equal(raw.version, 1, "自有副本落盘");
	assert.equal(typeof raw.sealed === "string" && raw.sealed.length > 0, true, "副本内容是封存密文");
	assert.equal(JSON.stringify(raw).includes("new-at"), false, "明文令牌不出现在副本文件里");
	const reopened = makeStore(fs);
	const back = await reopened.resolve();
	assert.equal(back.accessToken, "new-at", "重启后从封存副本读回续期令牌");
	assert.equal((await reopened.status()).source, "plugin", "来源变为 plugin");
	// 桌面端后来自己刷新了 → 以桌面端为准。
	fs.files.set(DESKTOP_PATH, desktopDoc({ auth: { accessToken: "desk-at-2", lastRefreshTime: Math.floor((now + 5000) / 1000), expiresAt: Math.floor((now + 20 * 86400_000) / 1000) } }));
	const newer = makeStore(fs);
	assert.equal((await newer.resolve()).accessToken, "desk-at-2", "桌面端签发更新 → 回到桌面端凭据");
}
{
	// 续期失败：旧令牌未过期 → 继续用；已过期 → auth。
	const fs = memoryFs();
	fs.files.set(DESKTOP_PATH, desktopDoc({ auth: { expiresAt: Math.floor((AT + 60_000) / 1000) } }));
	const stillValid = await makeStore(fs).resolve({ refresh: async () => { throw new Error("upstream down"); } });
	assert.equal(stillValid.accessToken, "desk-at", "续期失败但旧令牌未过期 → 继续用旧令牌");
	fs.files.set(DESKTOP_PATH, desktopDoc({ auth: { expiresAt: Math.floor((AT - 60_000) / 1000) } }));
	let error = null;
	try { await makeStore(fs).resolve({ refresh: async () => { throw new Error("upstream down"); } }); } catch (e) { error = e; }
	assert.equal(error?.code, "subusage/auth", "已过期且续期失败 → auth");
}
{
	// 显式登录 / 退出
	const fs = memoryFs();
	const store = makeStore(fs);
	await store.saveOwn({ accessToken: "oauth-at", refreshToken: "oauth-rt", expiresAtMs: now + 3600_000, domain: "www.codebuddy.cn", uid: "u-9", nickname: "OAuth 账号", source: "dsh", filePath: "" });
	const status = await store.status({ force: true });
	assert.equal(status.state, "signed-in", "saveOwn 后 signed-in");
	assert.equal(status.accountName, "OAuth 账号", "显示名回退 nickname");
	await store.clearOwn();
	assert.equal((await store.status({ force: true })).state, "signed-out", "退出后 signed-out");
}

// ── 连接器：积分 / 签到 / 目录 / 勾选 / OAuth / 失败语义 ─────────────────────
const fs = memoryFs();
fs.files.set(DESKTOP_PATH, desktopDoc());
const store = makeStore(fs);
const CREDITS = { total: 1500, packages: [
	{ packageName: "个人月度", remain: 400, size: 500, monthly: true, refreshAtMs: AT + 14 * 86400_000 },
	{ packageName: "运营礼包", remain: 30, size: 100, monthly: false, expiresAtMs: AT + 3 * 86400_000 },
	{ packageName: "无额度", remain: 0, size: 0, monthly: true }
] };
const calls = [];
const client = {
	fetchCredits: async () => { calls.push("credits"); return CREDITS; },
	fetchCheckinStatus: async () => { calls.push("checkinStatus"); return { active: true, todayCheckedIn: false, streakDays: 3, dailyCredit: 50, todayCredit: 0 }; },
	claimDailyCheckin: async () => { calls.push("claim"); return { credit: 50, streakDays: 4, isStreakDay: false }; },
	fetchModels: async () => { calls.push("models"); return { models: [
		{ id: "glm-5.3", name: "GLM-5.3", contextWindow: 200000, maxTokens: 8192, creditMultiplier: 0.79, reasoning: { supportedEfforts: ["low", "high"], defaultEffort: "high" }, multimodal: true },
		{ id: "hy3", name: "Hy3", contextWindow: 128000, maxTokens: 4096 }
	] }; },
	refreshToken: async () => { throw new Error("not needed"); }
};
const synced = [], selected = [];
const connector = connectorMod.createWorkBuddyConnector({ io: fs, now: clock, store, client, onModelsSynced: () => synced.push(true), onSelectionChanged: ids => selected.push(ids) });

const entry = await connector.usageEntry();
assert.equal(entry.state, "ok", "用量条目 ok");
assert.equal(entry.providerId, "workbuddy", "条目 providerId workbuddy");
assert.equal(entry.windows.length, 2, "月度包一根窗口 + 一次性礼包按包名聚合一根窗口");
assert.equal(entry.windows[0].label, "个人月度", "窗口名取包名");
assert.equal(entry.windows[0].percent, 20, "已用 20%（(500-400)/500）");
assert.equal(entry.windows[0].detail.used, 100, "明细已用 100");
assert.equal(entry.windows[1].label, "运营礼包", "礼包窗口名取包名");
assert.equal(entry.windows[1].percent, 70, "礼包已用 70%（(100-30)/100）");
assert.equal(entry.windows[1].detail.used, 70, "礼包明细已用 70");
assert.equal(entry.windows[1].detail.limit, 100, "礼包明细上限 100");
assert.equal("resetsAt" in entry.windows[1], false, "礼包到期不是重置：不写 resetsAt（不把到期说成重置）");
assert.equal(entry.extras[0]?.kind, "note", "礼包剩余写成注记");
assert.equal(entry.extras[0]?.value.includes("运营礼包：剩余 30 credits"), true, "注记写明礼包剩余");
assert.equal(entry.extras[0]?.value.includes("最近到期"), true, "注记带最近到期日");
assert.equal(entry.extras.length, 1, "只有注记：WorkBuddy 不画余额行（用户决定）");
assert.equal(entry.extras.some(row => row.kind === "balance"), false, "上游 total 不作为余额行");

// 真实账号形状：10 个同名裂变包（剩 80.26 + 9×100）+ 月度 500 —— 980.26 必须看得见
const real = connectorMod.normalizeWorkBuddyCredits({ total: 1480.26000066, packages: [
	...Array.from({ length: 10 }, (_, i) => ({ packageName: "运营裂变包", remain: i === 0 ? 80.26000066 : 100, size: 100, monthly: false, expiresAtMs: AT + (i + 1) * 86400_000 })),
	{ packageName: "个人体验版", remain: 500, size: 500, monthly: true, refreshAtMs: AT + 14 * 86400_000 }
] });
assert.equal(real.windows.length, 2, "10 个同名礼包聚合成一根窗口（不刷屏）");
assert.equal(real.windows[1].label, "运营裂变包 ×10", "同名礼包窗口名带个数");
assert.equal(real.windows[1].detail.limit, 1000, "礼包聚合上限 1000");
assert.equal(real.windows[1].detail.used, 19.74, "礼包聚合已用 19.74");
assert.equal(real.extras[0]?.value.includes("剩余 980.26 credits（10 个）"), true, "注记写明 980.26 剩余");
assert.equal(real.extras.some(row => row.kind === "balance"), false, "不画余额行");

// 只有总积分、没有可画窗口：没有读数即失败（不拿 total 单独充数）
let balanceOnly = null;
try { connectorMod.normalizeWorkBuddyCredits({ total: 12.5, packages: [] }); } catch (e) { balanceOnly = e; }
assert.equal(balanceOnly?.code, "subusage/response", "只有 total 没有可画窗口 → 失败");

// 失败语义
const failing = (error) => connectorMod.createWorkBuddyConnector({ io: fs, now: clock, store, client: { ...client, fetchCredits: async () => { throw error; } } });
let authError = null;
try { await failing({ code: "WORKBUDDY_CREDENTIAL_REJECTED" }).usageEntry(); } catch (e) { authError = e; }
assert.equal(authError?.code, "subusage/auth", "凭据被网关拒绝 → auth（不回落）");
let rateError = null;
try { await failing(new upstreamMod.WorkBuddyUpstreamError(429, "", "slow down")).usageEntry(); } catch (e) { rateError = e; }
assert.equal(rateError?.code, "subusage/rate-limit", "429 → rate-limit");
assert.equal(rateError?.details?.retryable, true, "429 可重试");
let netError = null;
try { await failing(new TypeError("fetch failed")).usageEntry(); } catch (e) { netError = e; }
assert.equal(netError?.code, "subusage/network", "fetch 抛错 → network 可重试");

// 没有任何可读积分（无窗口且无 total）→ 如实失败
let noPack = null;
try { connectorMod.normalizeWorkBuddyCredits({ total: 0, packages: [{ packageName: "礼包", remain: 0, size: 20, monthly: false }] }); } catch (e) { noPack = e; }
assert.equal(noPack?.code, "subusage/response", "没有可读积分即失败（不画 OK）");

// connectState
const state = await connector.connectState("workbuddy");
assert.equal(state.login.state, "signed-in", "connectState 登录态");
assert.equal(state.checkin?.credits, 50, "签到状态带当日奖励");
assert.equal(state.chatReady, false, "对话路由第二步接管前 chatReady=false");

// 签到：先读状态；已签 → already；未签 → 领取
const claim = await connector.connectAction("workbuddy", "checkin");
assert.equal(claim.ok, true, "签到成功");
assert.equal(claim.credit, 50, "签到返回奖励");
assert.equal(calls.includes("claim"), true, "真的调用了领取");
const claimedClient = { ...client, fetchCheckinStatus: async () => ({ active: true, todayCheckedIn: true, streakDays: 4, dailyCredit: 50 }) };
const already = await connectorMod.createWorkBuddyConnector({ io: fs, now: clock, store, client: claimedClient }).connectAction("workbuddy", "checkin");
assert.equal(already.already, true, "今日已签 → already（不重复领取）");
const inactive = await connectorMod.createWorkBuddyConnector({ io: fs, now: clock, store, client: { ...client, fetchCheckinStatus: async () => ({ active: false }) } }).connectAction("workbuddy", "checkin").catch(e => e);
assert.equal(inactive?.code, "subusage/response", "活动未开启/企业账号 → 如实说明");

// 目录同步
const sync = await connector.connectAction("workbuddy", "sync-models");
assert.equal(sync.ok, true, "目录同步成功");
const glm = sync.catalog.find(row => row.id === "glm-5.3");
assert.equal(glm?.rate, "x0.79", "倍率两位小数");
assert.equal(glm?.contextWindow, 200000, "上下文");
assert.equal(glm?.maxOutputTokens, 8192, "最大输出");
assert.deepEqual(glm?.efforts, ["low", "high"], "可选思考档位");
assert.equal(glm?.defaultEffort, "high", "默认思考档位");
assert.equal(glm?.multimodal, true, "图片输入（原生多模态）");
assert.equal(sync.catalog.find(row => row.id === "hy3")?.reasoningSupported, undefined, "无 reasoning 块的行不标推理");
assert.equal(synced.length, 1, "同步后通知对话适配器");
const savedRaw = JSON.parse(fs.files.get(settingsMod.CONFIG_PATH));
assert.equal(savedRaw.connect.workbuddy.catalog.length, 2, "目录持久化到 connect.workbuddy.catalog");

// 勾选
const save = await connector.connectAction("workbuddy", "save-models", { enabledModelIds: ["glm-5.3", 42, "glm-5.3"] });
assert.deepEqual(save.enabledModelIds, ["glm-5.3"], "启用集合去重且只收字符串");
assert.deepEqual(selected.at(-1), ["glm-5.3"], "勾选即时通知对话适配器");

// 测试按钮（第二步前）
let testError = null;
try { await connector.connectAction("workbuddy", "test-models"); } catch (e) { testError = e; }
assert.equal(testError?.code, "subusage/unknown-provider", "对话路由未接管时测试如实拒绝");

// OAuth：发起（打桩全局 fetch）→ 轮询 → 落封存副本 → 重新检测
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
	const text = String(url);
	const json = body => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
	if (text.includes("/auth/state")) return json({ code: 0, data: { state: "st-1", authUrl: "https://www.codebuddy.cn/login?state=st-1" } });
	if (text.includes("/auth/token")) return json({ code: 0, data: { accessToken: "oauth-at", refreshToken: "oauth-rt", expiresIn: 3600, domain: "www.codebuddy.cn" } });
	if (text.includes("/account")) return json({ code: 0, data: { uid: "u-1", nickname: "OAuth 账号" } });
	throw new Error("unexpected fetch: " + text);
};
try {
	const started = await connector.connectAction("workbuddy", "oauth-start");
	assert.equal(started.ok, true, "OAuth 发起成功");
	assert.equal(started.verificationUri, "https://www.codebuddy.cn/login?state=st-1", "返回授权页地址");
	assert.equal(typeof started.loginId === "string" && started.loginId.startsWith("wbo_"), true, "返回会话 id");
	const polled = await connector.connectAction("workbuddy", "oauth-poll", { loginId: started.loginId });
	assert.equal(polled.done, true, "轮询完成");
	const after = await connector.connectState("workbuddy");
	assert.equal(after.login.source, "plugin", "OAuth 登录后来源为 plugin");
	assert.equal(after.login.accountName, "OAuth 账号", "OAuth 账号显示名");
	const rawOwn = JSON.parse(fs.files.get(OWN_PATH));
	assert.equal(JSON.stringify(rawOwn).includes("oauth-at"), false, "OAuth 令牌同样封存落盘");
	const loggedOut = await connector.connectAction("workbuddy", "logout");
	assert.equal(loggedOut.ok, true, "退出登录成功");
	assert.equal((await connector.connectState("workbuddy")).login.source, "desktop", "退出后回到桌面端账号");
} finally {
	globalThis.fetch = realFetch;
}

// ── 对话桥：chatReady / 测试（按配置发请求）─────────────────────────────────
{
	const bridged = connectorMod.createWorkBuddyConnector({ io: fs, now: clock, store, client });
	assert.equal((await bridged.connectState("workbuddy")).chatReady, false, "未接桥 chatReady=false");
	const probes = [];
	bridged.setChatBridge({
		probe: async (request, signal) => {
			probes.push(request);
			return { ok: true, status: 200, retryAfter: null, response: { body: new Response("data: chunk").body } };
		}
	});
	assert.equal((await bridged.connectState("workbuddy")).chatReady, true, "接桥后 chatReady=true");
	const result = await bridged.connectAction("workbuddy", "test-models");
	assert.deepEqual(result.results.map(r => [r.id, r.verdict]), [["glm-5.3", "available"]], "探针：可用");
	assert.equal(probes[0].body.reasoning_effort, "high", "探针带上目录行的默认思考强度");
	assert.equal(typeof probes[0].credential.accessToken === "string" && probes[0].credential.accessToken.length > 0, true, "探针带凭据（走凭据层，含续期）");
	const single = await bridged.connectAction("workbuddy", "test-models", { ids: ["hy3"] });
	assert.deepEqual(single.results.map(r => r.id), ["hy3"], "行内单测只测该模型");
	assert.equal(probes.at(-1).body.reasoning_effort, undefined, "无默认档的模型不带 reasoning_effort（不编造）");
}

assert.summary();
