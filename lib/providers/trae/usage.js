// providers/trae/usage.js —— Trae 积分读取与签到（单账号国内版）。
//
// 上游的 TraeUsageClient 已带全部协议细节（端点、鉴权头、x-device-id、响应字段解析），
// 这里只做两件事：把登录态接成它要的回调形状；把快照归一成订阅用量的窗口条目
// （口径与桥接联动版一致：账号积分恒画、积分包带 creditsLimit 才画、无可读窗口即失败）。

import { TraeUsageClient } from "./upstream/usage.js";
import { TraeHttpError } from "./upstream/failure.js";
import { windowApi } from "../../usage/normalize/api.js";
import { RemoteError, failure } from "../../kernel/failure.js";

const { windowRow } = windowApi;

const round2 = n => Math.round(n * 100) / 100;

/** 把 TraeUsageClient 的快照归一成 { windows, extras }。没有可读积分时抛带语义的失败。 */
export function normalizeTraeUsageSnapshot(snapshot) {
	const windows = [];
	const notes = [];
	const summary = snapshot?.summary;
	if (summary && typeof summary.totalAmount === "number" && summary.totalAmount > 0 && typeof summary.consumedAmount === "number") {
		windows.push(windowRow("period", summary.consumedAmount / summary.totalAmount * 100, undefined, undefined,
			{ used: round2(summary.consumedAmount), limit: round2(summary.totalAmount), unit: "credits" }, "账号积分"));
	}
	let earliestEnd = undefined;
	for (const pack of Array.isArray(snapshot?.packs) ? snapshot.packs : []) {
		if (typeof pack?.creditsLimit !== "number" || !(pack.creditsLimit > 0)) continue;
		if (typeof pack.consumedCredits !== "number") continue;
		const percent = Math.max(0, Math.min(100, pack.consumedCredits / pack.creditsLimit * 100));
		windows.push(windowRow("period", percent, pack.endTimeMs > 0 ? new Date(pack.endTimeMs).toISOString() : undefined, undefined,
			{ used: round2(pack.consumedCredits), limit: round2(pack.creditsLimit), unit: "credits" },
			typeof pack.displayDesc === "string" && pack.displayDesc ? pack.displayDesc : "积分包"));
		if (pack.endTimeMs > 0 && (earliestEnd === undefined || pack.endTimeMs < earliestEnd)) earliestEnd = pack.endTimeMs;
	}
	if (earliestEnd !== undefined) notes.push({ kind: "note", value: `最近到期：${new Date(earliestEnd).toISOString().slice(0, 10)}` });
	if (!windows.length) throw failure("subusage/response", "Trae 账号没有可读积分");
	return { windows, extras: notes };
}

/** 把取数异常翻译成带语义的失败：认证失败不可重试不回落，网络/限流/5xx 可重试（retainPrevious）。 */
export function traeFailure(error, fallbackMessage) {
	if (error instanceof RemoteError) return error;
	if (error instanceof TraeHttpError) {
		if (error.status === 401 || error.status === 403) return failure("subusage/auth", "Trae 登录凭据被拒：请重新检测登录态");
		const retryable = error.status === 429 || error.status === 408 || error.status >= 500;
		return failure(retryable ? "subusage/rate-limit" : "subusage/http", error.message, retryable);
	}
	if (error instanceof TypeError) return failure("subusage/network", "Trae 请求失败或超时", true);
	return failure("subusage/internal", error instanceof Error ? error.message.slice(0, 300) : fallbackMessage ?? "Trae 读取失败");
}

/** 组装一个绑定当前登录态的用量客户端（credential/deviceId 都是回调，刷新后的令牌即时生效）。 */
export function traeUsageClient(login, options = {}) {
	return new TraeUsageClient({
		credential: async () => login.state === "signed-in" ? options.credentialOf?.() ?? login.credential : undefined,
		deviceId: async () => login.state === "signed-in" ? login.identity?.deviceId : undefined,
		fetchImpl: options.fetchImpl,
		timeoutMs: options.timeoutMs
	});
}
