// providers/workbuddy/probe.js —— WorkBuddy 模型测试（按当前配置发最小真实请求）。
//
// 走上游客户端的 probeChat（与真实对话同一套请求头与网关），请求体由这里组装：带上该模型
// 目录行的默认思考强度。判定口径与其它连接器一致：只有上游明确的拒绝才是否定结论，
// 超时/断连/5xx/渠道校验一律归「本次未测出」；凭据被拒即停。

/** 上游业务码：渠道校验（11128）——与账号、模型都无关，是请求内容被网关拦下。 */
const CHANNEL_GATE_CODE = 11128;

function messageOf(body) {
	if (typeof body !== "string" || body === "") return "";
	try {
		const parsed = JSON.parse(body);
		const message = parsed?.msg ?? parsed?.message ?? parsed?.error?.message;
		return typeof message === "string" ? message.slice(0, 200) : body.slice(0, 200);
	} catch {
		return body.slice(0, 200);
	}
}

const codeOf = body => {
	const match = typeof body === "string" ? /"code"\s*:\s*"?(\d{3,6})"?/.exec(body) : null;
	return match === null ? undefined : Number(match[1]);
};

/** 探测请求体：一句 ping、最小输出、带配置的思考强度；上游要求流式。 */
export function workbuddyProbeBody(model, effort) {
	return { model, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: true, ...(typeof effort === "string" && effort ? { reasoning_effort: effort } : {}) };
}

async function probeOne(probe, id, options) {
	const timeoutMs = options.timeoutMs ?? 60_000;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const answer = await probe(id, options.effortOf?.(id), controller.signal);
		if (answer?.ok !== true) {
			const status = typeof answer?.status === "number" ? answer.status : 0;
			const detail = messageOf(answer?.body) || (status > 0 ? `HTTP ${status}` : "no response");
			if (status === 401 || status === 403) return { id, verdict: "auth", detail };
			if (status === 429) return { id, verdict: "rate_limited", detail };
			if (status === 404) return { id, verdict: "unsupported", detail };
			if (codeOf(answer?.body) === CHANNEL_GATE_CODE) return { id, verdict: "unknown", detail: `渠道校验（与模型无关）：${detail}` };
			return { id, verdict: "unknown", detail };
		}
		// 成功响应是活流：读到第一个字节即证明上游真的开始回答，然后立刻取消（不烧额度）。
		let output = false;
		try {
			const reader = answer.response?.body?.getReader?.();
			if (reader) {
				const first = await reader.read();
				output = first.done !== true && (first.value?.byteLength ?? 0) > 0;
				await reader.cancel();
			}
		} catch { output = false; }
		return output ? { id, verdict: "available", detail: "upstream answered" } : { id, verdict: "unknown", detail: "the stream ended without any output" };
	} catch (error) {
		if (controller.signal.aborted) return { id, verdict: "unknown", detail: `no answer within ${Math.round(timeoutMs / 1000)}s` };
		return { id, verdict: "unknown", detail: error instanceof Error ? error.message.slice(0, 200) : "probe failed" };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * @param probe   (id, effort, signal) => 上游 probeChat 的答案
 * @param ids     要测试的模型 id
 * @param options { effortOf(id), timeoutMs }
 */
export async function probeWorkBuddyModels(probe, ids, options = {}) {
	const results = [];
	for (const id of ids) {
		const result = await probeOne(probe, id, options);
		results.push(result);
		if (result.verdict === "auth") break;
	}
	return results;
}
