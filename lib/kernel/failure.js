// kernel/failure.js —— 失败语义（用量服务与各连接器共用）。
//
// 失败必须带语义：failure(code, message, retryable)。retryable 蕴含 retainPrevious——
// 可重试失败时上层用上次成功数据顶上（标 stale）；认证失败不可重试、不回落。
// 401/403 归 subusage/auth 不可重试，429/5xx 归 rate-limit/http 可重试（各取数处负责映射）。

import { RemoteError } from "@deepseek-ai/dsh-typert-protocol";

/** 契约/入参不合法（TypeError，交给 Typert 按参数错误处理）。 */
export function invalid(message) { return new TypeError(message); }

export function failure(code, message, retryable = false) {
	return new RemoteError(code, message, { retryable, retainPrevious: retryable });
}

export { RemoteError };
