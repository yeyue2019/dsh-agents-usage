// dsh-agents-usage —— 订阅用量显示（Host 侧）
//
// 为 5 家订阅/余额型模型商拉取额度用量，归一成统一条目供 client 药丸/设置页渲染：
//   zai-coding-cn → open.bigmodel.cn 配额接口（Bearer ZAI_CODING_CN_API_KEY）
//   kimi-coding   → api.kimi.com/coding/v1/usages（Bearer KIMI_CODING_API_KEY）
//   minimax-cn    → api.minimaxi.com token_plan/remains（Bearer MINIMAX_CN_API_KEY）
//   deepseek      → api.deepseek.com/user/balance（Bearer DEEPSEEK_API_KEY，与推理同 Key）
//   mimo          → api.xiaomimimo.com/v1/platform/balance（Bearer MIMO_API_KEY，官方 API）
//
// 凭据只从环境读取（DSH 凭据服务 → 启动环境变量），**不提供手动输入、不落盘任何秘密**。
// 设置只保存显示开关（visibility），持久化在 ~/.dsh/dsh-agents-usage.json。
//
// 设计约定见 AGENTS.md：wire lossless、不猜、失败带语义（retryable/retainPrevious）、
// 归一化纯函数化（lib/providers/*，经 windowApi 与宿主通信）。

