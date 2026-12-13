// usage/service.js —— 订阅用量服务（Typert Remote：read / refresh / save）。
//
// 缓存策略：60s TTL 内存缓存，只缓存与回放 ok 条目，失败行不落缓存（下一轮轮询自然重试）。
// retainPrevious：可重试失败且上次成功过时回放旧数据并标 freshness:"stale"；认证失败不回落。

import { TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { SERVICE } from "../identity.js";
import { PROVIDERS, IDS, ROUTE_ALIASES } from "./registry.js";
import { loadSettings, persistSettings, defaultSettings, parseSettings } from "./settings.js";
import { fetchProvider } from "./fetch.js";
import { readLinkedProvider } from "./linked-entry.js";
import { parseQuery, parseConnectQuery, parseConnectAction } from "./codec.js";
import { createTraeConnector } from "../providers/trae/connector.js";
import { createTraeChat, registerTraeRoute, TRAE_CHAT_ROUTE } from "../providers/trae/chat.js";
import { createDoubaoConnector } from "../providers/doubao/connector.js";
import { createDoubaoChat, registerDoubaoRoute, DOUBAO_CHAT_ROUTE } from "../providers/doubao/chat.js";
import { createWorkBuddyConnector } from "../providers/workbuddy/connector.js";
import { createWorkBuddyChat, registerWorkBuddyRoute, WORKBUDDY_CHAT_ROUTE } from "../providers/workbuddy/chat.js";
// failure 统一从 kernel 取。RemoteError 不在这里 import：typert 桩（真机为 typert 包本体）
// 已在本文件作用域声明它，且 kernel 重导的是同一个类——import 会与其撞名。
import { failure } from "../kernel/failure.js";
import { wireJson } from "../wire-json.js";

export const TTL_MS = 60000;

export class AgentsUsageService extends TypertRemoteService {
	constructor(ctx, options = {}) {
		super(ctx, SERVICE);
		this.ctx = ctx;
		this.io = options.io;
		this.fetcher = options.fetch ?? ((url, init) => fetch(url, init));
		this.now = options.now ?? (() => Date.now());
		/** 内存缓存：id → { at, entry }。只缓存与回放 ok 条目；失败不落任何盘。 */
		this.cache = new Map();
		this.disposed = false;
		// ctx.effect(fn) 的语义：fn 作为启动效果立即执行，返回值才是卸载回调
		// （与 dsh-subusage 同款双箭头；写成单箭头会在启动瞬间就 dispose）。
		if (typeof ctx.effect === "function") ctx.effect(() => () => this.dispose());
		this._registerChat(ctx);
	}

	/**
	 * 对话路由接管（路由空闲时注册；现役桥在场就让位——卸桥重启后自动接管）。
	 * 失败绝不影响用量服务：各家各自 catch，chat 关闭。
	 */
	_registerChat(ctx) {
		try {
			if (typeof ctx.inject !== "function") return; // 宿主一定提供 inject；测试桩缺席就跳过
			ctx.inject(["llm"], scope => {
				if (typeof scope.llm?.registerAdapter !== "function") return;
				this._registerTraeChat(scope);
				this._registerDoubaoChat(scope);
				this._registerWorkBuddyChat(scope);
			});
		} catch (error) {
			console.error("[dsh-agents-usage] 对话路由注册失败（用量服务不受影响）:", error);
		}
	}

	/** 目录/勾选变了就广播：会话模型选择器据此重读（实时生效）。 */
	_announceModels(route) {
		try { this.ctx.emit?.("llm/models-updated", route); } catch { /* 宿主事件面缺席时静默 */ }
	}

	_registerTraeChat(scope) {
		const connector = this.traeConnector();
		// createTraeChat 异步（等 shim 监听）；注册在就绪后完成，失败只关 chat、不影响用量服务。
		void createTraeChat({
			displayName: "Trae",
			credential: () => connector.credential(),
			identity: () => connector.identity(),
			log: (message, detail) => scope.logger?.warn?.(message, detail)
		}).then(chat => {
			const taken = registerTraeRoute(scope, TRAE_CHAT_ROUTE, () => ({ adapter: chat.adapter, dispose: () => chat.close() }));
			if (!taken) {
				// 现役桥还占着路由：让位（这是「逐家替换」的让位半步）。桥卸载重启后这里自动接管。
				void chat.close();
				scope.logger?.info?.("dsh-agents-usage: connect-trae-models 路由被现役桥占用，本次让位（卸载桥并重启后自动接管）");
				return;
			}
			this._traeChat = chat;
			connector.setChatStream((body, signal) => chat.chatStream(body, signal));
			scope.logger?.info?.("dsh-agents-usage: connect-trae-models 路由已接管（loopback shim 就绪）");
			// 注册后立刻后台同步一次目录，把静态兜底换成真实名册（失败不打扰，下次同步照常）。
			connector.connectAction("trae", "sync-models").catch(() => { });
		}).catch(error => {
			console.error("[dsh-agents-usage] trae 对话路由装配失败（用量服务不受影响）:", error);
		});
	}

	_registerWorkBuddyChat(scope) {
		const connector = this.workbuddyConnector();
		const saved = this.load().connect?.workbuddy;
		void createWorkBuddyChat({
			store: connector.credentialStore(),
			// undefined = 从未配置（服务全部）；数组 = 用户勾选。
			enabledModelIds: Array.isArray(saved?.enabledModelIds) ? saved.enabledModelIds : undefined,
			// 图片输入需要宿主的附件服务（没有就如实不支持图片）。
			resolveAttachments: () => this.ctx.get?.("attachments"),
			log: (message, detail) => scope.logger?.warn?.(message, detail),
			onCatalogChanged: () => this._announceModels(WORKBUDDY_CHAT_ROUTE)
		}).then(chat => {
			const taken = registerWorkBuddyRoute(scope, WORKBUDDY_CHAT_ROUTE, () => ({ adapter: chat.adapter, dispose: () => chat.close() }));
			if (!taken) {
				void chat.close();
				scope.logger?.info?.("dsh-agents-usage: workbuddy 路由被现役桥占用，本次让位（卸载 WorkBuddy 桥并重启后自动接管）");
				return;
			}
			this._workbuddyChat = chat;
			connector.setChatBridge(chat);
			scope.logger?.info?.("dsh-agents-usage: workbuddy 路由已接管（loopback shim 就绪）");
			connector.connectAction("workbuddy", "sync-models").catch(() => { });
		}).catch(error => {
			console.error("[dsh-agents-usage] workbuddy 对话路由装配失败（用量服务不受影响）:", error);
		});
	}

	_registerDoubaoChat(scope) {
		const connector = this.doubaoConnector();
		const saved = this.load().connect?.doubao;
		void createDoubaoChat({
			// undefined = 从未配置（服务全部）；数组 = 用户勾选。
			enabledModelIds: Array.isArray(saved?.enabledModelIds) ? saved.enabledModelIds : undefined,
			onCatalogChanged: () => this._announceModels(DOUBAO_CHAT_ROUTE)
		}).then(chat => {
			const taken = registerDoubaoRoute(scope, DOUBAO_CHAT_ROUTE, () => ({ adapter: chat.adapter, dispose: () => chat.close() }));
			if (!taken) {
				void chat.close();
				scope.logger?.info?.("dsh-agents-usage: doubao 路由被现役桥占用，本次让位（卸载豆包桥并重启后自动接管）");
				return;
			}
			this._doubaoChat = chat;
			connector.setChatBridge(chat);
			scope.logger?.info?.("dsh-agents-usage: doubao 路由已接管（loopback shim 就绪）");
			connector.connectAction("doubao", "sync-models").catch(() => { });
		}).catch(error => {
			console.error("[dsh-agents-usage] doubao 对话路由装配失败（用量服务不受影响）:", error);
		});
	}

	dispose() { this.disposed = true; this.cache.clear(); }

	/** 连接器（懒创建：只在第一次用到对应条目 / connect RPC 时读磁盘）。 */
	doubaoConnector() {
		if (this._doubao === undefined) this._doubao = createDoubaoConnector({
			io: this.io, now: this.now,
			// 目录同步后 / 勾选变更后作用到对话适配器（路由已接管时；未接管是空操作）。
			onModelsSynced: () => this._doubaoChat?.invalidate(),
			onSelectionChanged: ids => this._doubaoChat?.setEnabledModelIds(ids)
		});
		return this._doubao;
	}

	workbuddyConnector() {
		if (this._workbuddy === undefined) this._workbuddy = createWorkBuddyConnector({
			io: this.io, now: this.now,
			// 目录同步后 / 勾选变更后作用到对话适配器（路由接管后；未接管是空操作）。
			onModelsSynced: models => this._workbuddyChat?.applyModels(models),
			onSelectionChanged: ids => this._workbuddyChat?.setEnabledModelIds(ids)
		});
		return this._workbuddy;
	}

	connectorOf(id) {
		if (id === "doubao") return this.doubaoConnector();
		if (id === "workbuddy") return this.workbuddyConnector();
		return this.traeConnector();
	}

	traeConnector() {
		if (this._trae === undefined) this._trae = createTraeConnector({
			io: this.io, fetch: this.fetcher, now: this.now,
			// 目录同步的完整行灌回对话适配器（路由已接管时）。
			onModelsSynced: models => {
					this._traeChat?.applyModels(models);
					// 目录变了就广播：会话模型选择器据此重读（勾选/上下文/同步改动实时生效）。
					try { this.ctx.emit?.("llm/models-updated", "connect-trae-models"); } catch {}
				}
		});
		return this._trae;
	}

	/** 读盘（io 缺省用真实 fs；测试注入内存盘）。 */
	load() { return loadSettings(this.io); }

	persist(settings) { return persistSettings(settings, this.io); }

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
	 * 单家读取：TTL 内存缓存；force 穿透；可重试失败且上次成功过 → 旧数据挂回标 stale
	 * （「一失败就什么都看不到」的疫苗）。失败行不写缓存，下一轮轮询自然重试。
	 */
	async provider(id, settings, force = false) {
		const now = this.now();
		const hit = this.cache.get(id);
		if (!force && hit && hit.entry.state === "ok" && now - hit.at < TTL_MS) return hit.entry;
		let entry;
		try {
			// 连接器直读型（trae / doubao）：条目由 lib/providers/<connector>/ 产出，不走 fetchProvider。
			entry = PROVIDERS[id].connector !== undefined
				? await this.connectorOf(id).usageEntry()
				: await fetchProvider(this.ctx, id, { fetcher: this.fetcher, now });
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
			if (PROVIDERS[id].clientFetch === true) return readLinkedProvider(id, query, { cache: this.cache, now: this.now(), named: query.providerIds.includes(id) });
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
		// connect 段（连接器持久化状态）不属于显示开关补丁：原样保留，绝不被 save 洗掉。
		merged.connect = current.connect;
		this.persist(merged);
		this.cache.clear();
		return this.refresh({ providerIds: [], force: false });
	}

	/** 连接器状态（「服务商接入」栏目的登录 / 签到 / 模型配置）。未接入的服务商回 unsupported 标记，UI 显示占位。 */
	async connectRead(request) {
		if (this.disposed) throw failure("subusage/disposed", "服务已卸载");
		const query = parseConnectQuery(request);
		if (!["trae", "doubao", "workbuddy"].includes(query.provider)) return wireJson({ provider: query.provider, unsupported: true });
		return wireJson(await this.connectorOf(query.provider).connectState(query.provider));
	}

	/** 连接器动作：rescan / checkin / sync-models / save-models。 */
	async connectAction(request) {
		if (this.disposed) throw failure("subusage/disposed", "服务已卸载");
		const query = parseConnectAction(request);
		if (!["trae", "doubao", "workbuddy"].includes(query.provider)) throw failure("subusage/unknown-provider", `提供商 ${query.provider} 尚未直接接入`);
		return wireJson(await this.connectorOf(query.provider).connectAction(query.provider, query.action, query.payload));
	}
}
