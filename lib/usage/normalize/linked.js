// lib/usage/normalize/linked.js —— 桥接插件联动型归一化（纯函数）。
//
// 数据源是兄弟插件注册到 DSH 本机 web 服务的路由（/plugins/*）。桌面版宿主进程其实也能直连；
// 这里由 Client 页面代取响应体、经 RPC 交给宿主做归一化，是为了不依赖 webServer 服务、
// 兼容远程/网关部署（取数与归一化分离，归一化仍只有这一份实现）。
// 桥接插件缺失（404）由宿主按「探测式联动」处理：不点名的全量查询静默缺席。
//
// 读数口径：桥接三家**只显示窗口、不显示余额行**；没有可读窗口即失败（没有读数不画 OK）。
// 窗口统一过排序与连坐出口（与直连 provider 同一条路）。桥文档里的数字常带浮点尾数：
// 明细数字去尾数（round2，整数保持整数），单位不猜。

/** 桥文档数值：数字，或数字串（防御式读取）；NaN/Infinity/其它类型一律视为缺失。 */
const numeric = v => typeof v === "number" && Number.isFinite(v) ? v
	: typeof v === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(v.trim()) ? Number(v.trim()) : undefined;
/** 去浮点尾数：整数保持整数，非整数保留两位。 */
const round2 = n => Math.round(n * 100) / 100;

/**
 * 豆包桥（dsh-connect-doubao-plus）额度：GET /plugins/dsh-connect-doubao-plus/quota。
 * 响应是桥的 doubaoQuotaView 形状：{ ok, plan, exhausted, windows:{monthly, incentive[]}, available, fetchedAt, error }；
 * 每个窗口 viewOf 形状：{ usedPercent, remainingPercent, resetsAt, label, usedAmount, totalAmount, ... }。
 * 字段按桥的实现防御式读取：百分比数值、金额数字或数字串都认、单位不猜。
 * 顶层 available（可用余额）不显示——读数只来自窗口，没有窗口即失败。
 */
export function normalizeDoubaoQuota(body, api) {
	const { failure, windowRow, windowExtrasResult } = api;
	if (!body || typeof body !== "object" || Array.isArray(body)) throw failure("subusage/response", "豆包额度响应形状无效");
	if (body.ok === false || typeof body.error === "string" && body.error) {
		// 桥读上游失败（登录态/上游变更等）——归因不可分，按可重试失败交回宿主的 retainPrevious 链。
		throw failure("subusage/http", `豆包额度读取失败：${String(body.error)}`, true);
	}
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
	if (monthly && monthlyPercent !== undefined) windows.push(windowRow("month", monthlyPercent, resetOf(monthly), undefined, detailOf(monthly), monthly.label));
	// 激励窗口：桥可能下发多根，label 是桥自己起的可读名（如「激励额度」），原样透传显示。
	const incentive = Array.isArray(body.windows?.incentive) ? body.windows.incentive : [];
	for (const win of incentive) {
		const percent = percentOf(win);
		if (!win || percent === undefined) continue;
		windows.push(windowRow("period", percent, resetOf(win), undefined, detailOf(win), win.label));
	}
	if (!windows.length) throw failure("subusage/response", "豆包额度响应没有可读的窗口");
	const extras = [];
	if (typeof body.plan === "string" && body.plan) extras.push({ kind: "plan", value: body.plan });
	if (body.exhausted === true) extras.push({ kind: "note", value: "额度已用尽" });
	return windowExtrasResult({ windows, extras });
}

/**
 * WorkBuddy 桥（dsh-connect-workbuddy）额度：GET /plugins/dsh-connect-workbuddy/usage?region=cn|global。
 * 文档 = 桥的 web status（region 缺省 cn）：status "signed-out" 未登录；账号行 accounts[] 多数没有行内
 * credits——选中账号的 credits 在**顶层**（liveFigures），行内有才用行内、否则回退顶层：
 * { total, packages:[{packageName, monthly, size?, remain?, cycleRefreshMs?}], expiringSoon }。
 * creditsError / credentialRejected 必须显式报出来（前者可重试走 stale 回放，后者是 auth 行动项），
 * 静默成「没有可读的积分」会误导排查。读数只来自**月度积分包**（size/remain → 已用/总计，单位 credits）；
 * 顶层 total（总积分）与非月度包不显示，没有月度包即失败。
 */