import { RemoteError, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { launchEnvironmentOf } from "@deepseek-ai/dsh-launch-environment";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { wireJson } from "./wire-json.js";
import { createWindowApi } from "./providers/shared.js";
import { normalizeKimi, normalizeZai, normalizeMinimax } from "./providers/subscriptions.js";
import { normalizeDeepseekBalance, normalizeDeepseekAccountBalance, normalizeMimoTokenPlan, normalizeMimoBalance } from "./providers/balances.js";
import { normalizeDoubaoQuota, normalizeWorkBuddyQuota, normalizeTraePoolStatus } from "./providers/linked.js";

const name = "dsh-agents-usage";
const SERVICE = "agentsUsage";
/** llm 服务用于检测本机已注册的模型路由（设置页「已接入」标记）。 */
const inject = ["llm"];
const VERSION = "0.1.0";

/**
 * provider 注册表：新增一家 = 这里加一行 + providers/ 下一个归一化函数 + fetchProvider
 * 一个分支 + Client PROVIDER_META/PROVIDER_ORDER/ROUTE_PROVIDER_ALIAS 同步 + 计数断言。
 * kind: "windows"（百分比窗口型）| "balance"（余额型）。
 */
const PROVIDERS = {
	// GLM Coding Plan（Z.ai）：套餐窗口；账户余额行按产品决策不展示，也不请求余额端点。
	"zai-coding-cn": {
		label: "GLM Coding Plan", envName: "ZAI_CODING_CN_API_KEY", kind: "windows",
		usageUrl: "https://open.bigmodel.cn/api/monitor/usage/quota/limit?type=1"
	},
	"kimi-coding": {
		label: "Kimi Code Plan", envName: "KIMI_CODING_API_KEY", kind: "windows",
		usageUrl: "https://api.kimi.com/coding/v1/usages",
		planUrl: "https://api.kimi.com/coding/v1/me"
	},
	"minimax-cn": {
		label: "MiniMax M Plan", envName: "MINIMAX_CN_API_KEY", kind: "windows",
		usageUrl: "https://api.minimaxi.com/v1/token_plan/remains"
	},
	// DeepSeek：双源自动判断——本机 deepseekAccount 服务就绪（已登录）走账号余额，
	// 否则回落 API Key（与推理同一把）。noKeyHint 覆盖两种可能，比通用文案更可行动。
	"deepseek": {
		label: "DeepSeek", envName: "DEEPSEEK_API_KEY", kind: "balance",
		usageUrl: "https://api.deepseek.com/user/balance",
		noKeyHint: "本机未检测到已登录的 DeepSeek 账号，也未配置 API Key：在 DSH 的账号与余额页登录，或设置环境变量 DEEPSEEK_API_KEY"
	},
	// MiMo：Token Plan 订阅 id 与本机 llm-pi-ai 路由 id 逐字一致，凭据就是路由的
	// apiKeyEnv（XIAOMI_TOKEN_PLAN_CN_API_KEY，与推理同一把订阅 Key）。
	// 官方 API 按 Key 类型分端点：订阅 Key 走套餐端点，按量 Key 走余额端点（认证失败自动回落）。
	// 响应字段依据社区实测记录（magpie#8464 / cc-switch#2488），已实机验证的部分见卡片读数。
	"xiaomi-token-plan-cn": {
		label: "Xiaomi MIMO Token Plan", envName: "XIAOMI_TOKEN_PLAN_CN_API_KEY", kind: "windows",
		usageUrl: "https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan",
		fallbackBalanceUrl: "https://api.xiaomimimo.com/v1/platform/balance"
	},
	// 豆包（桥接联动）：额度由兄弟插件 dsh-connect-doubao-plus 注册在 DSH 本机 web 服务的路由上
	// （/plugins/*）——由 Client 页面代取响应体、经 RPC sources 交回宿主归一化（providers/linked.js；
	// 桌面版宿主进程其实也能直连，走页面代取是为了不依赖 webServer 服务、兼容远程/网关部署）。
	// 桥未安装时探测式缺席；无凭据槽、无环境变量。
	// llm 路由 id 为 dsh-connect-doubao-plus（Client ROUTE_PROVIDER_ALIAS 归并到 doubao）。
	"doubao": { label: "豆包", envName: "", kind: "windows", clientFetch: true, linkedKind: "doubao", route: "/plugins/dsh-connect-doubao-plus/quota" },
	// WorkBuddy（桥接联动）：dsh-connect-workbuddy 的 usage 路由（region 缺省 cn），文档含登录态
	// 与选中账号积分；未登录由归一化报 auth（不回落旧数据，掩盖不了「要重新登录」）。
	"workbuddy": { label: "WorkBuddy", envName: "", kind: "windows", clientFetch: true, linkedKind: "workbuddy", route: "/plugins/dsh-connect-workbuddy/usage?region=cn" },
	// Trae 账号池（桥接联动）：dsh-connect-trae-models 的池状态路由（逐账号探测上游，代价高）
	// ——Client 对它限频 5 分钟，轮询间隔内宿主回放缓存；region 缺省 cn。
	"trae": { label: "Trae 账号池", envName: "", kind: "windows", clientFetch: true, linkedKind: "trae", route: "/plugins/dsh-connect-trae-models/status?region=cn" }
};
const IDS = Object.keys(PROVIDERS);
/** 页面代取型 provider：额度在兄弟插件的同源路由上，Client 先 fetch 再随 RPC 交回响应体。 */
const CLIENT_FETCH_IDS = IDS.filter(id => PROVIDERS[id].clientFetch === true);

/**
 * 模型路由 id → 订阅 id（路由 id 与订阅 id 不同名时归并；Client ROUTE_PROVIDER_ALIAS
 * 必须包含同样条目，test-contract 比对）。当前 5 家订阅 id 与本机路由 id 逐字一致，为空。
 */
const ROUTE_ALIASES = {};

const CONFIG_PATH = join(homedir(), ".dsh", "dsh-agents-usage.json");
const MAX_BYTES = 1024 * 1024;
const TTL_MS = 60000;
const TIMEOUT_MS = 10000;

// ── 设置持久化（只存显示开关，无秘密）────────────────────────────────────────

function defaultSettings() {
	return { visibility: { providers: {} } };
}

/** 白名单解析：未知字段丢弃、非本表 id 丢弃、非布尔丢弃。同一函数既校验 wire 补丁也读盘（双 parse 幂等）。 */
function parseSettings(value) {
	if (value === undefined || value === null) return defaultSettings();
	if (typeof value !== "object" || Array.isArray(value)) throw invalid("Invalid dsh-agents-usage settings");
	const s = defaultSettings();
	const providers = value.visibility?.providers;
	if (providers && typeof providers === "object" && !Array.isArray(providers)) {
		for (const id of IDS) if (typeof providers[id] === "boolean") s.visibility.providers[id] = providers[id];
	}
	return s;
}

/** 配置版本令牌：visibility 的稳定哈希；保存对比、多窗口冲突检测用。 */
function settingsRevision(settings) {
	const json = JSON.stringify(settings.visibility ?? {});
	let h = 5381;
	for (let i = 0; i < json.length; i++) h = ((h << 5) + h + json.charCodeAt(i)) | 0;
	return `v1-${(h >>> 0).toString(36)}`;
}

// ── 错误工厂与归一化 API ─────────────────────────────────────────────────────

function invalid(message) { return new TypeError(message); }
function failure(code, message, retryable = false) {
	// retryable 蕴含 retainPrevious：可重试失败时上层用上次成功数据顶上（标 stale）。
	return new RemoteError(code, message, { retryable, retainPrevious: retryable });
}
const windowApi = createWindowApi({ failure });

// ── 取数基础设施 ─────────────────────────────────────────────────────────────

async function fetchJson(fetcher, url, headers) {
	let response;
	try {
		response = await fetcher(url, {
			headers: { accept: "application/json", "user-agent": `dsh-agents-usage/${VERSION}`, ...headers },
			signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual"
		});
	} catch { throw failure("subusage/network", "网络请求失败或超时", true); }
	// 3xx（redirect: "manual" 下的跳转）不是鉴权失败，与 401/403 分开映射，避免误导去重登录。
	if (response.status >= 300 && response.status < 400) throw failure("subusage/response", "服务端返回了意外的重定向响应（HTTP 3xx）");
	if (response.status === 401 || response.status === 403) throw failure("subusage/auth", "API Key 无效或已失效");
	if (!response.ok) {
		const retry = response.status === 408 || response.status === 429 || response.status >= 500;
		throw failure(response.status === 429 ? "subusage/rate-limit" : "subusage/http", `HTTP ${response.status}`, retry);
	}
	let text = "";
	try {
		if (response.body?.getReader) {
			// 流式读取即计量：Content-Length 可谎报，超限立刻取消。
			const reader = response.body.getReader(); const decoder = new TextDecoder(); let size = 0;
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					size += value.byteLength;
					if (size > MAX_BYTES) { await reader.cancel(); throw failure("subusage/response", "响应超过 1MiB"); }
					text += decoder.decode(value, { stream: true });
				}
				text += decoder.decode();
			} finally { reader.releaseLock(); }
		} else {
			text = await response.text();
			if (Buffer.byteLength(text) > MAX_BYTES) throw failure("subusage/response", "响应超过 1MiB");
		}
	} catch (e) { if (e instanceof RemoteError) throw e; throw failure("subusage/network", "读取响应失败", true); }
	let body;
	try { body = JSON.parse(text); } catch { throw failure("subusage/response", "响应不是合法 JSON"); }
	// 业务信封级认证失败（HTTP 200 但 code 401/403）：不少上游把鉴权错误包在 200 里。
	if ([401, 403, "401", "403"].includes(body?.code)) throw failure("subusage/auth", "API Key 无效或已失效");
	return body;
}

