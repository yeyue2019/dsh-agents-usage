// lib/usage/normalize/balances.js —— 余额型归一化（纯函数）。
//
// 余额行 `kind: "balance"` 是「还剩多少」而不是窗口百分比；余额不足等行动项
// 用 `kind: "plan"` 徽标表达，不冒充 0 元余额。单位逐家显式声明，不做通用折算。

/**
 * DeepSeek API：api.deepseek.com/user/balance（Bearer DEEPSEEK_API_KEY，与推理同一把 Key）。
 * https://api-docs.deepseek.com/zh-cn/api/get-user-balance
 * is_available 缺席判形状错误；false 是行动项（去充值），不是 0 元余额的展示问题。
 */
export function normalizeDeepseekBalance(body, api) {
	const { failure } = api;
	if (typeof body?.is_available !== "boolean") throw failure("subusage/response", "Invalid DeepSeek balance response");
	const infos = Array.isArray(body.balance_infos) ? body.balance_infos : [];
	const row = infos.find(item => item && typeof item.currency === "string" && typeof item.total_balance === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(item.total_balance));
	if (!row) throw failure("subusage/response", "DeepSeek 响应没有可用的余额信息");
	const currency = /^[A-Z]{3}$/.test(row.currency) ? row.currency : "";
	// 金额统一保留两位小数（上游可能给 "42.5"）。
	const extras = [{ kind: "balance", value: `${Number(row.total_balance).toFixed(2)} ${currency}`.trim() }];
	if (body.is_available === false) extras.push({ kind: "plan", value: "余额不足，请充值" });
	return { windows: [], extras, coverage: "complete" };
}

/**
 * DeepSeek 本机账号：经宿主 deepseekAccount 服务（getBalance）读登录态的钱包余额。
 * 形状照抄服务返回（{status, value: [{currency, balance}]}），不编绝对值；
 * 服务返回 null（未登录）由调用方先判，这里只认 ready 形状。
 */
export function normalizeDeepseekAccountBalance(body, api) {
	const { failure } = api;
	const decimal = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
	if (body?.status !== "ready" || !Array.isArray(body.value)) throw failure("subusage/response", "本机 DeepSeek 账号余额读取失败，请检查 DSH 的账号与余额页面", true);
	const wallets = body.value.filter(row => ["CNY", "USD"].includes(row?.currency) && typeof row.balance === "string" && decimal.test(row.balance));
	if (!wallets.length || wallets.length !== body.value.length) throw failure("subusage/response", "本机 DeepSeek 账号没有有效的充值余额信息");
	const row = wallets.find(item => item.currency === "CNY") ?? wallets[0];
	// 金额统一保留两位小数（上游可能给 "42.5"）。
	return { windows: [], extras: [{ kind: "balance", value: `${Number(row.balance).toFixed(2)} ${row.currency}` }], coverage: "complete" };
}

// MiMo 官方开放平台 API（Bearer，GET）。Key 类型决定端点，调用方先试套餐端点、
// 认证失败回落余额端点（见 lib/index.js fetchProvider），这里只按 object 判形状。
// 响应字段依据社区实测记录（magpie#8464 / cc-switch#2488），period 为 UTC "YYYY-MM-DD HH:mm:ss"。

/** Token Plan 套餐余量：{object:"token_plan", plan_code, period:{end_at}, quota:{total_credits, used_credits, remaining_credits}}。 */
export function normalizeMimoTokenPlan(body, api) {
	const { failure, windowRow } = api;
	if (body?.object !== "token_plan" || !body.quota || typeof body.quota !== "object") {
		throw failure("subusage/response", "MiMo 套餐响应形状未识别（object: token_plan）");
	}
	const total = Number(body.quota.total_credits), used = Number(body.quota.used_credits), remaining = Number(body.quota.remaining_credits);
	const windows = [];
	if (Number.isFinite(total) && total > 0 && (Number.isFinite(used) || Number.isFinite(remaining))) {
		// used / remaining 任一缺席就由另一个换算；两个都在时优先官方 used。
		const usedValue = Math.max(0, Number.isFinite(used) ? used : total - remaining);
		const remainingValue = Math.max(0, Number.isFinite(remaining) ? remaining : total - used);
		const percent = Math.max(0, Math.min(100, usedValue / total * 100));
		// period 是 UTC "YYYY-MM-DD HH:mm:ss"，转 ISO；格式不对不猜，不带 resetsAt。
		const isoUtc = s => typeof s === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s.trim())
			? new Date(`${s.trim().replace(" ", "T")}Z`).toISOString() : undefined;
		windows.push(windowRow("sub", percent, isoUtc(body.period?.end_at), undefined, { used: usedValue, limit: total, remaining: remainingValue, unit: "credits" }));
	}
	const extras = typeof body.plan_code === "string" && body.plan_code ? [{ kind: "plan", value: body.plan_code }] : [];
	if (!windows.length && !extras.length) throw failure("subusage/response", "MiMo 套餐响应没有可读的余量");
	return { windows, extras, coverage: windows.length ? "complete" : "partial" };
}

/** 按量余额：{object:"balance", is_available, balance_infos:[{currency, cash_balance, gift_balance, total_available}]}。total_available 是官方三项合计。 */
export function normalizeMimoBalance(body, api) {
	const { failure } = api;
	if (body?.object !== "balance") throw failure("subusage/response", "MiMo 余额响应形状未识别（object: balance）");
	const infos = Array.isArray(body.balance_infos) ? body.balance_infos : [];
	const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
	const amount = v => typeof v === "string" && decimal.test(v.trim()) ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : undefined;
	const row = infos.find(item => item && typeof item.currency === "string" && /^[A-Z]{3}$/.test(item.currency) && amount(item.total_available) !== undefined);
	if (!row) throw failure("subusage/response", "MiMo 余额响应没有可用的 total_available");
	const extras = [{ kind: "balance", value: `${amount(row.total_available)} ${row.currency}`.trim() }];
	if (body.is_available === false) extras.push({ kind: "plan", value: "余额不足，请充值" });
	return { windows: [], extras, coverage: "complete" };
}
