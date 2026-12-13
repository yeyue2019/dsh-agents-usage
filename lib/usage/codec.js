// usage/codec.js —— RPC 契约（Host 侧）。
//
// 与 Client 的同名解析逐字段镜像，由 tests/test-contract.mjs 比对：改一处必须同步另一端。
// 未知 provider id 过滤而不是整体拒绝——Client 新、Host 旧的版本窗口期不该一片空白。

import { NAME, SERVICE } from "../identity.js";
import { PROVIDERS, CLIENT_FETCH_IDS } from "./registry.js";
import { parseSettings } from "./settings.js";
import { invalid } from "../kernel/failure.js";

/** 已直接接入的服务商（service 层据此判定 unsupported；其余如实返回占位标记）。 */
export const CONNECT_PROVIDERS = ["trae", "doubao", "workbuddy"];

export const codec = (type, parse) => ({ mode: "strict", typeSymbol: `${NAME}#${type}`, schema: { parse }, create: () => ({ parse }) });

export function parseQuery(value) {
	// 缺参 = 全量查询（read 描述符声明 acceptsUndefined，兼容无参 read）。
	if (value === undefined || value === null) return { providerIds: [], unknown: [], force: false, sources: [], defaultQuery: true };
	if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray(value.providerIds) || typeof value.force !== "boolean") throw invalid("Invalid refresh request");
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

export function parseResult(value) {
	if (!value || typeof value !== "object" || !Array.isArray(value.entries) || !value.settings || !value.configured || typeof value.updatedAt !== "string") throw invalid("Invalid result");
	return value;
}

export const resultCodec = codec("AgentsUsageResult", parseResult);
export const queryCodec = codec("AgentsUsageQuery", parseQuery);
export const settingsCodec = codec("AgentsUsageSettings", parseSettings);

/** connectRead 入参：{ provider }。provider 是否已接入由服务层判定（未接入返回 unsupported 标记，便于 UI 显示占位）。 */
export function parseConnectQuery(value) {
	if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.provider !== "string" || value.provider === "") throw invalid("Invalid connect request");
	return { provider: value.provider };
}

/** connectAction 入参：{ provider, action, payload? }。payload 白名单只收启用模型列表。 */
export function parseConnectAction(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("Invalid connect action");
	if (typeof value.provider !== "string" || value.provider === "") throw invalid("Invalid connect provider");
	if (!["login", "oauth-start", "oauth-poll", "logout", "rescan", "checkin", "sync-models", "save-models", "test-models"].includes(value.action)) throw invalid("Invalid connect action");
	const payload = value.payload === undefined ? {} : value.payload;
	if (payload === null || typeof payload !== "object" || Array.isArray(payload)) throw invalid("Invalid connect payload");
	const enabledModelIds = payload.enabledModelIds === undefined ? undefined
		: Array.isArray(payload.enabledModelIds) ? payload.enabledModelIds.filter(id => typeof id === "string" && id) : undefined;
	const contextMaxIds = payload.contextMaxIds === undefined ? undefined
		: Array.isArray(payload.contextMaxIds) ? payload.contextMaxIds.filter(id => typeof id === "string" && id) : undefined;
	const ids = payload.ids === undefined ? undefined
		: Array.isArray(payload.ids) ? payload.ids.filter(id => typeof id === "string" && id) : undefined;
	const loginId = typeof payload.loginId === "string" && payload.loginId ? payload.loginId : undefined;
	const next = {};
	if (enabledModelIds !== undefined) next.enabledModelIds = enabledModelIds;
	if (loginId !== undefined) next.loginId = loginId;
	if (contextMaxIds !== undefined) next.contextMaxIds = contextMaxIds;
	if (ids !== undefined) next.ids = ids;
	return { provider: value.provider, action: value.action, payload: next };
}

/** connectRead / connectAction 的返回：聚合对象，形状宽松（各服务商字段不同），只要求是对象。 */
function parseConnectResult(value) {
	if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.provider !== "string") throw invalid("Invalid connect result");
	return value;
}
export const connectQueryCodec = codec("AgentsUsageConnectQuery", parseConnectQuery);
export const connectActionCodec = codec("AgentsUsageConnectAction", parseConnectAction);
export const connectResultCodec = codec("AgentsUsageConnectResult", parseConnectResult);

/** Typert 描述符：read / refresh / save 三个方法。 */
export const agentsUsageRemote = {
	package: NAME,
	descriptors: [
		{ id: `${NAME}#agentsUsage/read`, service: SERVICE, namespace: SERVICE, method: "read", invocation: { kind: "direct" }, parameters: [{ name: "request", wire: "request", source: "json", acceptsUndefined: true, codec: queryCodec }], result: resultCodec },
		{ id: `${NAME}#agentsUsage/refresh`, service: SERVICE, namespace: SERVICE, method: "refresh", invocation: { kind: "direct" }, parameters: [{ name: "request", wire: "request", source: "json", codec: queryCodec }], result: resultCodec },
		{ id: `${NAME}#agentsUsage/save`, service: SERVICE, namespace: SERVICE, method: "save", invocation: { kind: "direct" }, parameters: [{ name: "settings", wire: "settings", source: "json", codec: settingsCodec }], result: resultCodec },
		{ id: `${NAME}#agentsUsage/connectRead`, service: SERVICE, namespace: SERVICE, method: "connectRead", invocation: { kind: "direct" }, parameters: [{ name: "request", wire: "request", source: "json", codec: connectQueryCodec }], result: connectResultCodec },
		{ id: `${NAME}#agentsUsage/connectAction`, service: SERVICE, namespace: SERVICE, method: "connectAction", invocation: { kind: "direct" }, parameters: [{ name: "request", wire: "request", source: "json", codec: connectActionCodec }], result: connectResultCodec }
	]
};