/**
 * 凭据解析：**只读环境，两级**——先 DSH 凭据服务（provider 配置保存的 Key 按引用名索引），
 * 再启动环境变量。不提供手动输入、不落盘。名字之间不跨源拼接：主名两边都没有才算未配置。
 */
async function resolveKey(ctx, id) {
	const envName = PROVIDERS[id].envName;
	const credentials = ctx.get?.("credentials");
	const hit = credentials !== undefined ? (await credentials.resolve(credentialRef(envName)))?.value : undefined;
	if (typeof hit === "string" && hit.length > 0) return { key: hit, source: "credentials" };
	const env = launchEnvironmentOf(ctx).get(envName)?.value;
	if (typeof env === "string" && env.length > 0) return { key: env, source: "env" };
	return { key: undefined, source: "none" };
}

// ── 条目构造 ────────────────────────────────────────────────────────────────

function entryOk(id, windows, extras, keySource, nowMs) {
	return {
		providerId: id, label: PROVIDERS[id].label, state: "ok",
		windows, extras: extras ?? [], coverage: "complete", freshness: "fresh",
		keySource, lastSuccessAt: new Date(nowMs).toISOString(), updatedAt: new Date(nowMs).toISOString()
	};
}

/** promise 超时门：race 结束即清 timer，未触发的 setTimeout 不会挂住进程。 */
function withTimeout(promise, ms, makeError) {
	if (!Number.isFinite(ms) || ms <= 0) return promise;
	let timer;
	const work = Promise.resolve(promise);
	work.catch(() => { });
	const gate = new Promise((_, reject) => { timer = setTimeout(() => reject(makeError()), ms); });
	return Promise.race([work, gate]).finally(() => { clearTimeout(timer); });
}

// ── 各 provider 读取（取数 + 归一化）────────────────────────────────────────

