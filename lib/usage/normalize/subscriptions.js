// lib/usage/normalize/subscriptions.js —— 订阅窗口型归一化（纯函数）。
//
// 每个函数收上游响应体 + windowApi，返回 { windows, extras, coverage }；
// 只解析不取数，HTTP 留在宿主（lib/usage/fetch.js）。防御式口径：
//   - 字段缺失/类型不定 → 报「响应无效」或如实缺席，不补 0、不猜语义；
//   - 百分比一律「已用」口径（0–100），剩余型先换算成已用再进 windowRow；
//   - 未知窗口名/单位保留原文或退安全档位，绝不编造。

/**
 * Kimi：api.kimi.com/coding/v1/usages（Bearer KIMI_CODING_API_KEY）。
 * 上游有两代形态：新版 usages 比例池（limit_5h / limit_7d / limit_month_total，
 * used_ratio 为 0–1、reset_time 为 ISO），旧版顶层 usage + limits[]（绝对 limit/remaining）。
 * 只有 300 分钟窗在所有形态都下发，因此没有哪个窗口名可当必需字段：现行账户可能省略
 * limit_7d，旧账户完全没有 usages。不推断未知字段。
 */
export function normalizeKimi(body, api) {
	const { failure, windowRow, cascadeRateLimited, numeric } = api;
	const pools = [body?.usages, body?.usage, body?.limits].filter(v => v && typeof v === "object" && !Array.isArray(v));
	const windows = [];
	for (const [field, kind] of [["limit_5h", "5h"], ["limit_7d", "7d"], ["limit_month_total", "month"]]) {
		const row = pools.map(pool => pool[field]).find(v => v !== undefined);
		if (row === undefined) continue;
		if (!numeric(row.used_ratio)) throw failure("subusage/response", "Invalid Kimi used_ratio");
		windows.push(windowRow(kind, row.used_ratio * 100, row.reset_time));
	}
	// 无比例池时退回绝对值：limits[] 的 300 分钟项是 5 小时窗口，顶层 usage 是周额度。
	if (!windows.length) {
		const absolute = (row, kind) => {
			const limit = Number(row?.limit), remaining = Number(row?.remaining);
			if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(remaining)) return;
			windows.push(windowRow(kind, (limit - remaining) / limit * 100, row.resetTime));
		};
		const burst = (Array.isArray(body?.limits) ? body.limits : []).find(row => row?.window?.duration === 300 && row.window.timeUnit === "TIME_UNIT_MINUTE");
		if (burst) absolute(burst.detail, "5h");
		if (body?.usage && typeof body.usage === "object") absolute(body.usage, "week");
	}
	if (!windows.length) throw failure("subusage/response", "Invalid Kimi usage response");
	return { windows: cascadeRateLimited(windows), extras: [], coverage: "complete" };
}

/**
 * Z.ai「财务中心」账户余额：`availableBalance`（已扣冻结）优先，缺失回落 `balance`。
 * 金额给成字符串或数字都认；平台以人民币计价、响应不带币种，固定 `CNY`，不猜其它币种。
 */
export function zaiBalanceExtras(body) {
	const data = body?.data;
	if (!data || typeof data !== "object" || Array.isArray(data)) return [];
	const amount = value => {
		const n = typeof value === "number" ? value
			: typeof value === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim()) ? Number(value) : undefined;
		return Number.isFinite(n) ? n : undefined;
	};
	const available = amount(data.availableBalance) ?? amount(data.balance);
	if (available === undefined) return [];
	const out = [{ kind: "balance", value: `${available.toFixed(2)} CNY` }];
	const frozen = amount(data.frozenBalance);
	if (frozen !== undefined && frozen > 0) out.push({ kind: "note", value: `冻结 ${frozen.toFixed(2)} CNY` });
	return out;
}

/**
 * Z.ai 额度归一化：open.bigmodel.cn/api/monitor/usage/quota/limit（Bearer ZAI_CODING_CN_API_KEY）。
 * 套餐额度与账户余额是两个独立的池：退掉 Coding Plan 后额度端点不再下发窗口，
 * 但账户充值余额仍然可读——没有窗口时能读到余额就按「按量计费」展示，不判「无法读取」。
 * `extras.balanceBody` 是余额端点响应（宿主 best-effort 取回，可能缺席）。
 */
