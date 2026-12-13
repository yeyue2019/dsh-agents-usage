// providers/trae/probe.js —— Trae 模型测试（按当前配置发最小真实请求）。
//
// 复用上游探针的判定口径（classifyProbeResult / classifyProbeError：可用 / 套餐不覆盖 /
// 上游不提供 / 被限流 / 凭据被拒 / 本次未测出），但请求体由这里组装，以便把**当前配置的
// 思考强度**一并传进去（上游 probeBody 只带 model + 一句 ping）。逐个串行——Trae 限突发，
// 并行只会制造「被限流/未测出」的假结论；凭据被拒即停（后面的都会同样失败）。

import { classifyProbeError, classifyProbeResult, TRAE_PROBE_TIMEOUT_MS } from "./upstream/model-probe.js";

/** 「更大上下文」打开时的附带输入量：上游最小的探测档（10000 token）。 */
export const PROBE_PADDED_TOKENS = 10_000;

/** 探测请求体：model + ping；带配置的思考强度（DSH 档位名，桥会映射成 wire 名，不支持则丢弃）。 */
export function probeRequest(model, effort, inputTokens = 0) {
	const padded = Math.min(Math.max(0, Math.floor(inputTokens)), 100_000);
	const content = padded > 0 ? `ping ${"x ".repeat(padded).trimEnd()}` : "ping";
	return { model, messages: [{ role: "user", content }], ...(typeof effort === "string" && effort ? { reasoning_effort: effort } : {}) };
}

async function probeOne(chat, id, options) {
	const timeoutMs = options.timeoutMs ?? TRAE_PROBE_TIMEOUT_MS;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const body = JSON.stringify(probeRequest(id, options.effortOf?.(id), options.inputTokensOf?.(id) ?? 0));
		const result = await chat(body, controller.signal);
		if (!result.ok) return { id, ...classifyProbeResult(result, false) };
		const text = await result.response.text();
		const output = /"content"\s*:\s*"[^"]/u.test(text) || /"tool_calls"/u.test(text);
		return { id, ...classifyProbeResult(result, output) };
	} catch (error) {
		if (controller.signal.aborted) return { id, verdict: "unknown", detail: `no answer within ${Math.round(timeoutMs / 1000)}s` };
		return { id, ...classifyProbeError(error instanceof Error ? error.message : String(error)) };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * @param chat   (bodyJson, signal) => TraeSoloBridge.chatStream 的结果
 * @param ids    要测试的模型 id
 * @param options { effortOf(id), inputTokensOf(id), timeoutMs, signal }
 */
export async function probeTraeModels(chat, ids, options = {}) {
	const results = [];
	for (const id of ids) {
		const result = await probeOne(chat, id, options);
		results.push(result);
		if (result.verdict === "auth") break;
	}
	return results;
}
