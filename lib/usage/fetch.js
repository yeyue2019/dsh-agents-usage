// usage/fetch.js —— 订阅用量的取数（凭据解析 → 请求 → 归一化 → 条目）。
//
// 凭据只读环境、两级：先 DSH 凭据服务（provider 配置保存的 Key 按引用名索引），再启动环境变量。
// 不提供手动输入、不落盘；名字之间不跨源拼接：主名两边都没有才算未配置。
// 归一化不在这里做——每家只负责「拿到响应体、交给 normalize/ 下的纯函数」。

import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { launchEnvironmentOf } from "@deepseek-ai/dsh-launch-environment";
import { PROVIDERS } from "./registry.js";
import { windowApi } from "./normalize/api.js";
import { normalizeKimi, normalizeZai, normalizeMinimax } from "./normalize/subscriptions.js";
import { normalizeDeepseekBalance, normalizeDeepseekAccountBalance, normalizeMimoTokenPlan, normalizeMimoBalance } from "./normalize/balances.js";
import { RemoteError, failure } from "../kernel/failure.js";
import { VERSION } from "../version.js";

/** 单次响应的体积上限：流式读取即计量，Content-Length 可谎报。 */
export const MAX_BYTES = 1024 * 1024;
export const TIMEOUT_MS = 10000;

export async function fetchJson(fetcher, url, headers) {
	let response;
	try {
		response = await fetcher(url, {
			headers: { accept: "application/json", "user-agent": `dsh-agents-usage/${VERSION}`, ...headers },
			signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual"
		});
	} catch { throw failure("subusage/network", "网络请求失败或超时", true); }
	// 3xx（redirect: "manual" 下的跳转）不是鉴权失败，与 401/403 分开映射，避免误导去重登录。
	if (response.status >= 300 && response.status < 400) throw failure("subusage/response", "服务端返回了意外的重定向响应（HTTP 3xx）");
	if (response.status === 401 || response.status === 403) throw failure("subusage/auth", "API Key 无效或已失效");
	if (!response.ok) {
		const retry = response.status === 408 || response.status === 429 || response.status >= 500;
		throw failure(response.status === 429 ? "subusage/rate-limit" : "subusage/http", `HTTP ${response.status}`, retry);
	}
	let text = "";
	try {
		if (response.body?.getReader) {
			const reader = response.body.getReader(); const decoder = new TextDecoder(); let size = 0;
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					size += value.byteLength;
					if (size > MAX_BYTES) { await reader.cancel(); throw failure("subusage/response", "响应超过 1MiB"); }
					text += decoder.decode(value, { stream: true });
				}
				text += decoder.decode();
			} finally { reader.releaseLock(); }
		} else {
			text = await response.text();
			if (Buffer.byteLength(text) > MAX_BYTES) throw failure("subusage/response", "响应超过 1MiB");
		}
	} catch (e) { if (e instanceof RemoteError) throw e; throw failure("subusage/network", "读取响应失败", true); }
	let body;
	try { body = JSON.parse(text); } catch { throw failure("subusage/response", "响应不是合法 JSON"); }
	// 业务信封级认证失败（HTTP 200 但 code 401/403）：不少上游把鉴权错误包在 200 里。
	if ([401, 403, "401", "403"].includes(body?.code)) throw failure("subusage/auth", "API Key 无效或已失效");
	return body;
}

export async function resolveKey(ctx, id) {
	const envName = PROVIDERS[id].envName;
	const credentials = ctx.get?.("credentials");
	const hit = credentials !== undefined ? (await credentials.resolve(credentialRef(envName)))?.value : undefined;
	if (typeof hit === "string" && hit.length > 0) return { key: hit, source: "credentials" };
	const env = launchEnvironmentOf(ctx).get(envName)?.value;
	if (typeof env === "string" && env.length > 0) return { key: env, source: "env" };
	return { key: undefined, source: "none" };
}

export function entryOk(id, windows, extras, keySource, nowMs) {
	return {
		providerId: id, label: PROVIDERS[id].label, state: "ok",
		windows, extras: extras ?? [], coverage: "complete", freshness: "fresh",
		keySource, lastSuccessAt: new Date(nowMs).toISOString(), updatedAt: new Date(nowMs).toISOString()
	};
}

/** promise 超时门：race 结束即清 timer，未触发的 setTimeout 不会挂住进程。 */
export function withTimeout(promise, ms, makeError) {
	if (!Number.isFinite(ms) || ms <= 0) return promise;
	let timer;
	const work = Promise.resolve(promise);
	work.catch(() => { });
	const gate = new Promise((_, reject) => { timer = setTimeout(() => reject(makeError()), ms); });
	return Promise.race([work, gate]).finally(() => { clearTimeout(timer); });
}

