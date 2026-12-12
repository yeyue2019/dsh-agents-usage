// lib/providers/linked.js —— 桥接插件联动型归一化（纯函数）。
//
// 数据源是兄弟插件挂在 DSH web 服务器上的同源路由（/plugins/*，浏览器 cookie 才能访问），
// 宿主进程请求会 403——所以由 Client 页面代取响应体，经 RPC 交给宿主做归一化
// （取数与归一化分离，归一化仍只有这一份实现）。
// 桥接插件缺失（404）由宿主按「探测式联动」处理：不点名的全量查询静默缺席。
//
// 数字口径：上游金额常带浮点尾数（如 1380.59000066），余额统一两位小数（fmt2）、
// 明细数字去尾数（round2，整数保持整数）；单位不猜。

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
	const round2 = n => Math.round(n * 100) / 100;
	const fmt2 = n => n.toFixed(2);
	const percentOf = win => {
		const used = numeric(win?.usedPercent);
		if (used !== undefined) return Math.max(0, Math.min(100, used));
		const remaining = numeric(win?.remainingPercent);
		return remaining === undefined ? undefined : Math.max(0, Math.min(100, 100 - remaining));
	};
	const resetOf = win => typeof win?.resetsAt === "string" && Number.isFinite(Date.parse(win.resetsAt)) ? new Date(win.resetsAt).toISOString() : undefined;
	const detailOf = win => {
		const used = numeric(win?.usedAmount), total = numeric(win?.totalAmount);
		return used !== undefined && total !== undefined && total > 0 ? { used: round2(used), limit: round2(total) } : undefined;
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
	if (available !== undefined) extras.push({ kind: "balance", value: fmt2(available) });
	if (body.exhausted === true) extras.push({ kind: "note", value: "额度已用尽" });
	if (!windows.length && !extras.length) throw failure("subusage/response", "豆包额度响应没有可读的窗口或余额");
	return { windows, extras, coverage: windows.length || extras.length ? "complete" : "partial" };
}

/**
 * WorkBuddy 桥（dsh-connect-workbuddy）额度：GET /plugins/dsh-connect-workbuddy/usage?region=cn|global。
 * 文档 = 桥的 web status（region 缺省 cn）：status "signed-out" 未登录；账号行 accounts[] 多数没有行内
 * credits——选中账号的 credits 在**顶层**（liveFigures），行内有才用行内、否则回退顶层：
 * 数字总余额，或 { total, packages:[{packageName, monthly, size?, remain?, cycleRefreshMs?}], expiringSoon }。
 * creditsError / credentialRejected 必须显式报出来（前者可重试走 stale 回放，后者是 auth 行动项），
 * 静默成「没有可读的积分」会误导排查。余额单位 credits，两位小数；monthly 包有 size/remain 时产出月度窗口。
 */
export function normalizeWorkBuddyQuota(body, api) {
	const { failure, windowRow } = api;
	if (!body || typeof body !== "object" || Array.isArray(body)) throw failure("subusage/response", "WorkBuddy 额度响应形状无效");
	if (body.status === "signed-out") throw failure("subusage/auth", "WorkBuddy 未登录：请在该桥的卡片完成登录后刷新");
	const rows = Array.isArray(body.accountReadings) ? body.accountReadings : Array.isArray(body.accounts) ? body.accounts : [];
	const numeric = v => typeof v === "number" && Number.isFinite(v) ? v
		: typeof v === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(v.trim()) ? Number(v.trim()) : undefined;
	const round2 = n => Math.round(n * 100) / 100;
	const fmt2 = n => n.toFixed(2);
	const pick = rows.find(row => row?.id && row.id === body.accountId) ?? rows.find(row => row?.selected === true) ?? (rows.length === 1 ? rows[0] : undefined);
	// credits 在顶层（liveFigures 读选中账号），账号行多数没有行内 credits——行内有才用行内，否则回退顶层。
	const rawCredits = pick?.credits !== undefined ? pick.credits : body.credits;
	const credits = rawCredits && typeof rawCredits === "object" && !Array.isArray(rawCredits) ? rawCredits : numeric(rawCredits) !== undefined ? { total: numeric(rawCredits) } : undefined;
	// 上游积分读取失败（creditsError）/凭据被拒（credentialRejected）必须显式报出来：
	// 前者可重试（走 stale 回放），后者是 auth 行动项——静默成「没有可读的积分」会误导排查。
	if (typeof body.creditsError === "string" && body.creditsError) throw failure("subusage/http", `WorkBuddy 积分读取失败：${body.creditsError}`, true);
	if (body.credentialRejected === true) throw failure("subusage/auth", "WorkBuddy 凭据被上游拒绝：请重新登录");
	const windows = [];
	const extras = [];
	const total = credits === undefined ? undefined : numeric(credits.total);
	if (total !== undefined) extras.push({ kind: "balance", value: fmt2(total) });
	const packages = credits && Array.isArray(credits.packages) ? credits.packages : [];
	for (const pkg of packages) {
		const size = numeric(pkg?.size), remaining = numeric(pkg?.remain);
		if (size === undefined || size <= 0 || remaining === undefined || pkg?.monthly !== true) continue;
		const resetsAt = typeof pkg?.cycleRefreshMs === "number" && Number.isFinite(new Date(pkg.cycleRefreshMs).getTime()) ? new Date(pkg.cycleRefreshMs).toISOString() : undefined;
		windows.push({ ...windowRow("month", (1 - remaining / size) * 100, resetsAt, undefined, { used: round2(size - remaining), limit: round2(size), remaining: round2(remaining), unit: "credits" }), ...(typeof pkg?.packageName === "string" && pkg.packageName ? { label: pkg.packageName } : {}) });
	}
	if (numeric(credits?.expiringSoon) > 0) extras.push({ kind: "note", value: `即将到期：${credits.expiringSoon} credits` });
	if (body.refreshFailed === true) extras.push({ kind: "note", value: "提供方刷新失败，显示已有读数" });
	if (rows.length > 1) extras.push({ kind: "note", value: `${rows.length} 个账号，显示当前选中账号` });
	if (!windows.length && !extras.length) throw failure("subusage/response", "WorkBuddy 额度文档没有可读的积分");
	return { windows, extras, coverage: "complete" };
}

