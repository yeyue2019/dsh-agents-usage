// tests/test-host-service.mjs —— Host 服务编排回归（注入 io/fetch/now，零网络零落盘）。
// 覆盖：env-only 凭据两级解析、60s TTL 缓存与 force 穿透、可重试失败 retainPrevious(stale)、
// 开关关闭静默缺席、save 持久化与 revision 冲突、未知 provider、detectConfigured。
import { loadHostModule, makeAssert } from "./helpers.mjs";
// 豆包上游 homeDir() 读 USERPROFILE：重定向到临时目录，测试绝不触碰真实密封凭据/真实网络。
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const SANDBOX = mkdtempSync(join(tmpdir(), "dsh-test-home-"));
// 全部家目录环境变量一起沙箱化：WorkBuddy 桌面端凭据候选里有 %LOCALAPPDATA%CodeBuddyExtension…，
// 只改 USERPROFILE 拦不住（曾因此用真实凭据发出一次只读积分请求）。
for (const name of ["USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "DSH_HOME"]) process.env[name] = SANDBOX;

const assert = makeAssert();
const mod = await loadHostModule();

// ── 测试基建 ────────────────────────────────────────────────────────────────
function makeCtx({ env = {}, providers = [], credentials = null, services = {} } = {}) {
	return {
		__env: env,
		get(name) {
			if (name === "credentials" && credentials) return credentials;
			return services[name];
		},
		llm: { listProviders: () => providers.map(id => ({ id })) },
		effect() { }
	};
}
function makeIo(files = new Map()) {
	return {
		mkdirSync() { },
		readFileSync: p => {
			const v = files.get(p);
			if (v === undefined) { const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; }
			return v;
		},
		writeFileSync: (p, c) => files.set(p, c),
		renameSync: (from, to) => { files.set(to, files.get(from)); files.delete(from); }
	};
}
function makeFetch(routes) {
	let calls = 0;
	const fn = async url => {
		calls += 1;
		const route = routes.get(url) ?? routes.get("*");
		if (!route) throw new Error("unexpected fetch: " + url);
		if (route.networkError) throw new TypeError("fetch failed");
		const status = route.status ?? 200;
		return {
			status, ok: status >= 200 && status < 300,
			headers: { get: () => null },
			body: null,
			text: async () => JSON.stringify(route.body)
		};
	};
	fn.calls = () => calls;
	return fn;
}

const KIMI_URL = "https://api.kimi.com/coding/v1/usages";
const KIMI_BODY = { usages: { limit_5h: { used_ratio: 0.1, reset_time: "2026-12-12T22:00:00Z" }, limit_7d: { used_ratio: 0.2, reset_time: "2026-12-16T00:00:00Z" } } };
let clock = 1_000_000;

// ── 1. 无环境 Key → no-key 行动项 ───────────────────────────────────────────
{
	const svc = new mod.AgentsUsageService(makeCtx(), { io: makeIo(), fetch: makeFetch(new Map()), now: () => clock });
	const result = await svc.refresh({ providerIds: ["kimi-coding"], force: false });
	const entry = result.entries[0];
	assert.equal(entry.state, "no-key", "无 Key → state no-key");
	assert.equal(entry.errorCode, "subusage/no-key", "no-key 错误码");
	assert.equal(entry.error.includes("KIMI_CODING_API_KEY"), true, "no-key 文案点名环境变量");
	assert.equal(entry.windows.length === 0 && entry.extras.length === 0, true, "no-key 不带数据");
	assert.equal(result.configured["kimi-coding"], false, "detectConfigured 无路由");
}

// ── 2. env Key + 成功读取 + TTL 缓存 + force 穿透 ───────────────────────────
{
	const routes = new Map([
		[KIMI_URL, { body: KIMI_BODY }],
		["https://api.kimi.com/coding/v1/me", { body: { user_level_name: "Allegro" } }]
	]);
	const fetcher = makeFetch(routes);
	const svc = new mod.AgentsUsageService(makeCtx({ env: { KIMI_CODING_API_KEY: "sk-kimi-x" }, providers: ["kimi-coding"] }), { io: makeIo(), fetch: fetcher, now: () => clock });
	const first = await svc.refresh({ providerIds: ["kimi-coding"], force: false });
	const entry = first.entries[0];
	assert.equal(entry.state, "ok", "env Key → 读取成功");
	assert.equal(entry.keySource, "env", "keySource = env");
	assert.equal(entry.windows.length, 2, "Kimi 两窗");
	assert.equal(entry.windows[0].percent, 10, "Kimi used_ratio ×100");
	assert.equal(entry.extras[0]?.value, "Allegro", "Kimi /me 套餐徽标");
	assert.equal(typeof entry.updatedAt === "string", true, "updatedAt ISO");
	assert.equal(first.configured["kimi-coding"], true, "detectConfigured 有路由");

	// TTL 内第二次读取：缓存命中，fetch 不再调用。
	clock += 1000;
	await svc.refresh({ providerIds: ["kimi-coding"], force: false });
	assert.equal(fetcher.calls(), 2, "TTL 内缓存命中（usages+me 共 2 次，不再增长）");
	// force 穿透缓存。
	clock += 1000;
	await svc.refresh({ providerIds: ["kimi-coding"], force: true });
	assert.equal(fetcher.calls(), 4, "force 穿透缓存重新取数");
	// 超过 TTL 后自然过期。
	clock += 61000;
	await svc.refresh({ providerIds: ["kimi-coding"], force: false });
	assert.equal(fetcher.calls(), 6, "TTL 过期后重新取数");
}

// ── 3. 凭据服务优先于启动环境 ───────────────────────────────────────────────
{
	const fetcher = makeFetch(new Map([[KIMI_URL, { body: KIMI_BODY }], ["https://api.kimi.com/coding/v1/me", { body: {} }]]));
	const ctx = makeCtx({
		env: { KIMI_CODING_API_KEY: "sk-from-env" },
		credentials: { resolve: async () => ({ value: "sk-from-cred" }) }
	});
	const svc = new mod.AgentsUsageService(ctx, { io: makeIo(), fetch: fetcher, now: () => clock });
	const result = await svc.refresh({ providerIds: ["kimi-coding"], force: false });
	assert.equal(result.entries[0].keySource, "credentials", "凭据服务优先");
	// 凭据服务缺席时回落启动环境。
	const ctx2 = makeCtx({ env: { KIMI_CODING_API_KEY: "sk-from-env" }, credentials: { resolve: async () => undefined } });
	const svc2 = new mod.AgentsUsageService(ctx2, { io: makeIo(), fetch: fetcher, now: () => clock });
	const result2 = await svc2.refresh({ providerIds: ["kimi-coding"], force: false });
	assert.equal(result2.entries[0].keySource, "env", "凭据服务缺席回落环境变量");
}

// ── 4. 可重试失败：上次成功 → retainPrevious(stale)；无上次 → error 行 ──────
{
	const okRoutes = new Map([[KIMI_URL, { body: KIMI_BODY }], ["https://api.kimi.com/coding/v1/me", { body: {} }]]);
	const svc = new mod.AgentsUsageService(makeCtx({ env: { KIMI_CODING_API_KEY: "sk" } }), { io: makeIo(), fetch: makeFetch(okRoutes), now: () => clock });
	await svc.refresh({ providerIds: ["kimi-coding"], force: false });
	// 上游开始 500：旧数据挂回，标 stale。
	svc.fetcher = makeFetch(new Map([[KIMI_URL, { status: 500 }], ["https://api.kimi.com/coding/v1/me", { status: 500 }]]));
	const stale = await svc.refresh({ providerIds: ["kimi-coding"], force: true });
	assert.equal(stale.entries[0].state, "ok", "可重试失败回放旧数据 state=ok");
	assert.equal(stale.entries[0].freshness, "stale", "标 stale");
	assert.equal(stale.entries[0].retainPrevious, true, "retainPrevious 标记");
	assert.equal(stale.entries[0].windows.length, 2, "旧窗口保留");
	// 无上次成功的全新服务：如实报错。
	const svc2 = new mod.AgentsUsageService(makeCtx({ env: { KIMI_CODING_API_KEY: "sk" } }), {
		io: makeIo(), now: () => clock,
		fetch: makeFetch(new Map([[KIMI_URL, { status: 500 }], ["https://api.kimi.com/coding/v1/me", { status: 500 }]]))
	});
	const failed = await svc2.refresh({ providerIds: ["kimi-coding"], force: false });
	assert.equal(failed.entries[0].state, "error", "无旧数据如实报错");
	assert.equal(failed.entries[0].errorCode, "subusage/http", "HTTP 5xx 错误码");
	assert.equal(failed.entries[0].retryable, true, "5xx 可重试");
	// 认证失败不可重试、不回落。
	const svc3 = new mod.AgentsUsageService(makeCtx({ env: { KIMI_CODING_API_KEY: "sk" } }), {
		io: makeIo(), now: () => clock,
		fetch: makeFetch(new Map([[KIMI_URL, { status: 401 }], ["https://api.kimi.com/coding/v1/me", { status: 401 }]]))
	});
	const auth = await svc3.refresh({ providerIds: ["kimi-coding"], force: false });
	assert.equal(auth.entries[0].errorCode, "subusage/auth", "401 归 auth");
	assert.equal(auth.entries[0].retryable, false, "认证失败不可重试");
}

// ── 5. 开关关闭 = 静默缺席；save 持久化 + revision ──────────────────────────
{
	const files = new Map();
	const fetcher = makeFetch(new Map([[KIMI_URL, { body: KIMI_BODY }], ["https://api.kimi.com/coding/v1/me", { body: {} }], ["*", { body: { is_available: true, balance_infos: [{ currency: "CNY", total_balance: "1.00" }] } }]]));
	const svc = new mod.AgentsUsageService(makeCtx({ env: { KIMI_CODING_API_KEY: "sk", DEEPSEEK_API_KEY: "sk-ds" } }), { io: makeIo(files), fetch: fetcher, now: () => clock });
	const before = await svc.refresh({ providerIds: [], force: false });
	// 全量轮询不代取联动（无 sources）→ 豆包/WB 探测式缺席；Trae 走连接器（无登录 → 可行动错误条目），
	// 5 家直连 + Trae 一条 = 6。
	assert.equal(before.entries.length, 8, "全量默认 5 家直连 + Trae/豆包/WorkBuddy 连接器（联动无 sources 静默缺席）");
	const traeEntry = before.entries.find(e => e.providerId === "trae");
	assert.equal(traeEntry?.state, "error", "Trae 未登录（测试环境无桌面端文件）如实报错");
	assert.equal(traeEntry?.errorCode, "subusage/no-key", "Trae 未登录归 no-key（不是桥未装）");
	const doubaoEntry = before.entries.find(e => e.providerId === "doubao");
	assert.equal(doubaoEntry?.state, "error", "豆包未登录（测试环境无密封凭据）如实报错");
	assert.equal(doubaoEntry?.errorCode, "subusage/no-key", "豆包未登录归 no-key");
	const wbEntry = before.entries.find(e => e.providerId === "workbuddy");
	assert.equal(wbEntry?.state, "error", "WorkBuddy 未登录（测试环境无桌面端文件/自有副本）如实报错");
	assert.equal(wbEntry?.errorCode, "subusage/no-key", "WorkBuddy 未登录归 no-key");
	const revision = before.settings.revision;
	assert.equal(typeof revision === "string" && revision.length > 0, true, "revision 令牌");
	// 关掉 Kimi：全量查询不再出现，点名查询也缺席。
	const afterSave = await svc.save({ expectedRevision: revision, visibility: { providers: { "kimi-coding": false } } });
	assert.equal(afterSave.entries.some(e => e.providerId === "kimi-coding"), false, "关闭后全量查询缺席");
	const named = await svc.refresh({ providerIds: ["kimi-coding"], force: false });
	assert.equal(named.entries.length, 0, "关闭后点名查询静默缺席");
	// 落盘内容包含开关。
	const stored = JSON.parse(files.get(mod.CONFIG_PATH));
	assert.equal(stored.visibility.providers["kimi-coding"], false, "开关持久化");
	// revision 过期拒绝保存。
	let threw = null;
	try { await svc.save({ expectedRevision: "bogus", visibility: { providers: { "deepseek": false } } }); } catch (e) { threw = e; }
	assert.equal(threw?.code, "subusage/config-changed", "revision 冲突拒绝");
	// 重新打开。
	const reopened = await svc.save({ visibility: { providers: { "kimi-coding": true } } });
	assert.equal(reopened.entries.some(e => e.providerId === "kimi-coding" && e.state === "ok"), true, "重开后恢复");
	// 未知 id 过滤 + 可读原因。
	const unknown = await svc.refresh({ providerIds: ["bogus"], force: false });
	assert.equal(unknown.entries.length, 1, "未知 id 不回退全量拉取");
	assert.equal(unknown.entries[0]?.errorCode, "subusage/unknown-provider", "未知 id 给可读原因");
}

// ── 6. DeepSeek 双源：账号服务就绪 → 账号余额；未就绪 → API Key 回落 ────────
{
	// 账号就绪：不走 Key 解析，keySource = account-service；金额保留两位小数（上游给 "42.5"）。
	const account = {
		getState: async () => ({ status: "credential-stored" }),
		getBalance: async () => ({ status: "ready", value: [{ currency: "USD", balance: "1.00" }, { currency: "CNY", balance: "42.5" }] })
	};
	const svc = new mod.AgentsUsageService(makeCtx({ services: { deepseekAccount: account } }), { io: makeIo(), fetch: makeFetch(new Map()), now: () => clock });
	const result = await svc.refresh({ providerIds: ["deepseek"], force: false });
	assert.equal(result.entries[0].state, "ok", "DeepSeek 账号就绪 → 读取成功");
	assert.equal(result.entries[0].keySource, "account-service", "keySource = account-service");
	assert.equal(result.entries[0].extras[0]?.value, "42.50 CNY", "账号余额行");
	// 账号服务报 null（未登录）→ auth 错误，不回落 Key。
	const notLogged = { getState: async () => ({ status: "credential-stored" }), getBalance: async () => null };
	const svc2 = new mod.AgentsUsageService(makeCtx({ services: { deepseekAccount: notLogged } }), { io: makeIo(), fetch: makeFetch(new Map()), now: () => clock });
	const result2 = await svc2.refresh({ providerIds: ["deepseek"], force: false });
	assert.equal(result2.entries[0].errorCode, "subusage/auth", "账号未登录 → auth 错误");
	// 服务在场但未就绪（getState 非 credential-stored）→ 回落 Key 路径。
	const notReady = { getState: async () => ({ status: "none" }), getBalance: async () => null };
	const fetcher = makeFetch(new Map([["*", { body: { is_available: true, balance_infos: [{ currency: "CNY", total_balance: "1.00" }] } }]]));
	const svc3 = new mod.AgentsUsageService(makeCtx({ env: { DEEPSEEK_API_KEY: "sk-ds" }, services: { deepseekAccount: notReady } }), { io: makeIo(), fetch: fetcher, now: () => clock });
	const result3 = await svc3.refresh({ providerIds: ["deepseek"], force: false });
	assert.equal(result3.entries[0].state, "ok", "账号未就绪回落 API Key");
	assert.equal(result3.entries[0].keySource, "env", "回落路径 keySource = env");
	// 服务缺席 + 无 Key → no-key 带双源提示。
	const svc4 = new mod.AgentsUsageService(makeCtx(), { io: makeIo(), fetch: makeFetch(new Map()), now: () => clock });
	const result4 = await svc4.refresh({ providerIds: ["deepseek"], force: false });
	assert.equal(result4.entries[0].state, "no-key", "双源都缺席 → no-key");
	assert.equal(result4.entries[0].error.includes("DEEPSEEK_API_KEY"), true, "no-key 提示覆盖账号与 Key 两种途径");
}

// ── 7. MiMo 双端点：订阅 Key 走套餐端点，认证失败回落余额端点 ────────────────
{
	const PLAN_URL = "https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan";
	const BAL_URL = "https://api.xiaomimimo.com/v1/platform/balance";
	// 订阅 Key：套餐端点直接命中。
	const planRoutes = new Map([[PLAN_URL, { body: { object: "token_plan", plan_code: "pro", period: { end_at: "2026-12-29 23:59:59" }, quota: { total_credits: 10000, used_credits: 2000, remaining_credits: 8000 } } }]]);
	const svc = new mod.AgentsUsageService(makeCtx({ env: { XIAOMI_TOKEN_PLAN_CN_API_KEY: "sk-cp-x" } }), { io: makeIo(), fetch: makeFetch(planRoutes), now: () => clock });
	const ok = await svc.refresh({ providerIds: ["xiaomi-token-plan-cn"], force: false });
	assert.equal(ok.entries[0].state, "ok", "MiMo 订阅 Key → 套餐端点成功");
	assert.equal(ok.entries[0].windows[0]?.percent, 20, "MiMo 套餐窗口读数");
	// 套餐端点 401（该 Key 是按量 Key）→ 自动回落余额端点。
	const fallbackRoutes = new Map([[PLAN_URL, { status: 401 }], [BAL_URL, { body: { object: "balance", is_available: true, balance_infos: [{ currency: "CNY", total_available: "500.50" }] } }]]);
	const svc2 = new mod.AgentsUsageService(makeCtx({ env: { XIAOMI_TOKEN_PLAN_CN_API_KEY: "sk-x" } }), { io: makeIo(), fetch: makeFetch(fallbackRoutes), now: () => clock });
	const fallback = await svc2.refresh({ providerIds: ["xiaomi-token-plan-cn"], force: false });
	assert.equal(fallback.entries[0].state, "ok", "套餐端点 401 回落余额端点");
	assert.equal(fallback.entries[0].extras[0]?.value, "500.50 CNY", "回落余额读数");
	// 两端点都认证失败 → 如实报 auth，不掩盖。
	const bothAuth = new Map([[PLAN_URL, { status: 401 }], [BAL_URL, { status: 403 }]]);
	const svc3 = new mod.AgentsUsageService(makeCtx({ env: { XIAOMI_TOKEN_PLAN_CN_API_KEY: "bad" } }), { io: makeIo(), fetch: makeFetch(bothAuth), now: () => clock });
	const failed = await svc3.refresh({ providerIds: ["xiaomi-token-plan-cn"], force: false });
	assert.equal(failed.entries[0].errorCode, "subusage/auth", "双端点都 401 → auth 错误");
	// 套餐端点 5xx（非认证类失败）不回落，如实报错。
	const serverError = new Map([[PLAN_URL, { status: 500 }]]);
	const svc4 = new mod.AgentsUsageService(makeCtx({ env: { XIAOMI_TOKEN_PLAN_CN_API_KEY: "sk" } }), { io: makeIo(), fetch: makeFetch(serverError), now: () => clock });
	const err5xx = await svc4.refresh({ providerIds: ["xiaomi-token-plan-cn"], force: false });
	assert.equal(err5xx.entries[0].errorCode, "subusage/http", "非认证失败不回落");
}

// ── 8. 豆包现在是连接器直读：sources 套路已移除，点名查询走连接器条目（未登录 → no-key，
//    由上游语义测试覆盖 tests/test-doubao-connector.mjs）。
{
	const svc = new mod.AgentsUsageService(makeCtx(), { io: makeIo(), fetch: makeFetch(new Map()), now: () => clock });
	const named = await svc.refresh({ providerIds: ["doubao"], force: false });
	assert.equal(named.entries[0]?.state, "error", "豆包点名 → 连接器读取（未登录如实报错）");
	assert.equal(named.entries[0]?.errorCode, "subusage/no-key", "豆包点名错误归 no-key");
}

// ── 9. WorkBuddy / Trae 连接器直读：sources（页面代取形状）已不是它们的输入；测试环境没有
//    桌面端登录文件（全部家目录环境变量已沙箱化），点名查询如实给 no-key。
//    归一化与动作断言在 tests/test-workbuddy-connector.mjs / tests/test-trae-connector.mjs。
{
	const svc = new mod.AgentsUsageService(makeCtx(), { io: makeIo(), fetch: makeFetch(new Map()), now: () => clock });
	const wbNamed = await svc.refresh({ providerIds: ["workbuddy"], force: false });
	assert.equal(wbNamed.entries[0]?.state, "error", "WorkBuddy 点名 → 连接器读取（无登录文件如实报错）");
	assert.equal(wbNamed.entries[0]?.errorCode, "subusage/no-key", "WorkBuddy 点名错误归 no-key");
	assert.equal(wbNamed.entries[0]?.error.includes("WorkBuddy"), true, "错误文案点名 WorkBuddy");
	const traeNamed = await svc.refresh({ providerIds: ["trae"], force: false });
	assert.equal(traeNamed.entries[0]?.state, "error", "Trae 点名 → 连接器读取（无登录文件如实报错）");
	assert.equal(traeNamed.entries[0]?.errorCode, "subusage/no-key", "Trae 点名错误归 no-key");
	assert.equal(traeNamed.entries[0]?.error.includes("Trae CN"), true, "错误文案点名 Trae CN");
}

// ── 10. 对话路由注册状态（诊断）：落盘到 CHAT_STATUS_PATH，connectRead 带出，注册后核对 ─────
{
	const files = new Map();
	let captured = null;
	const ctx = { ...makeCtx(), inject: (deps, cb) => { captured = cb; } };
	const svc = new mod.AgentsUsageService(ctx, { io: makeIo(files), fetch: makeFetch(new Map()), now: () => clock });
	const readStatus = () => JSON.parse(files.get(mod.CHAT_STATUS_PATH));
	let status = readStatus();
	assert.equal(status.inject.state, "pending", "启动时 inject 回调未跑：pending");
	assert.deepEqual(Object.keys(status.routes).sort(), ["connect-trae-models", "doubao", "workbuddy"], "三条路由各有状态");
	assert.equal(status.routes.doubao.state, "pending", "路由初始 pending");
	const pending = await svc.connectRead({ provider: "doubao" });
	assert.equal(pending.chat?.state, "pending", "connectRead 带出路由状态（页面据此提示）");

	// inject 回调跑了，但 llm.registerAdapter 不在：如实记失败，不假装注册了
	captured({ llm: {} });
	status = readStatus();
	assert.equal(status.inject.state, "failed", "registerAdapter 不可用 → inject 记 failed");
	assert.equal(status.inject.detail.includes("registerAdapter"), true, "失败原因写明 registerAdapter");

	// 注册后核对：走运行时（listProviders / listModels / resolveModelInfo）
	const runtime = (route, over = {}) => ({
		llm: {
			listProviders: () => [{ id: route }],
			listModels: async r => [{ id: `${r}-m1` }, { id: `${r}-m2` }],
			resolveModelInfo: async () => ({ id: "m1" }),
			...over
		}
	});
	await svc._verifyChat(runtime("doubao"), "doubao", {});
	status = readStatus();
	assert.equal(status.routes.doubao.state, "ready", "路由在 listProviders 且能报出模型 → ready");
	assert.equal(status.routes.doubao.models, 2, "记录报出的模型数");

	await svc._verifyChat(runtime("workbuddy", { listProviders: () => [] }), "workbuddy", {});
	assert.equal(readStatus().routes.workbuddy.state, "failed", "注册后 listProviders 里没有该路由 → failed");
	assert.equal(readStatus().routes.workbuddy.detail.includes("listProviders"), true, "失败原因写明 listProviders");

	await svc._verifyChat(runtime("connect-trae-models", { listModels: async () => { throw new TypeError("adapter.listModels is not a function"); } }), "connect-trae-models", {});
	status = readStatus();
	assert.equal(status.routes["connect-trae-models"].state, "failed", "运行时 listModels 抛错 → failed");
	assert.equal(status.routes["connect-trae-models"].detail.includes("adapter.listModels is not a function"), true, "失败原因带原始报错");

	// 目录投影逐个 resolveModelInfo：任何一个抛错，这家在选择器里就整家消失 → 如实记 failed。
	await svc._verifyChat(runtime("doubao", { resolveModelInfo: async (_route, id) => { if (id === "doubao-m2") throw new TypeError("bad model row"); return { id }; } }), "doubao", {});
	status = readStatus();
	assert.equal(status.routes.doubao.state, "failed", "任一模型 resolveModelInfo 抛错 → failed（选择器里这家会消失）");
	assert.equal(status.routes.doubao.detail.includes("resolveModelInfo") && status.routes.doubao.detail.includes("bad model row"), true, "失败原因点名 resolveModelInfo 与原始报错");
	assert.equal(status.routes.doubao.models, 2, "失败时仍记录模型数");

	// 恢复 ready，供下面 connectRead 断言
	await svc._verifyChat(runtime("doubao"), "doubao", {});
	const after = await svc.connectRead({ provider: "doubao" });
	assert.equal(after.chat?.state, "ready", "connectRead 反映最新路由状态");
}

// ── 11. WorkBuddy 对话路由：真实连接器 + 真实 shim（沙箱里无凭据、无网络）——
//    回归：连接器给的是凭据层对象本身，service 当成工厂函数调用会在真机上抛
//    「connector.credentialStore is not a function」（真机状态文件里抓到的）。
{
	const files = new Map();
	files.set(mod.CONFIG_PATH, JSON.stringify({
		revision: 1, visibility: { providers: {} },
		connect: { workbuddy: {
			catalog: [{ id: "glm-5.3", name: "GLM-5.3", contextWindow: 200000, efforts: ["low", "high"], defaultEffort: "high", reasoningSupported: true }],
			enabledModelIds: ["glm-5.3"]
		} }
	}));
	const svc = new mod.AgentsUsageService(makeCtx(), { io: makeIo(files), fetch: makeFetch(new Map()), now: () => clock });
	const disposers = [];
	const registered = [];
	const scope = {
		effect: fn => { const dispose = fn(); if (typeof dispose === "function") disposers.push(dispose); },
		llm: {
			registerAdapter: routes => { registered.push(...routes); },
			listProviders: () => registered.map(id => ({ id })),
			listModels: async () => [{ id: "glm-5.3" }],
			resolveModelInfo: async () => ({ id: "glm-5.3" })
		}
	};
	svc._registerWorkBuddyChat(scope);
	const deadline = Date.now() + 10000;
	let status;
	for (;;) {
		status = JSON.parse(files.get(mod.CHAT_STATUS_PATH));
		if (status.routes.workbuddy.state !== "pending" || Date.now() > deadline) break;
		await new Promise(resolve => setTimeout(resolve, 50));
	}
	assert.equal(status.routes.workbuddy.state, "ready", `WorkBuddy 路由注册成功（真实连接器 + 真实 shim）${status.routes.workbuddy.detail ? ` — ${status.routes.workbuddy.detail}` : ""}`);
	assert.deepEqual(registered, ["workbuddy"], "注册路由 id 为 workbuddy");
	assert.equal(status.routes.workbuddy.models, 1, "注册后核对走运行时 listModels");
	for (const dispose of disposers) dispose();
}

assert.summary();
