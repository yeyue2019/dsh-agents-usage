// usage/linked-entry.js —— 页面代取型 provider 的条目构造（归一化 + 缓存）。
//
// 响应体由 Client 随 refresh 的 sources 交回（豆包 / WorkBuddy / Trae 三家桥的同源路由），这里只做
// 归一化与缓存。缺席语义对齐联动惯例：
//   - Client 没带响应体（限频窗口内跳过代取，或旧 Client）→ 不是读取失败，原样回放上次成功读数、不标 stale；
//   - 桥未装（404）→ 默认查询静默缺席，点名时给可安装指引；
//   - 其它失败 → 回放上次成功数据（stale），无旧数据如实报错；认证失败不回落。

import { PROVIDERS } from "./registry.js";
import { windowApi } from "./normalize/api.js";
import { normalizeDoubaoQuota, normalizeWorkBuddyQuota, normalizeTraePoolStatus } from "./normalize/linked.js";
import { RemoteError } from "../kernel/failure.js";
import { entryOk } from "./fetch.js";

const NORMALIZERS = { doubao: normalizeDoubaoQuota, workbuddy: normalizeWorkBuddyQuota, trae: normalizeTraePoolStatus };

/**
 * @param id      provider id（必须是页面代取型）
 * @param query   已解析的 refresh 请求（取 sources）
 * @param cache   服务的内存缓存（id → { at, entry }），成功读数写入
 * @param now     本次读取的时间戳
 * @param named   是否被点名查询（点名时缺席要给指引，默认查询静默）
 */
export function readLinkedProvider(id, query, { cache, now, named }) {
	const meta = PROVIDERS[id];
	const hit = cache.get(id);
	const stale = extra => ({ ...hit.entry, freshness: "stale", retainPrevious: true, updatedAt: new Date(now).toISOString(), ...(extra ?? {}) });
	const absent = () => ({
		providerId: id, label: meta.label, state: "error", errorCode: "subusage/bridge-missing",
		error: `未检测到桥接插件：安装并启用 ${meta.route.split("/")[2]} 后自动出现`,
		windows: [], extras: [], coverage: "partial", freshness: "unknown", keySource: "bridge", retryable: false, retainPrevious: false
	});
	const broken = (code, message, retryable, retainPrevious = false) => ({
		providerId: id, label: meta.label, state: "error", errorCode: code, error: message,
		windows: [], extras: [], coverage: "partial", freshness: "unknown", keySource: "bridge", retryable, retainPrevious, updatedAt: new Date(now).toISOString()
	});
	const source = (query.sources ?? []).find(row => row.providerId === id);
	if (!source) {
		// stale 只表示「刷新失败、显示旧数据」；跳过代取不是失败，updatedAt 仍是上次成功读取的时间。
		if (hit?.entry?.state === "ok") return hit.entry;
		return named ? absent() : null;
	}
	if (!source.ok) {
		if (source.status === 404) return named ? absent() : null;
		if (hit?.entry?.state === "ok") return stale({ error: `桥接路由 HTTP ${source.status}`, errorCode: "subusage/http" });
		return broken("subusage/http", `桥接路由 HTTP ${source.status}`, true, true);
	}
	try {
		const { windows, extras } = NORMALIZERS[meta.linkedKind](source.body, windowApi);
		const entry = entryOk(id, windows, extras, "bridge", now);
		cache.set(id, { at: now, entry });
		return entry;
	} catch (error) {
		const meta2 = error instanceof RemoteError ? error : null;
		if (meta2?.details?.retryable && hit?.entry?.state === "ok") return stale({ error: meta2.message, errorCode: meta2.code });
		return broken(meta2?.code ?? "subusage/internal", meta2?.message ?? `${meta.label}额度归一化失败`, meta2?.details?.retryable === true);
	}
}
