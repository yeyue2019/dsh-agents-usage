// providers/workbuddy/connector.js —— WorkBuddy 连接器对外门面（单账号国内版，第一步）。
//
// 上游（dsh-connect-workbuddy 5.38.17，MIT）提供实现层：上游客户端（积分 / 签到 / 目录 / 续期）、
// 桌面端凭据解析与 at-rest 解密、OAuth 流程。这里只做：单账号凭据层接上（credential.js）、
// 积分归一成订阅用量窗口、动作接成 connect RPC、目录行投影与持久化。
// 多账号池 / 自动签到 / 生图 / 联网搜索 / CLI 桥 / 设备 SDK 都不进入调用面。
// 对话路由（第二步）接管后由 service 注入 chatBridge（测试按钮、勾选实时生效经它）。

import { WorkBuddyUpstreamClient, WorkBuddyUpstreamError, isCredentialRejectedError } from "./upstream/upstream.js";
import { oauthStart, oauthPoll } from "./upstream/oauth.js";
import { createWorkBuddyCredentialStore } from "./credential.js";
import { loadSettings, persistSettings } from "../../usage/settings.js";
import { windowApi } from "../../usage/normalize/api.js";
import { RemoteError, failure } from "../../kernel/failure.js";

const { windowRow } = windowApi;
const round2 = n => Math.round(n * 100) / 100;

/** 上游异常 → 带语义的失败：凭据被拒/401/403 归 auth 不可重试；429/5xx/网络可重试。 */
export function translateWorkBuddyError(error, fallbackMessage) {
	if (error instanceof RemoteError) return error;
	if (isCredentialRejectedError(error)) return failure("subusage/auth", "WorkBuddy 登录凭据被网关拒绝：请重新登录桌面端，或在「服务商」里重新 OAuth 登录");
	if (error instanceof WorkBuddyUpstreamError) {
		const status = error.status;
		if (status === 401 || status === 403) return failure("subusage/auth", `WorkBuddy 登录凭据无效或已失效（HTTP ${status}）`);
		const retryable = status === 408 || status === 429 || status >= 500;
		return failure(status === 429 ? "subusage/rate-limit" : "subusage/http", error.message.slice(0, 200), retryable);
	}
	if (error instanceof TypeError) return failure("subusage/network", "WorkBuddy 请求失败或超时", true);
	return failure("subusage/internal", error instanceof Error ? error.message.slice(0, 300) : fallbackMessage ?? "WorkBuddy 读取失败");
}

/** WorkBuddyCredits → 订阅用量窗口：月度积分包一根窗口；一次性礼包汇总成一条注记；无可读月度包即失败。 */
export function normalizeWorkBuddyCredits(credits) {
	const packages = Array.isArray(credits?.packages) ? credits.packages : [];
	const windows = [];
	const notes = [];
	let oneOff = 0, oneOffCount = 0, earliest;
	for (const pkg of packages) {
		if (pkg?.monthly !== true || typeof pkg.size !== "number" || !(pkg.size > 0) || typeof pkg.remain !== "number") continue;
		const used = Math.max(0, pkg.size - pkg.remain);
		windows.push(windowRow("month", Math.min(100, used / pkg.size * 100),
			pkg.refreshAtMs > 0 ? new Date(pkg.refreshAtMs).toISOString() : undefined, undefined,
			{ used: round2(used), limit: round2(pkg.size), unit: "credits" },
			typeof pkg.packageName === "string" && pkg.packageName ? pkg.packageName : "月度积分包"));
	}
	for (const pkg of packages) {
		if (pkg?.monthly === true || typeof pkg?.remain !== "number" || !(pkg.remain > 0)) continue;
		oneOff += pkg.remain; oneOffCount += 1;
		if (typeof pkg.expiresAtMs === "number" && pkg.expiresAtMs > 0 && (earliest === undefined || pkg.expiresAtMs < earliest)) earliest = pkg.expiresAtMs;
	}
	if (oneOffCount > 0) notes.push({ kind: "note", value: `另有一次性礼包 ${oneOffCount} 个，共 ${round2(oneOff)} credits${earliest === undefined ? "" : `，最近到期 ${new Date(earliest).toISOString().slice(0, 10)}`}` });
	if (!windows.length) throw failure("subusage/response", "WorkBuddy 没有可读的月度积分包");
	return { windows, extras: notes };
}

