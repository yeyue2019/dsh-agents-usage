// providers/doubao/connector.js —— 豆包连接器对外门面（单账号国内版）。
//
// 上游（dsh-connect-doubao-plus 1.3.2，MIT）就是实现层：凭据密封（DPAPI）、浏览器扫码登录、
// 配额、签到（领取走无头浏览器）、模型发现都在 upstream/ 里，这里只做三件事：
// 把单账号登录态接上去、把配额/目录归一成订阅用量与展示行、把动作接成 connect RPC。
// 多账号池、轮换、生图、统计、中继都不进入调用面（文件保留以便上游 diff 同步）。
//
// 与 Trae 连接器同款缓存口径：login 60s TTL + 动作强制重读；用量条目由 service 的
// 60s TTL 与 retainPrevious 负责；签到状态随 connectState 现读。
// 对话路由（chat.js）接管后由 service 注入 chatBridge：测试按钮、勾选实时生效都经它。

import {
	loadDoubaoCredentials,
	invalidateCredentialCache,
	setActiveCredentialProvider,
} from "./upstream/doubao-auth.js";
import { browserLogin } from "./upstream/doubao-auth-browser.js";
import { fetchQuota } from "./upstream/doubao-quota.js";
import { readDoubaoCheckin, claimDoubaoCheckin, invalidateCheckinCache } from "./upstream/doubao-checkin.js";
import { refreshDiscovery, discoverModels } from "./upstream/doubao-discovery.js";
import { doubaoCatalogEntries, supportsImageInput, DOUBAO_CONTEXT_WINDOW, DEFAULT_REASONING_LEVEL_ID } from "./upstream/doubao-catalog.js";
import { probeDoubaoModels } from "./probe.js";
import { loadSettings, persistSettings } from "../../usage/settings.js";
import { windowApi } from "../../usage/normalize/api.js";
import { failure } from "../../kernel/failure.js";

const { windowRow } = windowApi;
const LOGIN_TTL_MS = 60000;