export function normalizeZai(body, api, extras = {}) {
	const { failure, windowRow, cascadeRateLimited, numeric } = api;
	const balanceExtras = zaiBalanceExtras(extras?.balanceBody);
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		if (!balanceExtras.length) throw failure("subusage/response", "Invalid Z.ai usage response");
		return { windows: [], extras: [...balanceExtras, { kind: "note", value: "额度窗口暂不可读" }], coverage: "partial" };
	}
	const data = body.data;
	if (data !== undefined && (data === null || typeof data !== "object" || Array.isArray(data))) throw failure("subusage/response", "Invalid Z.ai usage response");
	const limits = Array.isArray(data?.limits) ? data.limits : [];
	const windows = [];
	for (const l of limits) {
		// unit 3 = 5 小时窗、unit 6 = 周窗；TOKENS_LIMIT 旧响应不带 unit 按 3 处理。
		const unit = l?.type === "TOKENS_LIMIT" && l.unit === undefined ? 3 : l?.unit;
		if (!["CREDIT_LIMIT", "TOKENS_LIMIT"].includes(l?.type) || ![3, 6].includes(unit)) continue;
		const reset = l.nextResetTime && Number.isFinite(new Date(l.nextResetTime).getTime()) ? new Date(l.nextResetTime).toISOString() : undefined;
		const detail = numeric(l.currentValue) && numeric(l.usage) ? { used: l.currentValue, limit: l.usage, unit: l.type === "TOKENS_LIMIT" ? "tokens" : "credits" } : undefined;
		windows.push(windowRow(unit === 3 ? "5h" : "week", l.percentage, reset, undefined, detail));
	}
	const level = typeof data.level === "string" ? data.level : undefined;
	const planExtras = level ? [{ kind: "plan", value: level }] : [];
	if (!windows.length) {
		if (!balanceExtras.length) throw failure("subusage/response", "Z.ai 响应没有可读的套餐窗口或账户余额");
		return { windows: [], extras: [...planExtras, ...balanceExtras, { kind: "note", value: "未检测到 Coding Plan 套餐，按量计费" }], coverage: "complete" };
	}
	return { windows: cascadeRateLimited(windows), extras: [...planExtras, ...balanceExtras], coverage: "complete" };
}

/**
 * MiniMax CN：api.minimaxi.com/v1/token_plan/remains（Bearer MINIMAX_CN_API_KEY）。
 * 信封 base_resp.status_code 区分认证 / 临时故障 / 形状错误；额度池只认 general
 * （视频/图像池不能混进编程模型的药丸，也不能累加共享模型池）。
 * `_status`：1/2 = 正常池（2 = 已用尽）、3 = 无上限或未开通（不画虚假的 0% 用量）。
 * `_remaining_percent` 是剩余口径，先按「已用」换算再进窗口。
 * https://github.com/MiniMax-AI/cli/blob/main/src/utils/quota.ts
 */
export function normalizeMinimax(body, api) {
	const { failure, windowRow, cascadeRateLimited, numeric } = api;
	const code = body?.base_resp?.status_code;
	if (code !== 0) {
		if ([1004, 2049].includes(code)) throw failure("subusage/auth", "MiniMax 订阅 Key 无效或已失效");
		if ([1001, 1002].includes(code)) throw failure("subusage/http", "MiniMax 用量接口暂时不可用", true);
		throw failure("subusage/response", "MiniMax 用量接口未返回成功状态");
	}
	if (!Array.isArray(body.model_remains)) throw failure("subusage/response", "Invalid MiniMax usage response");
	const general = body.model_remains.filter(row => row?.model_name === "general");
	const candidates = general.length ? general : body.model_remains.filter(row => typeof row?.model_name === "string" && /^MiniMax-M/i.test(row.model_name));
	if (candidates.length !== 1) throw failure("subusage/response", "MiniMax response carries no unambiguous coding quota");
	const row = candidates[0], windows = [];
	for (const [prefix, kind, end] of [["current_interval", "5h", "end_time"], ["current_weekly", "week", "weekly_end_time"]]) {
		const status = row[`${prefix}_status`];
		if (status === 3) continue;
		if (status !== undefined && ![1, 2].includes(status)) throw failure("subusage/response", "Invalid MiniMax quota status");
		const total = row[`${prefix}_total_count`], reported = row[`${prefix}_usage_count`], percent = row[`${prefix}_remaining_percent`];
		if (percent !== undefined && !numeric(percent)) throw failure("subusage/response", "Invalid MiniMax remaining percentage");
		let remaining, detail;
		if (numeric(total) && total > 0 && numeric(reported) && reported <= total) {
			remaining = reported;
			if (percent !== undefined) {
				// percent 与 total/reported 都在时核对方向：像「剩余」还是像「已用」，贴近哪个按哪个。
				const asRemaining = Math.abs(reported / total * 100 - percent);
				const asUsed = Math.abs((total - reported) / total * 100 - percent);
				if (Math.min(asRemaining, asUsed) > 1) remaining = undefined;
				else if (asUsed < asRemaining) remaining = total - reported;
			}
			if (remaining !== undefined) detail = { used: total - remaining, limit: total, remaining, unit: "quota" };
		}
		if (percent === undefined && remaining === undefined && status !== 2) {
			if ((total === undefined && reported === undefined) || (total === 0 && reported === 0)) continue;
			throw failure("subusage/response", "Invalid MiniMax quota counts");
		}
		const usedPercent = status === 2 ? 100 : Math.max(0, 100 - (percent ?? remaining / total * 100));
		const endTime = row[end];
		const reset = numeric(endTime) && endTime > 0 && Number.isFinite(new Date(endTime).getTime()) ? new Date(endTime).toISOString() : undefined;
		windows.push(windowRow(kind, usedPercent, reset, undefined, detail));
	}
	const unlimited = !windows.length && row.current_interval_status === 3 && row.current_weekly_status === 3;
	return { windows: cascadeRateLimited(windows), extras: unlimited ? [{ kind: "quota-status", value: "unlimited" }] : [], coverage: windows.length || [row.current_interval_status, row.current_weekly_status].includes(3) ? "complete" : "partial" };
}