/** 上游模型行 → 展示行（wire 安全；字段缺失就缺席）。 */
export function workbuddyCatalogRows(models) {
	const rows = [];
	for (const model of Array.isArray(models) ? models : []) {
		if (typeof model?.id !== "string" || model.id === "") continue;
		const efforts = Array.isArray(model.reasoning?.supportedEfforts) ? model.reasoning.supportedEfforts.filter(e => typeof e === "string" && e) : [];
		rows.push({
			id: model.id,
			name: typeof model.name === "string" && model.name ? model.name : model.id,
			...(typeof model.creditMultiplier === "number" && Number.isFinite(model.creditMultiplier) ? { rate: `x${model.creditMultiplier.toFixed(2)}` } : {}),
			...(typeof model.contextWindow === "number" && model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
			...(typeof model.maxTokens === "number" && model.maxTokens > 0 ? { maxOutputTokens: model.maxTokens } : {}),
			...(efforts.length ? { efforts } : {}),
			...(typeof model.reasoning?.defaultEffort === "string" && model.reasoning.defaultEffort ? { defaultEffort: model.reasoning.defaultEffort } : {}),
			...(model.reasoning !== undefined ? { reasoningSupported: true } : {}),
			...(model.multimodal === true ? { multimodal: true } : {})
		});
	}
	return rows;
}

export function createWorkBuddyConnector(options = {}) {
	const io = options.io;
	const now = options.now ?? (() => Date.now());
	const signal = options.signal;
	const store = options.store ?? createWorkBuddyCredentialStore({
		now,
		...(options.fs === undefined ? {} : { io: options.fs }),
		...(options.box === undefined ? {} : { box: options.box }),
		...(options.env === undefined ? {} : { env: options.env })
	});
	const client = options.client ?? new WorkBuddyUpstreamClient((message, detail) => console.warn("[dsh-agents-usage] workbuddy:", message, detail ?? ""), {}, {});
	const refresh = credential => client.refreshToken(credential);
	/** 对话桥（第二步接管后由 service 注入）。 */
	let chatBridge = undefined;

	async function credential() {
		return store.resolve({ refresh });
	}

	async function usageEntry() {
		const cred = await credential();
		let credits;
		try { credits = await client.fetchCredits(cred); }
		catch (error) { throw translateWorkBuddyError(error, "WorkBuddy 积分读取失败"); }
		const { windows, extras } = normalizeWorkBuddyCredits(credits);
		const at = now();
		return {
			providerId: "workbuddy", label: "WorkBuddy", state: "ok",
			windows, extras, coverage: "complete", freshness: "fresh",
			keySource: "connector", lastSuccessAt: new Date(at).toISOString(), updatedAt: new Date(at).toISOString()
		};
	}

	/** 签到状态：仅个人账号且活动开启才有；读不到按「未知」处理，不阻塞积分块。 */
	async function checkinState() {
		try {
			const status = await client.fetchCheckinStatus(await credential());
			if (status?.active !== true) return null;
			return {
				checkedIn: status.todayCheckedIn === true,
				credits: typeof status.dailyCredit === "number" ? status.dailyCredit : null,
				...(typeof status.streakDays === "number" ? { streakDays: status.streakDays } : {})
			};
		} catch {
			return null;
		}
	}

	function readConnectSettings() {
		const settings = loadSettings(io);
		const workbuddy = settings.connect?.workbuddy ?? {};
		return { catalog: workbuddy.catalog ?? null, enabledModelIds: workbuddy.enabledModelIds ?? [], syncedAt: workbuddy.syncedAt };
	}

	function persistConnectSettings(workbuddy) {
		const settings = loadSettings(io);
		persistSettings({ ...settings, connect: { ...settings.connect, workbuddy } }, io);
	}

	async function connectState(provider) {
		const saved = readConnectSettings();
		return {
			provider,
			login: await store.status(),
			checkin: await checkinState(),
			...(saved.catalog === null ? {} : { catalog: saved.catalog }),
			...(saved.syncedAt === undefined ? {} : { syncedAt: saved.syncedAt }),
			enabledModelIds: saved.enabledModelIds,
			chatReady: chatBridge !== undefined,
			updatedAt: new Date(now()).toISOString()
		};
	}

	function setChatBridge(bridge) { chatBridge = bridge; }

	/** RPC connectAction：oauth-start / oauth-poll / logout / rescan / checkin / sync-models / save-models / test-models。 */
	async function connectAction(provider, action, payload = {}) {
		if (action === "oauth-start") {
			let started;
			try { started = await oauthStart("cn"); }
			catch (error) { throw translateWorkBuddyError(error, "WorkBuddy OAuth 发起失败"); }
			if (started.error !== undefined) throw failure("subusage/auth", `WorkBuddy OAuth 发起失败：${started.error}`);
			return { provider, action, ok: true, loginId: started.loginId, verificationUri: started.verificationUri, expiresIn: started.expiresIn };
		}
		if (action === "oauth-poll") {
			const loginId = typeof payload?.loginId === "string" ? payload.loginId : "";
			if (loginId === "") throw failure("subusage/internal", "缺少 OAuth 会话 id");
			const result = await oauthPoll(loginId, "cn");
			if (result.done !== true) return { provider, action, ok: true, pending: true };
			if (result.error !== undefined) throw failure("subusage/auth", `WorkBuddy OAuth 登录失败：${result.error}`);
			const account = result.account;
			if (typeof account?.domain === "string" && /(^|\.)(workbuddy|codebuddy)\.ai$/i.test(account.domain.trim())) {
				throw failure("subusage/auth", "该账号属于国际版，本插件只接入国内版");
			}
			await store.saveOwn({
				accessToken: account.accessToken,
				refreshToken: account.refreshToken ?? "",
				expiresAtMs: account.expiresAtMs ?? 0,
				...(account.refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs: account.refreshExpiresAtMs }),
				domain: account.domain ?? "",
				uid: account.uid ?? "",
				...(account.nickname === undefined ? {} : { nickname: account.nickname }),
				...(account.uin === undefined ? {} : { uin: account.uin }),
				...(account.enterpriseId === undefined ? {} : { enterpriseId: account.enterpriseId }),
				source: "dsh",
				filePath: "",
				lastRefreshAtMs: now()
			});
			return { provider, action, ok: true, done: true };
		}
		if (action === "logout") {
			await store.clearOwn();
			return { provider, action, ok: true };
		}
		if (action === "rescan") {
			await store.status({ force: true });
			return { provider, action, ok: true };
		}
		if (action === "checkin") {
			const cred = await credential();
			const status = await client.fetchCheckinStatus(cred).catch(error => { throw translateWorkBuddyError(error, "WorkBuddy 签到状态读取失败"); });
			if (status?.active !== true) throw failure("subusage/response", "当前账号没有可领取的每日签到（企业账号或活动未开启）");
			if (status.todayCheckedIn === true) return { provider, action, ok: false, already: true };
			let claim;
			try { claim = await client.claimDailyCheckin(cred); }
			catch (error) { throw translateWorkBuddyError(error, "WorkBuddy 签到失败"); }
			return { provider, action, ok: true, ...(typeof claim?.credit === "number" ? { credit: claim.credit } : {}) };
		}
		if (action === "sync-models") {
			const cred = await credential();
			let read;
			try { read = await client.fetchModels(cred, signal, []); }
			catch (error) { throw translateWorkBuddyError(error, "WorkBuddy 模型目录同步失败"); }
			const rows = workbuddyCatalogRows(read?.models);
			if (!rows.length) throw failure("subusage/response", "WorkBuddy 目录同步成功但没有可展示的模型");
			const syncedAt = new Date(now()).toISOString();
			const saved = readConnectSettings();
			persistConnectSettings({ catalog: rows, ...(saved.enabledModelIds.length ? { enabledModelIds: saved.enabledModelIds } : {}), syncedAt });
			try { options.onModelsSynced?.(); } catch (error) { console.error("[dsh-agents-usage] workbuddy 目录灌入对话适配器失败:", error); }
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
			try { options.onSelectionChanged?.(ids.length ? ids : undefined); } catch (error) { console.error("[dsh-agents-usage] workbuddy 勾选同步到对话适配器失败:", error); }
			return { provider, action, ok: true, enabledModelIds: ids };
		}
		if (action === "test-models") {
			if (chatBridge === undefined) throw failure("subusage/unknown-provider", "WorkBuddy 对话路由尚未接管（第二步）：接管后才能测试模型");
			throw failure("subusage/internal", "WorkBuddy 模型测试随对话路由一起接入");
		}
		throw failure("subusage/internal", `未知的接入动作：${action}`);
	}

	return { usageEntry, connectState, connectAction, setChatBridge };
}
