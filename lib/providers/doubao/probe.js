// providers/doubao/probe.js —— 豆包模型测试（按当前配置发最小真实请求）。
//
// 走 shim 的 OpenAI 兼容端点（与 DSH 真实对话同一条路），按上游的错误码/错误帧口径判定：
//   可用 / 被限流（含滑块风控与额度用尽）/ 凭据被拒 / 上游不提供 / 本次未测出。
// 「本次未测出」是一等公民：超时、断连、5xx、策略拒绝都不算「不可用」——只有上游明确的拒绝
// 才是否定结论。逐个串行；凭据被拒即停（后面的都会同样失败）。

/** 豆包思考档位（适配器口径）：low / mid / high / xhigh / max；未配置时用上游默认档 high。 */
export const DOUBAO_DEFAULT_EFFORT = "high";

/** 从 OpenAI 风格错误体里取一句可读原因。 */
function messageOf(text) {
	try {
		const body = JSON.parse(text);
		const message = body?.error?.message;
		return typeof message === "string" && message ? message.slice(0, 200) : undefined;
	} catch {
		return undefined;
	}
}

/** SSE 里的错误帧（`data: {"error":{...}}`）；没有则 undefined。 */
function errorFrameOf(text) {
	for (const line of text.split(/\r?\n/)) {
		if (!line.startsWith("data:")) continue;
		const payload = line.slice(5).trim();
		if (payload === "" || payload === "[DONE]") continue;
		try {
			const frame = JSON.parse(payload);
			if (frame && typeof frame === "object" && frame.error && typeof frame.error === "object") return frame.error;
		} catch { /* 非 JSON 帧忽略 */ }
	}
	return undefined;
}

async function probeOne(chat, id, options) {
	const timeoutMs = options.timeoutMs ?? 90_000;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await chat.probe({ model: id, reasoningEffort: options.effortOf?.(id) ?? DOUBAO_DEFAULT_EFFORT }, controller.signal);
		const status = response.status;
		const text = await response.text();
		if (status === 401 || status === 403) return { id, verdict: "auth", detail: messageOf(text) ?? "session rejected" };
		if (status === 429) return { id, verdict: "rate_limited", detail: messageOf(text) ?? "quota exhausted or rate limited" };
		if (status === 404) return { id, verdict: "unsupported", detail: messageOf(text) ?? "no route for this model" };
		if (status < 200 || status >= 300) return { id, verdict: "unknown", detail: `HTTP ${status}${messageOf(text) ? ` · ${messageOf(text)}` : ""}` };
		const frame = errorFrameOf(text);
		if (frame !== undefined) {
			const type = typeof frame.type === "string" ? frame.type : "";
			const detail = typeof frame.message === "string" && frame.message ? frame.message.slice(0, 200) : type;
			// 滑块风控与额度用尽都是「被限流」；其余（策略拒绝/项目被拒/服务端错误）不构成关于模型的否定证据。
			if (type === "RISK_CHALLENGE" || type === "RATE_LIMIT") return { id, verdict: "rate_limited", detail };
			return { id, verdict: "unknown", detail };
		}
		const output = /"content"\s*:\s*"[^"]/u.test(text);
		return output ? { id, verdict: "available", detail: "upstream answered" } : { id, verdict: "unknown", detail: "the stream ended without any output" };
	} catch (error) {
		if (controller.signal.aborted) return { id, verdict: "unknown", detail: `no answer within ${Math.round(timeoutMs / 1000)}s` };
		return { id, verdict: "unknown", detail: error instanceof Error ? error.message.slice(0, 200) : "probe failed" };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * @param chat    { probe(request, signal) => Response }（chat.js 的 shim 端点）
 * @param ids     要测试的模型 id
 * @param options { effortOf(id), timeoutMs }
 */
export async function probeDoubaoModels(chat, ids, options = {}) {
	const results = [];
	for (const id of ids) {
		const result = await probeOne(chat, id, options);
		results.push(result);
		if (result.verdict === "auth") break;
	}
	return results;
}
