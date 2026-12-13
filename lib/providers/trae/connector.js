// providers/trae/connector.js —— Trae 连接器对外门面：登录态缓存、用量条目、签到、目录、设置。
//
// 上层（usage/service.js 与 connect RPC）只看这里。三个缓存各有各的失效方式：
//   login    60s TTL + 动作强制重读（登录态来自磁盘文件，读一次足够）
//   usage    由 service 的 60s TTL 缓存与 retainPrevious 负责，这里不另设缓存
//   checkin  随 connectState 每次现读（一次只读接口，代价低），动作后强制重读
// 设置（目录快照 / 启用模型）持久化在插件配置文件的 connect.trae 段，白名单解析见 usage/settings.js。

import { readTraeCnLogin, loginSummary } from "./credential.js";
import { normalizeTraeUsageSnapshot, traeFailure, traeUsageClient } from "./usage.js";
import { syncTraeCatalog } from "./catalog.js";
import { refreshTraeCredential } from "./upstream/refresh.js";
import { probeTraeModels, PROBE_PADDED_TOKENS } from "./probe.js";
import { loadSettings, persistSettings } from "../../usage/settings.js";
import { failure } from "../../kernel/failure.js";

const LOGIN_TTL_MS = 60000;
/** 距过期不足 10 分钟就先续期（续期结果只放内存，见 credential.js 的取舍）。 */
const REFRESH_MARGIN_MS = 10 * 60000;