/** 未配置 Key 的条目：不是失败，是「还没接入」，文案带本家可行动提示。 */
export function entryNoKey(id, nowMs) {
	const meta = PROVIDERS[id];
	return {
		providerId: id, label: meta.label, state: "no-key",
		errorCode: "subusage/no-key",
		error: meta.noKeyHint ?? `未检测到 API Key：设置环境变量 ${meta.envName}，或在 DSH 对应提供商配置里保存 Key`,
		windows: [], extras: [], coverage: "partial", freshness: "unknown", keySource: "none",
		retryable: false, retainPrevious: false, updatedAt: new Date(nowMs).toISOString()
	};
}

/** 单家读取（取数 + 归一化）。抛出的失败一律是 RemoteError（带语义），内部异常归 subusage/internal。 */
export async function fetchProvider(ctx, id, { fetcher, now }) {
	const meta = PROVIDERS[id];
	// DeepSeek 双源自动判断：本机账号服务就绪（已登录）→ 账号余额，无需 API Key；
	// 否则继续走下面的 Key 解析（账号未登录也算「未就绪」，不吞掉 Key 路径）。
	if (id === "deepseek") {
		const service = ctx.get?.("deepseekAccount");
		const ready = await (async () => {
			try {
				return typeof service?.getState === "function" && typeof service?.getBalance === "function"
					&& (await service.getState())?.status === "credential-stored";
			} catch { return false; }
		})();
		if (ready) {
			const body = await withTimeout(
				service.getBalance({ version: VERSION, locale: "zh-CN", timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 }),
				TIMEOUT_MS, () => failure("subusage/network", "本机 DeepSeek 账号余额读取超时", true));
			if (body === null) throw failure("subusage/auth", "本机 DeepSeek 账号未登录或登录已失效：请在 DSH 的账号与余额页完成登录，或改用 DEEPSEEK_API_KEY");
			const { windows, extras } = normalizeDeepseekAccountBalance(body, windowApi);
			return entryOk(id, windows, extras, "account-service", now);
		}
	}
	const { key, source } = await resolveKey(ctx, id);
	if (key === undefined) return entryNoKey(id, now);
	const headers = { authorization: `Bearer ${key}` };
	try {
		if (id === "kimi-coding") {
			// /me 的 user_level_name 为套餐档名；缺席不影响窗口。
			const [body, me] = await Promise.all([
				fetchJson(fetcher, meta.usageUrl, headers),
				fetchJson(fetcher, meta.planUrl, headers).catch(() => undefined)
			]);
			const plan = typeof me?.user_level_name === "string" && me.user_level_name ? [{ kind: "plan", value: me.user_level_name }] : [];
			const { windows } = normalizeKimi(body, windowApi);
			return entryOk(id, windows, plan, source, now);
		}
		if (id === "zai-coding-cn") {
			const body = await fetchJson(fetcher, meta.usageUrl, headers);
			const { windows, extras } = normalizeZai(body, windowApi);
			return entryOk(id, windows, extras, source, now);
		}
		if (id === "minimax-cn") {
			const { windows, extras } = normalizeMinimax(await fetchJson(fetcher, meta.usageUrl, headers), windowApi);
			return entryOk(id, windows, extras, source, now);
		}
		if (id === "deepseek") {
			const { windows, extras } = normalizeDeepseekBalance(await fetchJson(fetcher, meta.usageUrl, headers), windowApi);
			return entryOk(id, windows, extras, source, now);
		}
		if (id === "xiaomi-token-plan-cn") {
			// Key 类型决定端点：先试套餐端点（订阅 Key），认证失败回落余额端点（按量 Key）。
			// 非认证类失败（网络/5xx/形状）不回落——那不是「换端点能解决」的问题。
			try {
				const body = await fetchJson(fetcher, meta.usageUrl, headers);
				const { windows, extras } = normalizeMimoTokenPlan(body, windowApi);
				return entryOk(id, windows, extras, source, now);
			} catch (error) {
				if (!(error instanceof RemoteError && error.code === "subusage/auth")) throw error;
				const balBody = await fetchJson(fetcher, meta.fallbackBalanceUrl, headers);
				const { windows, extras } = normalizeMimoBalance(balBody, windowApi);
				return entryOk(id, windows, extras, source, now);
			}
		}
		throw failure("subusage/internal", `未实现的 provider：${id}`);
	} catch (error) {
		if (error instanceof RemoteError) throw error;
		throw failure("subusage/internal", error instanceof Error ? error.message : String(error));
	}
}