export function createDoubaoConnector(options = {}) {
	const io = options.io;
	const now = options.now ?? (() => Date.now());
	const signal = options.signal;
	let login = null, loginAt = 0, loginPromise = null;
	/** 对话桥（chat.js 的返回值；路由接管后由 service 注入）。未接管时 undefined。 */
	let chatBridge = undefined;

	/** 登录态（密封凭据文件；ok 且有 cookie 对才算已登录）。 */
	async function ensureLogin(force = false) {
		const at = now();
		if (!force && login !== null && at - loginAt < LOGIN_TTL_MS) return login;
		if (!force && loginPromise !== null) return loginPromise;
		loginPromise = (async () => {
			const credentials = loadDoubaoCredentials({ force: force === true });
			return credentials.ok === true && credentials.pairs instanceof Map && credentials.pairs.size > 0
				? { state: "signed-in", credentials }
				: { state: "signed-out", reason: credentials.ok === false ? credentials.reason : undefined };
		})();
		login = await loginPromise;
		loginAt = at;
		return login;
	}

	/** 订阅用量条目（配额 → 窗口行）。无可读额度即失败，不画 OK。 */
	async function usageEntry() {
		const state = await ensureLogin();
		if (state.state !== "signed-in") throw failure("subusage/no-key", "豆包未登录：在「服务商」里点扫码登录");
		let quota;
		try {
			quota = await fetchQuota({ force: true, credentials: state.credentials, ...(signal === undefined ? {} : { signal }) });
		} catch (error) {
			throw failure("subusage/network", error instanceof Error ? `豆包配额读取失败：${error.message.slice(0, 160)}` : "豆包配额读取失败", true);
		}
		if (quota.error !== undefined && !(Array.isArray(quota.windows) && quota.windows.length)) {
			throw failure("subusage/http", `豆包配额读取失败：${String(quota.error).slice(0, 200)}`, true);
		}
		const windows = [];
		for (const window of Array.isArray(quota.windows) ? quota.windows : []) {
			const isMonthly = window.type === "monthly" || (typeof window.label === "string" && window.label.includes("月"));
			const label = typeof window.label === "string" && window.label ? window.label : isMonthly ? "月度额度" : "激励额度";
			windows.push(windowRow(isMonthly ? "month" : "period", window.usedPercent ?? 0,
				window.resetsAt > 0 ? new Date(window.resetsAt).toISOString() : undefined, undefined,
				{ used: window.usedAmount ?? 0, limit: window.totalAmount ?? 0, unit: "credits" }, label));
		}
		if (!windows.length) throw failure("subusage/response", "豆包账号没有可读额度");
		const at = now();
		return {
			providerId: "doubao", label: "豆包", state: "ok",
			windows, extras: [], coverage: "complete", freshness: "fresh",
			keySource: "connector", lastSuccessAt: new Date(at).toISOString(), updatedAt: new Date(at).toISOString()
		};
	}

	/** 签到状态（面板 HTTP 读取）；读不到按「未知」处理，不阻塞积分块。 */
	async function checkinState() {
		const state = await ensureLogin();
		if (state.state !== "signed-in") return null;
		try {
			const result = await readDoubaoCheckin({ credentials: state.credentials, ...(signal === undefined ? {} : { signal }) });
			const outcome = result?.outcome;
			return {
				checkedIn: outcome === "already" || outcome === "claimed" || result?.checked_in === true || result?.checkedInToday === true,
				credits: typeof result?.reward_amount === "number" ? result.reward_amount : null,
				...(typeof result?.continuous_days === "number" ? { continuousDays: result.continuous_days } : {})
			};
		} catch {
			return null;
		}
	}

	function readConnectSettings() {
		const settings = loadSettings(io);
		const doubao = settings.connect?.doubao ?? {};
		return { catalog: doubao.catalog ?? null, enabledModelIds: doubao.enabledModelIds ?? [], syncedAt: doubao.syncedAt };
	}

	function persistConnectSettings(doubao) {
		const settings = loadSettings(io);
		persistSettings({ ...settings, connect: { ...settings.connect, doubao } }, io);
	}

	/** 目录同步：远端发现（brief_list）→ 目录条目投影。 */
	async function syncCatalog(state) {
		try {
			await refreshDiscovery({ credentials: state.credentials, ...(signal === undefined ? {} : { signal }) });
		} catch (error) {
			// 发现失败不阻塞：静态目录兜底（上游语义），但如实在日志里标注。
			console.error("[dsh-agents-usage] doubao 远端模型发现失败（退回静态目录）:", error);
		}
		const models = discoverModels(now());
		const entries = doubaoCatalogEntries(models);
		const rows = [];
		for (const entry of entries) {
			if (typeof entry?.id !== "string" || entry.id === "") continue;
			const efforts = Array.isArray(entry.reasoningLevels) ? entry.reasoningLevels.map(level => level.id).filter(id => typeof id === "string" && id) : [];
			const rate = typeof entry.rate === "string" && entry.rate ? entry.rate
				: entry.rate && typeof entry.rate === "object" && typeof entry.rate.text === "string" ? entry.rate.text : undefined;
			rows.push({
				id: entry.id,
				name: typeof entry.name === "string" && entry.name ? entry.name : entry.id,
				...(rate === undefined ? {} : { rate }),
				contextWindow: typeof entry.contextWindow === "number" && entry.contextWindow > 0 ? entry.contextWindow : DOUBAO_CONTEXT_WINDOW,
				...(efforts.length ? { efforts, reasoningSupported: true } : {}),
				...(efforts.includes(DEFAULT_REASONING_LEVEL_ID) ? { defaultEffort: DEFAULT_REASONING_LEVEL_ID } : {}),
				...(supportsImageInput(entry.id) === true ? { multimodal: true } : {})
			});
		}
		if (!rows.length) throw failure("subusage/response", "豆包目录同步成功但没有可展示的模型");
		return rows;
	}

	/** RPC connectRead 聚合状态（wire 安全）。 */
	async function connectState(provider) {
		const state = await ensureLogin();
		const saved = readConnectSettings();
		return {
			provider,
			login: state.state === "signed-in" ? { state: "signed-in" } : { state: "signed-out", ...(state.reason ? { reason: state.reason } : {}) },
			checkin: state.state === "signed-in" ? await checkinState() : null,
			...(saved.catalog === null ? {} : { catalog: saved.catalog }),
			...(saved.syncedAt === undefined ? {} : { syncedAt: saved.syncedAt }),
			enabledModelIds: saved.enabledModelIds,
			chatReady: chatBridge !== undefined,
			updatedAt: new Date(now()).toISOString()
		};
	}

	/** 对话路由接管后由 service 注入（chat.js 的返回值）；未接管时保持 undefined。 */
	function setChatBridge(bridge) { chatBridge = bridge; }

	/** RPC connectAction：login / rescan / checkin / sync-models / save-models / test-models。 */
	async function connectAction(provider, action, payload = {}) {
		if (action === "login") {
			// 拉起浏览器扫码（最长约 5 分钟）；成功后密封落盘并失效缓存。
			const result = await browserLogin({ ...(signal === undefined ? {} : { signal }) }).catch(error => ({ ok: false, reason: error instanceof Error ? error.message.slice(0, 200) : String(error) }));
			invalidateCredentialCache();
			await ensureLogin(true);
			if (result?.ok !== true) throw failure("subusage/auth", `豆包登录未完成：${result?.reason ?? "等待扫码超时"}`);
			return { provider, action, ok: true };
		}
		if (action === "rescan") {
			invalidateCredentialCache();
			await ensureLogin(true);
			return { provider, action, ok: true };
		}
		if (action === "checkin") {
			const state = await ensureLogin();
			if (state.state !== "signed-in") throw failure("subusage/auth", "豆包未登录，无法签到");
			let result;
			try {
				result = await claimDoubaoCheckin();
			} catch (error) {
				throw failure("subusage/network", error instanceof Error ? `豆包签到失败：${error.message.slice(0, 160)}` : "豆包签到失败", true);
			}
			invalidateCheckinCache();
			if (result?.ok !== true && result?.outcome !== "already") {
				throw failure("subusage/response", `豆包签到未成功：${String(result?.message ?? result?.outcome ?? "未知原因").slice(0, 200)}`);
			}
			return { provider, action, ok: result?.ok === true, ...(result?.ok === true ? {} : { already: true, message: result?.message }) };
		}
		if (action === "sync-models") {
			const state = await ensureLogin();
			if (state.state !== "signed-in") throw failure("subusage/auth", "豆包未登录，无法同步模型目录");
			const rows = await syncCatalog(state);
			const syncedAt = new Date(now()).toISOString();
			const saved = readConnectSettings();
			persistConnectSettings({ catalog: rows, ...(saved.enabledModelIds.length ? { enabledModelIds: saved.enabledModelIds } : {}), syncedAt });
			try { options.onModelsSynced?.(); } catch (error) { console.error("[dsh-agents-usage] doubao 目录灌入对话适配器失败:", error); }
			return { provider, action, ok: true, catalog: rows, syncedAt };
		}
		if (action === "save-models") {
			const ids = Array.isArray(payload?.enabledModelIds) ? [...new Set(payload.enabledModelIds.filter(id => typeof id === "string" && id))] : [];
			const saved = readConnectSettings();
			persistConnectSettings({
				...(saved.catalog === null ? {} : { catalog: saved.catalog }),
				...(ids.length ? { enabledModelIds: ids } : {}),
				...(saved.syncedAt === undefined ? {} : { syncedAt: saved.syncedAt })
			});
			// 勾选即时作用到对话适配器（空集合 = 从未配置 → 服务全部，与上游语义一致）。
			try { options.onSelectionChanged?.(ids.length ? ids : undefined); } catch (error) { console.error("[dsh-agents-usage] doubao 勾选同步到对话适配器失败:", error); }
			return { provider, action, ok: true, enabledModelIds: ids };
		}
		if (action === "test-models") {
			if (chatBridge === undefined) throw failure("subusage/unknown-provider", "豆包对话路由尚未接管：卸载豆包桥并重启后才能测试模型");
			const saved = readConnectSettings();
			if (saved.catalog === null) throw failure("subusage/response", "请先同步模型再测试");
			// payload.ids = 行内单测；缺省 = 测试已勾选（无保存值 → 全部，与启用语义一致）。
			const requested = Array.isArray(payload?.ids) && payload.ids.length ? payload.ids.filter(id => typeof id === "string" && id) : undefined;
			const enabled = saved.enabledModelIds ?? [];
			const ids = requested ?? (enabled.length ? enabled : saved.catalog.map(row => row.id)).filter(id => typeof id === "string");
			if (!ids.length) throw failure("subusage/response", "没有可测试的模型：请先同步并勾选模型");
			const rowOf = new Map(saved.catalog.map(row => [row.id, row]));
			const results = await probeDoubaoModels(chatBridge, ids, { effortOf: id => rowOf.get(id)?.defaultEffort });
			return { provider, action, ok: true, results };
		}
		throw failure("subusage/internal", `未知的接入动作：${action}`);
	}

	return { usageEntry, connectState, connectAction, ensureLogin, setChatBridge };
}

/** 测试接缝：替换凭据读取（避免测试触碰真实 DPAPI 文件）。生产不要调用。 */
export function __setDoubaoCredentialProviderForTests(provider) {
	setActiveCredentialProvider(provider);
}