export function createTraeConnector(options = {}) {
	const io = options.io;
	const fetchImpl = options.fetch;
	const now = options.now ?? (() => Date.now());
	const signal = options.signal;
	let login = null, loginAt = 0, loginPromise = null;
	/** 最近一次同步的完整模型行（带 reasoning/wireFunction），供 save-models 改上下文后重灌适配器。 */
	let lastSyncedModels = undefined;
	/** 对话桥的 chatStream（路由接管后由 service 注入）；模型测试走它发真实最小请求。 */
	let chatStream = undefined;
	/** 刷新后的当前凭据（内存）；未刷新时等于登录态读到的原始凭据。 */
	let currentCredential = null;

	async function ensureLogin(force = false) {
		const at = now();
		if (!force && login !== null && at - loginAt < LOGIN_TTL_MS) return login;
		if (!force && loginPromise !== null) return loginPromise;
		// 读登录态的文件访问走 io（服务的可注入 fs）：测试内存盘、真机真实 fs。键名映射在这里，
		// 漏了就会回落到真实文件系统——测试会把用户真实的 Trae 登录读进来。
		const readFileImpl = options.readFile ?? (io === undefined ? undefined : (path, encoding) => io.readFileSync(path, encoding ?? "utf8"));
		loginPromise = readTraeCnLogin({ ...options, ...(readFileImpl === undefined ? {} : { readFile: readFileImpl }) }).finally(() => { loginPromise = null; });
		login = await loginPromise;
		loginAt = at;
		if (login.state !== "signed-in") currentCredential = null;
		return login;
	}

	async function credential() {
		const state = await ensureLogin();
		if (state.state !== "signed-in") throw failure("subusage/auth", "Trae 未登录：登录 Trae CN 桌面端后，在「服务商接入」里点重新检测");
		if (currentCredential !== null) return currentCredential;
		// 临期先续期：新契约要设备密钥对签名（identity.deviceKeyPair），失败退旧契约；
		// 旧令牌还没过期时续期失败不报错，继续用旧令牌。
		if (state.credential.expiresAtMs - now() < REFRESH_MARGIN_MS && state.credential.refreshToken !== undefined) {
			try {
				currentCredential = await refreshTraeCredential(state.credential, signal, state.identity);
				return currentCredential;
			} catch (error) {
				if (!(state.credential.expiresAtMs > now())) {
					throw failure("subusage/auth", `Trae 登录已过期且续期失败：${error instanceof Error ? error.message.slice(0, 160) : "续期异常"}`);
				}
			}
		}
		return state.credential;
	}

	/** 订阅用量条目（service 的缓存与 retainPrevious 在外层，这里每次现读）。 */
	async function usageEntry() {
		const state = await ensureLogin();
		if (state.state === "signed-out") throw failure("subusage/no-key", "Trae 未登录：登录 Trae CN 桌面端后，在「服务商接入」里点重新检测");
		if (state.state === "error") throw failure("subusage/auth", state.reason);
		try {
			const client = traeUsageClient(state, { fetchImpl, credentialOf: credential });
			const snapshot = await client.snapshot(signal);
			const { windows, extras } = normalizeTraeUsageSnapshot(snapshot);
			const at = now();
			return {
				providerId: "trae", label: "TRAE CN", state: "ok",
				windows, extras, coverage: "complete", freshness: "fresh",
				keySource: "connector", lastSuccessAt: new Date(at).toISOString(), updatedAt: new Date(at).toISOString()
			};
		} catch (error) {
			throw traeFailure(error, "Trae 积分读取失败");
		}
	}

	async function checkinState() {
		const state = await ensureLogin();
		if (state.state !== "signed-in") return null;
		try {
			const client = traeUsageClient(state, { fetchImpl, credentialOf: credential });
			return await client.checkinStatus(signal);
		} catch {
			return null; // 签到状态读不到就按「未知」处理，不阻塞积分块
		}
	}

	function readConnectSettings() {
		const settings = loadSettings(io);
		const trae = settings.connect?.trae ?? {};
		return { catalog: trae.catalog ?? null, enabledModelIds: trae.enabledModelIds ?? [], contextMaxIds: trae.contextMaxIds ?? [], syncedAt: trae.syncedAt };
	}

	/** 把（按启用集合过滤 + 「更大上下文」映射过服务窗口的）完整行灌回对话适配器；未接管路由时是空操作。
	 *  启用集合为空 = 从未配置过 → 服务全部（上游同款语义）；一旦保存过就严格跟随。 */
	function emitChatModels() {
		if (lastSyncedModels === undefined || options.onModelsSynced === undefined) return;
		const saved = readConnectSettings();
		const enabled = saved.enabledModelIds ?? [];
		const visible = enabled.length ? lastSyncedModels.filter(model => enabled.includes(model.id)) : lastSyncedModels;
		const ctxIds = saved.contextMaxIds ?? [];
		const mapped = visible.map(model => ctxIds.includes(model.id) && typeof model.maxContextWindow === "number"
			? { ...model, contextWindow: model.maxContextWindow }
			: model);
		try { options.onModelsSynced?.(mapped); } catch (error) { console.error("[dsh-agents-usage] trae 目录灌入对话适配器失败:", error); }
	}

	function persistConnectSettings(trae) {
		const settings = loadSettings(io);
		persistSettings({ ...settings, connect: { ...settings.connect, trae } }, io);
	}

	/** RPC connectRead 的聚合状态（wire 安全）。 */
	async function connectState(provider) {
		if (provider !== "trae") throw failure("subusage/unknown-provider", `提供商 ${provider} 尚未直接接入`);
		const state = await ensureLogin();
		const saved = readConnectSettings();
		return {
			provider,
			login: loginSummary(state, now()),
			checkin: await checkinState(),
			...(saved.catalog === null ? {} : { catalog: saved.catalog }),
			...(saved.syncedAt === undefined ? {} : { syncedAt: saved.syncedAt }),
			enabledModelIds: saved.enabledModelIds,
			contextMaxIds: saved.contextMaxIds ?? [],
			chatReady: chatStream !== undefined,
			updatedAt: new Date(now()).toISOString()
		};
	}

	/** 对话桥接好之后由 service 调用；未接管路由时保持 undefined，test-models 如实拒绝。 */
	function setChatStream(stream) { chatStream = stream; }

	/** RPC connectAction：rescan / checkin / sync-models / save-models / test-models。 */
	async function connectAction(provider, action, payload = {}) {
		if (provider !== "trae") throw failure("subusage/unknown-provider", `提供商 ${provider} 尚未直接接入`);
		if (action === "rescan") {
			await ensureLogin(true);
			return { provider, action, ok: true };
		}
		if (action === "checkin") {
			const state = await ensureLogin();
			if (state.state !== "signed-in") throw failure("subusage/auth", "Trae 未登录，无法签到");
			const client = traeUsageClient(state, { fetchImpl, credentialOf: credential });
			let claim;
			try {
				claim = await client.claimCheckin(signal);
			} catch (error) {
				throw traeFailure(error, "Trae 签到请求失败");
			}
			if (!claim.claimed && claim.code !== 9095) throw failure("subusage/response", `Trae 签到未成功：${claim.message || `code ${claim.code}`}`);
			return { provider, action, ok: claim.claimed, ...(claim.claimed ? {} : { already: true, message: claim.message }) };
		}
		if (action === "sync-models") {
			const state = await ensureLogin();
			if (state.state === "error") throw failure("subusage/auth", state.reason);
			if (state.state === "signed-out") throw failure("subusage/auth", "Trae 未登录，无法同步模型目录");
			const { rows, models } = await syncTraeCatalog(state, { fetchImpl, credentialOf: credential, signal }).catch(error => { throw traeFailure(error, "Trae 模型目录同步失败"); });
			const syncedAt = new Date(now()).toISOString();
			const saved = readConnectSettings();
			// 目录快照始终写本次同步的行；启用集合沿用已保存的（sync 不动用户的选择）。
			persistConnectSettings({ catalog: rows, ...(saved.enabledModelIds.length ? { enabledModelIds: saved.enabledModelIds } : {}), syncedAt });
			// 完整行交给对话适配器（若已接管路由）：换目录 + wire 表重建 + profiles 失效；
			// 先按已保存的「更大上下文」映射服务窗口。
			lastSyncedModels = models;
			emitChatModels();
			return { provider, action, ok: true, catalog: rows, syncedAt, ...(readConnectSettings().contextMaxIds === undefined ? {} : { contextMaxIds: readConnectSettings().contextMaxIds }) };
		}
		if (action === "test-models") {
			if (chatStream === undefined) throw failure("subusage/unknown-provider", "对话路由尚未接管：卸载 Trae 桥并重启后才能测试模型");
			const saved = readConnectSettings();
			if (saved.catalog === null) throw failure("subusage/response", "请先同步模型再测试");
			// payload.ids = 行内单测；缺省 = 测试已勾选（无保存值 → 全部，与启用语义一致）。
			const requested = Array.isArray(payload?.ids) && payload.ids.length ? payload.ids.filter(id => typeof id === "string" && id) : undefined;
			const enabled = saved.enabledModelIds ?? [];
			const ids = requested ?? (enabled.length ? enabled : saved.catalog.map(row => row.id)).filter(id => typeof id === "string");
			if (!ids.length) throw failure("subusage/response", "没有可测试的模型：请先同步并勾选模型");
			// 逐个串行（Trae 限突发）：真实最小对话请求，凭据被拒即停。
			// 按当前配置发：思考强度 = 该模型目录行的默认档；开了「更大上下文」的模型附带 1 万 token 输入。
			const rowOf = new Map(saved.catalog.map(row => [row.id, row]));
			const ctxMax = saved.contextMaxIds ?? [];
			const results = await probeTraeModels((body, signal) => chatStream(body, signal), ids, {
				effortOf: id => rowOf.get(id)?.defaultEffort,
				inputTokensOf: id => ctxMax.includes(id) ? PROBE_PADDED_TOKENS : 0,
				...(signal === undefined ? {} : { signal })
			});
			return { provider, action, ok: true, results };
		}
		if (action === "save-models") {
			const ids = Array.isArray(payload?.enabledModelIds) ? [...new Set(payload.enabledModelIds.filter(id => typeof id === "string" && id))] : [];
			const ctxIds = Array.isArray(payload?.contextMaxIds) ? [...new Set(payload.contextMaxIds.filter(id => typeof id === "string" && id))] : undefined;
			const saved = readConnectSettings();
			persistConnectSettings({
				...(saved.catalog === null ? {} : { catalog: saved.catalog }),
				...(ids.length ? { enabledModelIds: ids } : {}),
				...(ctxIds === undefined ? {} : (ctxIds.length ? { contextMaxIds: ctxIds } : {})),
				...(saved.syncedAt === undefined ? {} : { syncedAt: saved.syncedAt })
			});
			emitChatModels(); // 勾选与上下文选择都即时作用到对话适配器（并经 models-updated 事件刷新选择器）
			return { provider, action, ok: true, enabledModelIds: ids, ...(ctxIds === undefined ? {} : { contextMaxIds: ctxIds }) };
		}
		throw failure("subusage/internal", `未知的接入动作：${action}`);
	}

	return {
		usageEntry, connectState, connectAction, ensureLogin, setChatStream,
		/** 对话适配器用：当前凭据（临期自动续期，结果只在内存）与设备身份。未登录时抛 auth。 */
		credential,
		identity: async () => {
			const state = await ensureLogin();
			if (state.state !== "signed-in") throw failure("subusage/auth", "Trae 未登录");
			return state.identity;
		}
	};
}