export function normalizeWorkBuddyQuota(body, api) {
	const { failure, windowRow, windowExtrasResult } = api;
	if (!body || typeof body !== "object" || Array.isArray(body)) throw failure("subusage/response", "WorkBuddy 额度响应形状无效");
	if (body.status === "signed-out") throw failure("subusage/auth", "WorkBuddy 未登录：请在该桥的卡片完成登录后刷新");
	const rows = Array.isArray(body.accountReadings) ? body.accountReadings : Array.isArray(body.accounts) ? body.accounts : [];
	const pick = rows.find(row => row?.id && row.id === body.accountId) ?? rows.find(row => row?.selected === true) ?? (rows.length === 1 ? rows[0] : undefined);
	// credits 在顶层（liveFigures 读选中账号），账号行多数没有行内 credits——行内有才用行内，否则回退顶层。
	const rawCredits = pick?.credits !== undefined ? pick.credits : body.credits;
	const credits = rawCredits && typeof rawCredits === "object" && !Array.isArray(rawCredits) ? rawCredits : undefined;
	// 上游积分读取失败（creditsError）/凭据被拒（credentialRejected）必须显式报出来：
	// 前者可重试（走 stale 回放），后者是 auth 行动项——静默成「没有可读的积分」会误导排查。
	if (typeof body.creditsError === "string" && body.creditsError) throw failure("subusage/http", `WorkBuddy 积分读取失败：${body.creditsError}`, true);
	if (body.credentialRejected === true) throw failure("subusage/auth", "WorkBuddy 凭据被上游拒绝：请重新登录");
	const windows = [];
	const packages = credits && Array.isArray(credits.packages) ? credits.packages : [];
	for (const pkg of packages) {
		const size = numeric(pkg?.size), remaining = numeric(pkg?.remain);
		if (size === undefined || size <= 0 || remaining === undefined || pkg?.monthly !== true) continue;
		const resetsAt = typeof pkg?.cycleRefreshMs === "number" && Number.isFinite(new Date(pkg.cycleRefreshMs).getTime()) ? new Date(pkg.cycleRefreshMs).toISOString() : undefined;
		// 剩余多于包大小（赠额叠加）时已用按 0，不因负百分比把整张卡片判成无效读数。
		windows.push(windowRow("month", Math.max(0, 1 - remaining / size) * 100, resetsAt, undefined, { used: round2(Math.max(0, size - remaining)), limit: round2(size), remaining: round2(remaining), unit: "credits" }, pkg?.packageName));
	}
	if (!windows.length) throw failure("subusage/response", "WorkBuddy 没有可读的月度积分包");
	const extras = [];
	if (numeric(credits?.expiringSoon) > 0) extras.push({ kind: "note", value: `即将到期：${credits.expiringSoon} credits` });
	if (body.refreshFailed === true) extras.push({ kind: "note", value: "提供方刷新失败，显示已有读数" });
	if (rows.length > 1) extras.push({ kind: "note", value: `${rows.length} 个账号，显示当前选中账号` });
	return windowExtrasResult({ windows, extras });
}

/**
 * Trae 账号池桥（dsh-connect-trae-models）额度：GET /plugins/dsh-connect-trae-models/status?region=cn。
 * 返回池状态 { ok, region, accounts[], activeAccountId? }；账号行 credits =
 * { total, consumed, available, packs:[{ displayDesc, endTimeMs, creditsLimit?, consumed? }], nearestExpiryMs? }。
 * 展示口径：当前服务账号（activeAccountId，池自动换号的实际执行者）——
 * - 「账号积分」窗口恒画：total / consumed 是该账号全部积分的总额与已用（桥派生 available = total − consumed）；
 *   积分包不带 creditsLimit 时这是唯一的进度读数；
 * - 带 creditsLimit 的积分包再各追加一根（label=displayDesc）；包到期时间不作重置时间（包到期 ≠ 窗口重置）。
 * 池状态路由会逐账号探测上游，Client 侧对它限频（见 client.js 的 ROUTE_MIN_INTERVAL_MS）。
 */
export function normalizeTraePoolStatus(body, api) {
	const { failure, windowRow, windowExtrasResult } = api;
	if (!body || typeof body !== "object" || body.ok !== true) throw failure("subusage/response", "Trae 账号池状态无效");
	const rows = Array.isArray(body.accounts) ? body.accounts : [];
	if (!rows.length) throw failure("subusage/response", "Trae 账号池没有可用账号");
	const active = rows.find(row => row?.id && row.id === body.activeAccountId) ?? rows.find(row => row?.disabled !== true) ?? rows[0];
	const credits = active?.credits && typeof active.credits === "object" ? active.credits : undefined;
	const windows = [];
	const extras = [];
	const total = numeric(credits?.total), consumed = numeric(credits?.consumed);
	if (total !== undefined && total > 0 && consumed !== undefined) {
		windows.push(windowRow("period", consumed / total * 100, undefined, undefined, { used: round2(consumed), limit: round2(total), unit: "credits" }, "账号积分"));
	}
	for (const pack of Array.isArray(credits?.packs) ? credits.packs : []) {
		const limit = numeric(pack?.creditsLimit), used = numeric(pack?.consumed);
		if (limit === undefined || limit <= 0 || used === undefined) continue;
		windows.push(windowRow("period", used / limit * 100, undefined, undefined, { used: round2(used), limit: round2(limit), unit: "credits" }, pack?.displayDesc));
	}
	if (!windows.length) throw failure("subusage/response", "Trae 账号池没有可读积分");
	if (numeric(credits?.nearestExpiryMs) > 0) extras.push({ kind: "note", value: `最近到期：${new Date(credits.nearestExpiryMs).toISOString().slice(0, 10)}` });
	if (rows.length > 1) extras.push({ kind: "note", value: `账号池 ${rows.length} 个账号，显示当前服务账号` });
	return windowExtrasResult({ windows, extras });
}
