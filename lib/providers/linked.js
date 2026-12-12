// lib/providers/linked.js —— 桥接插件联动型归一化（纯函数）。
//
// 数据源是兄弟插件挂在 DSH web 服务器上的同源路由（/plugins/*，浏览器 cookie 才能访问），
// 宿主进程请求会 403——所以由 Client 页面代取响应体，经 RPC 交给宿主做归一化
// （取数与归一化分离，归一化仍只有这一份实现）。
// 桥接插件缺失（404）由宿主按「探测式联动」处理：不点名的全量查询静默缺席。

/**
 * 豆包桥（dsh-connect-doubao-plus）额度：GET /plugins/dsh-connect-doubao-plus/quota。
 * 响应是桥的 doubaoQuotaView 形状：{ ok, plan, exhausted, windows:{monthly, incentive[]}, available, error }；
 * 每个窗口 viewOf 形状：{ usedPercent, remainingPercent, resetsAt, label, usedAmount, totalAmount, ... }。
 * 字段按桥的实现防御式读取：百分比数值、金额数字或数字串都认、单位不猜。
 */
export function normalizeDoubaoQuota(body, api) {
	const { failure, windowRow } = api;
	if (!body || typeof body !== "object" || Array.isArray(body)) throw failure("subusage/response", "豆包额度响应形状无效");
	if (body.ok === false || typeof body.error === "string" && body.error) {
		// 桥读上游失败（登录态/上游变更等）——归因不可分，按可重试失败交回宿主的 retainPrevious 链。
		throw failure("subusage/http", `豆包额度读取失败：${String(body.error)}`, true);
	}
	const numeric = v => typeof v === "number" && Number.isFinite(v) ? v
		: typeof v === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(v.trim()) ? Number(v.trim()) : undefined;
	const percentOf = win => {
		const used = numeric(win?.usedPercent);
		if (used !== undefined) return Math.max(0, Math.min(100, used));
		const remaining = numeric(win?.remainingPercent);
		return remaining === undefined ? undefined : Math.max(0, Math.min(100, 100 - remaining));
	};
	const resetOf = win => typeof win?.resetsAt === "string" && Number.isFinite(Date.parse(win.resetsAt)) ? new Date(win.resetsAt).toISOString() : undefined;
	const detailOf = win => {
		const used = numeric(win?.usedAmount), total = numeric(win?.totalAmount);
		return used !== undefined && total !== undefined && total > 0 ? { used, limit: total } : undefined;
	};
	const windows = [];
	const monthly = body.windows?.monthly;
	const monthlyPercent = percentOf(monthly);
	if (monthly && monthlyPercent !== undefined) {
		windows.push({ ...windowRow("month", monthlyPercent, resetOf(monthly), undefined, detailOf(monthly)), ...(typeof monthly.label === "string" && monthly.label ? { label: monthly.label } : {}) });
	}
	// 激励窗口：桥可能下发多根，label 是桥自己起的可读名（如「激励额度」），原样透传显示。
	const incentive = Array.isArray(body.windows?.incentive) ? body.windows.incentive : [];
	for (const win of incentive) {
		const percent = percentOf(win);
		if (!win || percent === undefined) continue;
		windows.push({ ...windowRow("period", percent, resetOf(win), undefined, detailOf(win)), ...(typeof win.label === "string" && win.label ? { label: win.label } : {}) });
	}
	const extras = [];
	if (typeof body.plan === "string" && body.plan) extras.push({ kind: "plan", value: body.plan });
	const available = numeric(body.available);
	if (available !== undefined) extras.push({ kind: "balance", value: String(available) });
	if (body.exhausted === true) extras.push({ kind: "note", value: "额度已用尽" });
	if (!windows.length && !extras.length) throw failure("subusage/response", "豆包额度响应没有可读的窗口或余额");
	return { windows: windows.length ? windows : [], extras, coverage: windows.length || extras.length ? "complete" : "partial" };
}
