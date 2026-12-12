// tests/test-host-service.mjs —— Host 服务编排回归（注入 io/fetch/now，零网络零落盘）。
// 覆盖：env-only 凭据两级解析、60s TTL 缓存与 force 穿透、可重试失败 retainPrevious(stale)、
// 开关关闭静默缺席、save 持久化与 revision 冲突、未知 provider、detectConfigured。
import { loadHostModule, makeAssert } from "./helpers.mjs";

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
	// 全量轮询不代取联动（无 sources）→ 豆包/WB/Trae 探测式缺席，只剩 5 家直连。
	assert.equal(before.entries.length, 5, "全量默认 5 家直连（联动无 sources 静默缺席）");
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

// ── 8. 豆包桥联动：页面代取 sources → 归一化；404 缺席；失败 stale ───────────
{
	const ROUTE_BODY = { ok: true, plan: "doubao-pro", exhausted: false, windows: { monthly: { usedPercent: 34, resetsAt: "2026-12-31T00:00:00.000Z", usedAmount: 3400, totalAmount: 10000 }, incentive: [{ usedPercent: 10, label: "激励额度", usedAmount: 100, totalAmount: 1000 }] }, available: 6600, error: null };
	const source = rows => ({ providerIds: ["doubao"], force: false, sources: rows });
	const svc = new mod.AgentsUsageService(makeCtx(), { io: makeIo(), fetch: makeFetch(new Map()), now: () => clock });
	const ok = await svc.refresh(source([{ providerId: "doubao", ok: true, status: 200, body: ROUTE_BODY }]));
	const entry = ok.entries.find(e => e.providerId === "doubao");
	assert.equal(entry?.state, "ok", "豆包 sources → 归一化成功");
	assert.equal(entry.windows.length, 2, "豆包 月度+激励窗口");
	assert.equal(entry.keySource, "bridge", "豆包 keySource = bridge");
	// 桥未装（页面 fetch 404）：默认查询静默缺席；点名查询给安装指引。
	const notFound = await svc.refresh({ providerIds: [], force: false, sources: [{ providerId: "doubao", ok: false, status: 404, body: null }] });
	assert.equal(notFound.entries.some(e => e.providerId === "doubao"), false, "404 默认查询静默缺席");
	const named = await svc.refresh({ providerIds: ["doubao"], force: false, sources: [{ providerId: "doubao", ok: false, status: 404, body: null }] });
	assert.equal(named.entries[0]?.errorCode, "subusage/bridge-missing", "404 点名给安装指引");
	// 页面代取失败（非 404）：上次成功数据 stale 回放。
	const failed = await svc.refresh(source([{ providerId: "doubao", ok: false, status: 500, body: null }]));
	const staleEntry = failed.entries.find(e => e.providerId === "doubao");
	assert.equal(staleEntry?.state, "ok", "代取失败回放旧数据 state=ok");
	assert.equal(staleEntry?.freshness, "stale", "标 stale");
	// 桥上游报错（body.ok=false）：可重试失败 → stale 回放。
	const upstreamError = await svc.refresh(source([{ providerId: "doubao", ok: true, status: 200, body: { ...ROUTE_BODY, ok: false, error: "登录已过期" } }]));
	assert.equal(upstreamError.entries.find(e => e.providerId === "doubao")?.freshness, "stale", "桥上游报错 stale 回放");
	// 缺 sources 行（限频窗口内跳过代取）：原样回放上次的成功读数——没有失败就不标 stale，
	// updatedAt 仍是上次成功读取的时间（时钟推进超过 TTL 也一样）。
	const lastGood = await svc.refresh(source([{ providerId: "doubao", ok: true, status: 200, body: ROUTE_BODY }]));
	clock += 61000;
	const noSource = await svc.refresh({ providerIds: ["doubao"], force: false });
	assert.equal(noSource.entries[0]?.state, "ok", "无 sources 行回放缓存");
	assert.equal(noSource.entries[0]?.freshness, "fresh", "限频跳过不是读取失败，不标 stale");
	assert.equal(noSource.entries[0]?.updatedAt, lastGood.entries[0]?.updatedAt, "回放的 updatedAt 保持上次成功读取时间");
	assert.equal(noSource.entries[0]?.error, undefined, "回放不带失败原因");
	// 非法 sources 行：wire 校验拒绝。
	let threw = null;
	try { await svc.refresh({ providerIds: ["doubao"], force: false, sources: [{ providerId: "kimi-coding", ok: true, status: 200, body: {} }] }); } catch (e) { threw = e; }
	assert.equal(threw !== null, true, "非代取型 provider 的 sources 行被拒绝");
	// 开关关闭：即使带了 sources 也静默缺席。
	await svc.save({ visibility: { providers: { "doubao": false } } });
	const off = await svc.refresh({ providerIds: [], force: false, sources: [{ providerId: "doubao", ok: true, status: 200, body: ROUTE_BODY }] });
	assert.equal(off.entries.some(e => e.providerId === "doubao"), false, "开关关闭优先于 sources");
}