async function fetchProvider(ctx, id, { fetcher, now }) {
	const meta = PROVIDERS[id];
	// DeepSeek 双源自动判断：本机账号服务就绪（已登录）→ 账号余额，无需 API Key；
	// 否则继续走下面的 Key 解析（账号未登录也算「未就绪」，不吞掉 Key 路径）。
	if (id === "deepseek") {
		const service = ctx.get?.("deepseekAccount");
		const ready = await (async () => {
			try {
				return typeof service?.getState === "function" && typeof service?.getBalance === "function"
					&& (await service.getState())?.status === "credential-stored";
			} catch { return false; }
		})();
		if (ready) {
			const body = await withTimeout(
				service.getBalance({ version: VERSION, locale: "zh-CN", timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 }),
				TIMEOUT_MS, () => failure("subusage/network", "本机 DeepSeek 账号余额读取超时", true));
			if (body === null) throw failure("subusage/auth", "本机 DeepSeek 账号未登录或登录已失效：请在 DSH 的账号与余额页完成登录，或改用 DEEPSEEK_API_KEY");
			const { windows, extras } = normalizeDeepseekAccountBalance(body, windowApi);
			return entryOk(id, windows, extras, "account-service", now);
		}
	}
	const { key, source } = await resolveKey(ctx, id);
	if (key === undefined) {
		return {
			providerId: id, label: meta.label, state: "no-key",
			errorCode: "subusage/no-key",
			error: meta.noKeyHint ?? `未检测到 API Key：设置环境变量 ${meta.envName}，或在 DSH 对应提供商配置里保存 Key`,
			windows: [], extras: [], coverage: "partial", freshness: "unknown", keySource: "none",
			retryable: false, retainPrevious: false, updatedAt: new Date(now).toISOString()
		};
	}
	const headers = { authorization: `Bearer ${key}` };
	try {
		if (id === "kimi-coding") {
			// /me 的 user_level_name 为套餐档名；缺席不影响窗口。
			const [body, me] = await Promise.all([
				fetchJson(fetcher, meta.usageUrl, headers),
				fetchJson(fetcher, meta.planUrl, headers).catch(() => undefined)
			]);
			const plan = typeof me?.user_level_name === "string" && me.user_level_name ? [{ kind: "plan", value: me.user_level_name }] : [];
			const { windows } = normalizeKimi(body, windowApi);
			return entryOk(id, windows, plan, source, now);
		}
		if (id === "zai-coding-cn") {
			const body = await fetchJson(fetcher, meta.usageUrl, headers);
			const { windows, extras } = normalizeZai(body, windowApi);
			return entryOk(id, windows, extras, source, now);
		}
		if (id === "minimax-cn") {
			const { windows, extras } = normalizeMinimax(await fetchJson(fetcher, meta.usageUrl, headers), windowApi);
			return entryOk(id, windows, extras, source, now);
		}
		if (id === "deepseek") {
			const { windows, extras } = normalizeDeepseekBalance(await fetchJson(fetcher, meta.usageUrl, headers), windowApi);
			return entryOk(id, windows, extras, source, now);
		}
		if (id === "xiaomi-token-plan-cn") {
			// Key 类型决定端点：先试套餐端点（订阅 Key），认证失败回落余额端点（按量 Key）。
			// 非认证类失败（网络/5xx/形状）不回落——那不是「换端点能解决」的问题。
			try {
				const body = await fetchJson(fetcher, meta.usageUrl, headers);
				const { windows, extras } = normalizeMimoTokenPlan(body, windowApi);
				return entryOk(id, windows, extras, source, now);
			} catch (error) {
				if (!(error instanceof RemoteError && error.code === "subusage/auth")) throw error;
				const balBody = await fetchJson(fetcher, meta.fallbackBalanceUrl, headers);
				const { windows, extras } = normalizeMimoBalance(balBody, windowApi);
				return entryOk(id, windows, extras, source, now);
			}
		}
		throw failure("subusage/internal", `未实现的 provider：${id}`);
	} catch (error) {
		if (error instanceof RemoteError) throw error;
		throw failure("subusage/internal", error instanceof Error ? error.message : String(error));
	}
}

// ── Remote 契约 ─────────────────────────────────────────────────────────────

const codec = (type, parse) => ({ mode: "strict", typeSymbol: `dsh-agents-usage#${type}`, schema: { parse }, create: () => ({ parse }) });