/**
 * Trae 账号池桥（dsh-connect-trae-models）额度：GET /plugins/dsh-connect-trae-models/status?region=cn。
 * 返回池状态 { ok, region, accounts[], activeAccountId? }；账号行 credits =
 * { total, consumed, available, packs:[{ displayDesc, endTimeMs, creditsLimit?, consumed? }], nearestExpiryMs? }。
 * 展示口径：当前服务账号（activeAccountId，池自动换号的实际执行者）的 available 余额；
 * 有 creditsLimit 的积分包产「已用」窗口（label=displayDesc）；包到期时间不作重置时间（包到期 ≠ 窗口重置）。
 * 池状态路由会逐账号探测上游，Client 侧对它限频（见 client.js 的 ROUTE_MIN_INTERVAL_MS）。
 */
export function normalizeTraePoolStatus(body, api) {
	const { failure, windowRow } = api;
	if (!body || typeof body !== "object" || body.ok !== true) throw failure("subusage/response", "Trae 账号池状态无效");
	const rows = Array.isArray(body.accounts) ? body.accounts : [];
	if (!rows.length) throw failure("subusage/response", "Trae 账号池没有可用账号");
	const numeric = v => typeof v === "number" && Number.isFinite(v) ? v
		: typeof v === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(v.trim()) ? Number(v.trim()) : undefined;
	const round2 = n => Math.round(n * 100) / 100;
	const fmt2 = n => n.toFixed(2);
	const active = rows.find(row => row?.id && row.id === body.activeAccountId) ?? rows.find(row => row?.disabled !== true) ?? rows[0];
	const credits = active?.credits && typeof active.credits === "object" ? active.credits : undefined;
	const windows = [];
	const extras = [];
	const available = numeric(credits?.available) ?? numeric(credits?.total);
	if (available !== undefined) extras.push({ kind: "balance", value: fmt2(available) });
	for (const pack of Array.isArray(credits?.packs) ? credits.packs : []) {
		const limit = numeric(pack?.creditsLimit), consumed = numeric(pack?.consumed);
		if (limit === undefined || limit <= 0 || consumed === undefined) continue;
		windows.push({ ...windowRow("period", consumed / limit * 100, undefined, undefined, { used: round2(consumed), limit: round2(limit) }), ...(typeof pack?.displayDesc === "string" && pack.displayDesc ? { label: pack.displayDesc } : {}) });
	}
	if (numeric(credits?.nearestExpiryMs) > 0) extras.push({ kind: "note", value: `最近到期：${new Date(credits.nearestExpiryMs).toISOString().slice(0, 10)}` });
	if (rows.length > 1) extras.push({ kind: "note", value: `账号池 ${rows.length} 个账号，显示当前服务账号` });
	if (!windows.length && !extras.length) throw failure("subusage/response", "Trae 账号池没有可读积分");
	return { windows, extras, coverage: "complete" };
}