// ── 9. WB / Trae 桥联动 ──────────────────────────────────────────────────────
{
	const svc = new mod.AgentsUsageService(makeCtx(), { io: makeIo(), fetch: makeFetch(new Map()), now: () => clock });
	// WB 未登录（ok:true 但 status signed-out）：auth 错误不回落旧数据。
	const signedOut = await svc.refresh({ providerIds: ["workbuddy"], force: false, sources: [{ providerId: "workbuddy", ok: true, status: 200, body: { status: "signed-out" } }] });
	assert.equal(signedOut.entries[0]?.errorCode, "subusage/auth", "WB 未登录 → auth 错误");
	assert.equal(signedOut.entries[0]?.error.includes("登录"), true, "WB 未登录文案指向登录");
	// WB 登录后：月度积分包窗口正常（不带余额行）。
	const wbOk = await svc.refresh({ providerIds: ["workbuddy"], force: false, sources: [{ providerId: "workbuddy", ok: true, status: 200, body: { status: "signed-in", accounts: [{ id: "a1" }], credits: { total: 5000, packages: [{ packageName: "个人月度", monthly: true, size: 500, remain: 500 }] } } }] });
	assert.equal(wbOk.entries[0]?.state, "ok", "WB 登录 → 读取成功");
	assert.equal(wbOk.entries[0]?.windows[0]?.label, "个人月度", "WB 月度包窗口");
	assert.equal(wbOk.entries[0]?.windows[0]?.percent, 0, "WB 已用 0 / 500");
	assert.equal(wbOk.entries[0]?.extras.some(e => e.kind === "balance"), false, "WB 不带余额行");
	// WB 没有月度包（只有总积分）：余额不再是读数 → 归一化失败如实报出。
	const wbNoPack = await svc.refresh({ providerIds: ["workbuddy"], force: false, sources: [{ providerId: "workbuddy", ok: true, status: 200, body: { status: "signed-in", accounts: [{ id: "a1" }], credits: { total: 980, packages: [] } } }] });
	assert.equal(wbNoPack.entries[0]?.state, "error", "WB 没有月度包 → 没有读数");
	assert.equal(wbNoPack.entries[0]?.errorCode, "subusage/response", "WB 没有月度包按响应形状失败（不可重试）");
	// Trae 池：sources 正常归一化——账号积分窗口恒画（真机形状：积分包不带 creditsLimit）。
	const traeOk = await svc.refresh({ providerIds: ["trae"], force: false, sources: [{ providerId: "trae", ok: true, status: 200, body: { ok: true, region: "cn", activeAccountId: "t-2", accounts: [{ id: "t-2", disabled: false, credits: { total: 600, consumed: 0, available: 600, packs: [], nearestExpiryMs: 1767139200000 } }] } }] });
	assert.equal(traeOk.entries[0]?.state, "ok", "Trae sources → 归一化成功");
	assert.equal(traeOk.entries[0]?.windows[0]?.label, "账号积分", "Trae 账号积分窗口");
	assert.equal(traeOk.entries[0]?.windows[0]?.percent, 0, "Trae 已用 0 / 600");
	assert.deepEqual(traeOk.entries[0]?.windows[0]?.detail, { used: 0, limit: 600, unit: "credits" }, "Trae 账号积分明细（过 wire 保留）");
	assert.equal(traeOk.entries[0]?.extras.some(e => e.kind === "balance"), false, "Trae 不带余额行");
	assert.equal(traeOk.entries[0]?.extras.some(e => e.value === "最近到期：2025-12-31"), true, "Trae 最近到期说明保留");
}

assert.summary();