function parseQuery(value) {
	// 缺参 = 全量查询（read 描述符声明 acceptsUndefined，兼容无参 read）。
	if (value === undefined || value === null) return { providerIds: [], unknown: [], force: false, sources: [], defaultQuery: true };
	if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray(value.providerIds) || typeof value.force !== "boolean") throw invalid("Invalid refresh request");
	// 未知 id 过滤而不是整体拒绝：Client 新、Host 旧的版本窗口期不该一片空白。
	const requested = [...new Set(value.providerIds)].filter(id => typeof id === "string");
	const known = id => Object.hasOwn(PROVIDERS, id);
	// 页面代取的响应体：只接受页面代取型 provider 的行，body 原样透传（来自 fetch 的 JSON，wire 安全）。
	let sources = [];
	if (value.sources !== undefined) {
		if (!Array.isArray(value.sources) || value.sources.length > 6) throw invalid("Invalid sources");
		sources = value.sources.map(row => {
			if (!row || typeof row !== "object" || !CLIENT_FETCH_IDS.includes(row.providerId) || typeof row.ok !== "boolean" || !Number.isFinite(row.status)) throw invalid("Invalid source row");
			if (row.body !== null && (typeof row.body !== "object" || Array.isArray(row.body))) throw invalid("Invalid source body");
			return { providerId: row.providerId, ok: row.ok, status: row.status, body: row.body ?? null };
		});
	}
	return { providerIds: requested.filter(known), unknown: requested.filter(id => !known(id)), force: value.force, sources, defaultQuery: false };
}

function parseResult(value) {
	if (!value || typeof value !== "object" || !Array.isArray(value.entries) || !value.settings || !value.configured || typeof value.updatedAt !== "string") throw invalid("Invalid result");
	return value;
}

const resultCodec = codec("AgentsUsageResult", parseResult);
const queryCodec = codec("AgentsUsageQuery", parseQuery);
const settingsCodec = codec("AgentsUsageSettings", parseSettings);

export const agentsUsageRemote = {
	package: name,
	descriptors: [
		{ id: `${name}#agentsUsage/read`, service: SERVICE, namespace: SERVICE, method: "read", invocation: { kind: "direct" }, parameters: [{ name: "request", wire: "request", source: "json", acceptsUndefined: true, codec: queryCodec }], result: resultCodec },
		{ id: `${name}#agentsUsage/refresh`, service: SERVICE, namespace: SERVICE, method: "refresh", invocation: { kind: "direct" }, parameters: [{ name: "request", wire: "request", source: "json", codec: queryCodec }], result: resultCodec },
		{ id: `${name}#agentsUsage/save`, service: SERVICE, namespace: SERVICE, method: "save", invocation: { kind: "direct" }, parameters: [{ name: "settings", wire: "settings", source: "json", codec: settingsCodec }], result: resultCodec }
	]
};

// ── Host 服务 ───────────────────────────────────────────────────────────────

class AgentsUsageService extends TypertRemoteService {
	constructor(ctx, options = {}) {
		super(ctx, SERVICE);
		this.ctx = ctx;
		this.io = options.io ?? { mkdirSync, readFileSync, writeFileSync, renameSync };
		this.fetcher = options.fetch ?? ((url, init) => fetch(url, init));
		this.now = options.now ?? (() => Date.now());
		/** 内存缓存：id → { at, entry }。只缓存与回放 ok 条目；失败不落任何盘。 */
		this.cache = new Map();
		this.disposed = false;
		// ctx.effect(fn) 的语义：fn 作为启动效果立即执行，返回值才是卸载回调
		// （与 dsh-subusage 同款双箭头；写成单箭头会在启动瞬间就 dispose）。
		if (typeof ctx.effect === "function") ctx.effect(() => () => this.dispose());
	}

	dispose() { this.disposed = true; this.cache.clear(); }

	/** 读盘：损坏/缺失一律当默认（缓存坏了绝不影响启动）。 */
	load() {
		try {
			const raw = JSON.parse(this.io.readFileSync(CONFIG_PATH, "utf8"));
			const parsed = parseSettings(raw);
			const revision = typeof raw?.revision === "string" && raw.revision ? raw.revision : settingsRevision(parsed);
			return { visibility: parsed.visibility, revision };
		} catch {
			const fallback = defaultSettings();
			return { visibility: fallback.visibility, revision: settingsRevision(fallback) };
		}
	}

	persist(settings) {
		const revision = settingsRevision(settings);
		this.io.mkdirSync(dirname(CONFIG_PATH), { recursive: true });
		const tmp = `${CONFIG_PATH}.tmp`;
		this.io.writeFileSync(tmp, JSON.stringify({ revision, visibility: settings.visibility }, null, 2), "utf8");
		this.io.renameSync(tmp, CONFIG_PATH);
		return { visibility: settings.visibility, revision };
	}

	/** 本机已注册的模型路由（llm.listProviders），经路由别名归并到订阅 id；服务缺席或异常一律 false，不阻塞读取。 */
	detectConfigured() {
		try {
			const routes = new Set(this.ctx.llm.listProviders().map(p => p.id));
			const targets = new Set([...routes]);
			for (const [route, target] of Object.entries(ROUTE_ALIASES)) if (routes.has(route)) targets.add(target);
			return Object.fromEntries(IDS.map(id => [id, targets.has(id)]));
		} catch {
			return Object.fromEntries(IDS.map(id => [id, false]));
		}
	}

	result(settings, entries) {
		return wireJson({
			updatedAt: new Date(this.now()).toISOString(),
			settings: { revision: settings.revision, visibility: settings.visibility },
			configured: this.detectConfigured(),
			entries
		});
	}

	/**
	 * 单家读取：60s TTL 内存缓存；force 穿透；可重试失败且上次成功过 → 旧数据挂回标 stale
	 * （「一失败就什么都看不到」的疫苗）。失败行不写缓存，下一轮轮询自然重试。
	 */
	async provider(id, settings, force = false) {
		const now = this.now();
		const hit = this.cache.get(id);
		if (!force && hit && hit.entry.state === "ok" && now - hit.at < TTL_MS) return hit.entry;
		let entry;
		try {
			entry = await fetchProvider(this.ctx, id, { fetcher: this.fetcher, now });
		} catch (error) {
			const meta = error instanceof RemoteError ? error : null;
			const retryable = meta?.details?.retryable === true;
			if (retryable && hit?.entry?.state === "ok") {
				return { ...hit.entry, freshness: "stale", error: meta.message, errorCode: meta.code, retainPrevious: true, updatedAt: new Date(now).toISOString() };
			}
			entry = {
				providerId: id, label: PROVIDERS[id].label, state: "error",
				errorCode: meta?.code ?? "subusage/internal", error: meta?.message ?? "读取用量失败",
				windows: [], extras: [], coverage: "partial", freshness: "unknown",
				keySource: hit?.entry?.keySource ?? "unknown", retryable, retainPrevious: false,
				updatedAt: new Date(now).toISOString()
			};
		}
		this.cache.set(id, { at: now, entry });
		return entry;
	}

	async refresh(request) {
		if (this.disposed) throw failure("subusage/disposed", "服务已卸载");
		const query = parseQuery(request);
		const settings = this.load();
		// 点名查询（含只查未知 id）不回退全量；只有无参/空参默认查询才拉全部。
		const ids = query.providerIds.length || query.unknown.length ? query.providerIds : [...IDS];
		const results = await Promise.all(ids.map(async id => {
			// 开关关闭 = 静默缺席：全量查询不带条目，Client 合并后自然移除旧额度。
			if (settings.visibility.providers[id] === false) return null;
			if (PROVIDERS[id].clientFetch === true) return this.linkedEntry(id, query, query.providerIds.includes(id));
			return this.provider(id, settings, query.force);
		}));
		// Client 请求了本 Host 不认识的 provider（Client 新、Host 旧的版本窗口期）：
		// 回一条可读原因，否则只会显示成「无数据」，用户无从判断是该重启还是该配凭据。
		const unknownEntries = query.unknown.map(id => ({
			providerId: id, label: id, state: "error", errorCode: "subusage/unknown-provider",
			error: "本机运行的 Host 版本不认识该提供商；重启 DSH 后生效",
			windows: [], extras: [], coverage: "partial", freshness: "unknown", keySource: "none",
			retryable: false, retainPrevious: false
		}));
		return this.result(settings, [...results.filter(Boolean), ...unknownEntries]);
	}

	/**
	 * 页面代取型 provider（豆包桥）：响应体由 Client 随 sources 交回，这里只做归一化与缓存。
	 * 缺席语义对齐联动惯例：桥未装（404）在默认查询里静默缺席，点名时给可安装指引；
	 * 其它失败回放上次成功数据（stale），无旧数据如实报错。
	 */
	linkedEntry(id, query, named) {
		const meta = PROVIDERS[id];
		const now = this.now();
		const hit = this.cache.get(id);
		const stale = extra => ({ ...hit.entry, freshness: "stale", retainPrevious: true, updatedAt: new Date(now).toISOString(), ...(extra ?? {}) });
		const absent = () => ({
			providerId: id, label: meta.label, state: "error", errorCode: "subusage/bridge-missing",
			error: `未检测到桥接插件：安装并启用 ${meta.route.split("/")[2]} 后自动出现`,
			windows: [], extras: [], coverage: "partial", freshness: "unknown", keySource: "bridge", retryable: false, retainPrevious: false
		});
		const source = (query.sources ?? []).find(row => row.providerId === id);
		if (!source) {
			// Client 没带响应体（限频窗口内跳过代取，或旧 Client）：这不是读取失败——原样回放上次的成功读数，
			// 不标 stale（stale 只表示「刷新失败、显示旧数据」），updatedAt 仍是上次成功读取的时间；无缓存按缺席。
			if (hit?.entry?.state === "ok") return hit.entry;
			return named ? absent() : null;
		}
		if (!source.ok) {
			if (source.status === 404) return named ? absent() : null;
			if (hit?.entry?.state === "ok") return stale({ error: `桥接路由 HTTP ${source.status}`, errorCode: "subusage/http" });
			return { providerId: id, label: meta.label, state: "error", errorCode: "subusage/http", error: `桥接路由 HTTP ${source.status}`, windows: [], extras: [], coverage: "partial", freshness: "unknown", keySource: "bridge", retryable: true, retainPrevious: true, updatedAt: new Date(now).toISOString() };
		}
		try {
			const normalize = { doubao: normalizeDoubaoQuota, workbuddy: normalizeWorkBuddyQuota, trae: normalizeTraePoolStatus }[meta.linkedKind];
			const { windows, extras } = normalize(source.body, windowApi);
			const entry = entryOk(id, windows, extras, "bridge", now);
			this.cache.set(id, { at: now, entry });
			return entry;
		} catch (error) {
			const meta2 = error instanceof RemoteError ? error : null;
			if (meta2?.details?.retryable && hit?.entry?.state === "ok") return stale({ error: meta2.message, errorCode: meta2.code });
			return { providerId: id, label: meta.label, state: "error", errorCode: meta2?.code ?? "subusage/internal", error: meta2?.message ?? `${meta.label}额度归一化失败`, windows: [], extras: [], coverage: "partial", freshness: "unknown", keySource: "bridge", retryable: meta2?.details?.retryable === true, retainPrevious: false, updatedAt: new Date(now).toISOString() };
		}
	}

	async read(request) { return this.refresh(request); }

	/**
	 * 保存显示开关补丁：只认 visibility.providers 的布尔值，其余白名单丢弃。
	 * expectedRevision 对不上报 config-changed，防多窗口互相覆盖；保存即失效全部缓存。
	 */
	async save(patch) {
		if (this.disposed) throw failure("subusage/disposed", "服务已卸载");
		const current = this.load();
		const patchSettings = parseSettings(patch);
		if (patch?.expectedRevision !== undefined && patch.expectedRevision !== current.revision) {
			throw failure("subusage/config-changed", "设置已在其他窗口修改：请刷新后重试");
		}
		const merged = defaultSettings();
		merged.visibility.providers = { ...current.visibility.providers, ...patchSettings.visibility.providers };
		this.persist(merged);
		this.cache.clear();
		return this.refresh({ providerIds: [], force: false });
	}
}

// ── 装配 ────────────────────────────────────────────────────────────────────

function registerRemotes(ctx) {
	ctx.inject(["typert"], scope => {
		scope.effect(() => scope.typert.register({
			package: name, face: "host", schemas: [], model: { services: [], events: [], objects: [] },
			invocations: agentsUsageRemote.descriptors
		}));
	});
}

function apply(ctx) {
	registerRemotes(ctx);
	ctx.plugin(AgentsUsageService, {});
	ctx.logger?.info?.(`dsh-agents-usage: providers ${IDS.join(" / ")} usage service ready`);
}

// 导出面：apply/inject/name 是 cordis 插件契约；agentsUsageRemote 已在上面 export const；
// 其余供测试与只读复用（不暴露实例内部状态）。
export { apply, inject, name, PROVIDERS, IDS, ROUTE_ALIASES, CLIENT_FETCH_IDS, wireJson, parseSettings, settingsRevision, AgentsUsageService, CONFIG_PATH };
export default { name, inject, apply };
