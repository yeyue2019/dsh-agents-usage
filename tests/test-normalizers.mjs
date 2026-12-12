// tests/test-normalizers.mjs —— 归一化纯函数回归（零依赖，直接 import）。
// 覆盖：Kimi 两代形态、Z.ai 窗口+余额+退订、MiniMax 状态机、DeepSeek 余额、MiMo 官方 API 两形态、
// windowRow 防御（百分比缺失即失败）、连坐与排序。
import { createWindowApi, cascadeRateLimited, windowKindFromSeconds } from "../lib/usage/normalize/shared.js";
import { normalizeKimi, normalizeZai, normalizeMinimax } from "../lib/usage/normalize/subscriptions.js";
import { normalizeDeepseekBalance, normalizeDeepseekAccountBalance, normalizeMimoTokenPlan, normalizeMimoBalance } from "../lib/usage/normalize/balances.js";
import { normalizeDoubaoQuota, normalizeWorkBuddyQuota, normalizeTraePoolStatus } from "../lib/usage/normalize/linked.js";
import { makeAssert } from "./helpers.mjs";

const assert = makeAssert();

// failure 工厂：抛带 code 的普通 Error（与 RemoteError 同形的测试替身）。
const failure = (code, message, retryable = false) => {
	const e = new Error(message);
	e.code = code;
	e.details = { retryable, retainPrevious: retryable };
	return e;
};
const api = createWindowApi({ failure });

// ── windowRow 防御 ──────────────────────────────────────────────────────────
assert.expectFailure(() => api.windowRow("5h", undefined), "subusage/response", "windowRow 百分比缺失即抛错");
assert.expectFailure(() => api.windowRow("5h", "42"), "subusage/response", "windowRow 字符串百分比拒绝");
const capped = api.windowRow("5h", 150);
assert.equal(capped.percent, 150, "windowRow raw>=100 原样记录");
assert.equal(capped.status, "rate-limited", "windowRow raw>=100 status=rate-limited");
assert.equal(api.windowRow("5h", 47.44).percent, 47.4, "windowRow 两位小数截断");
assert.equal(windowKindFromSeconds(5 * 3600), "5h", "windowKindFromSeconds 5h");
assert.equal(windowKindFromSeconds(8 * 86400 + 1), "month", "windowKindFromSeconds 8 天以上归 month 档");

// ── 连坐与排序 ──────────────────────────────────────────────────────────────
const cascaded = cascadeRateLimited([
	api.windowRow("month", 100),
	api.windowRow("5h", 10)
]);
assert.equal(cascaded[0].kind, "5h", "排序：短周期在上");
assert.equal(cascaded[0].status, "rate-limited", "月窗用尽连坐短窗");
assert.equal(cascaded[0].percent, 10, "连坐不改写读数（剩余 10% 保留）");
assert.equal(cascaded[0].cascade, true, "连坐标记");
assert.equal(cascaded[0].detail?.blockedBy?.includes("month"), true, "连坐来源 blockedBy");
assert.equal(cascaded[1].kind, "month", "根因窗口保持自身状态");

// ── Kimi：新版比例池 ────────────────────────────────────────────────────────
const kimiNew = normalizeKimi({
	usages: {
		limit_5h: { used_ratio: 0.4744, reset_time: "2026-12-12T22:27:46Z" },
		limit_month_total: { used_ratio: 0.196 }
	}
}, api);
assert.equal(kimiNew.windows.length, 2, "Kimi 新版两窗");
assert.equal(kimiNew.windows[0].kind, "5h", "Kimi 5h 窗");
assert.equal(kimiNew.windows[0].percent, 47.4, "Kimi used_ratio ×100");
assert.equal(typeof kimiNew.windows[0].resetsAt, "string", "Kimi reset_time 转 ISO");
assert.equal(kimiNew.windows[1].kind, "month", "Kimi 月窗");

// ── Kimi：旧版绝对值 ────────────────────────────────────────────────────────
const kimiOld = normalizeKimi({
	limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: 300, remaining: 150, resetTime: "2026-12-12T20:00:00Z" } }],
	usage: { limit: 1000, remaining: 250 }
}, api);
assert.equal(kimiOld.windows.length, 2, "Kimi 旧版两窗");
assert.equal(kimiOld.windows[0].percent, 50, "Kimi 旧版 (limit-remaining)/limit×100");
assert.equal(kimiOld.windows[1].kind, "week", "Kimi 旧版顶层 usage = 周窗");

assert.expectFailure(() => normalizeKimi({}, api), "subusage/response", "Kimi 无可读窗口即失败");

// ── Z.ai：套餐窗口 + 余额 ───────────────────────────────────────────────────
const zai = normalizeZai({
	data: {
		level: "lite",
		limits: [
			{ type: "CREDIT_LIMIT", unit: 3, percentage: 61, currentValue: 1.2, usage: 2, nextResetTime: 1765560183000 },
			{ type: "CREDIT_LIMIT", unit: 6, percentage: 55, currentValue: 5.5, usage: 10, nextResetTime: 1765881600000 }
		]
	}
}, api, { balanceBody: { data: { availableBalance: "12.50", frozenBalance: "0" } } });
assert.equal(zai.windows.length, 2, "Z.ai 两窗");
assert.equal(zai.windows[0].kind, "5h", "Z.ai unit3 = 5h");
assert.equal(zai.windows[1].kind, "week", "Z.ai unit6 = week");
assert.equal(zai.extras.some(e => e.kind === "plan" && e.value === "lite"), true, "Z.ai 套餐徽标");
assert.equal(zai.extras.some(e => e.kind === "balance" && e.value === "12.50 CNY"), true, "Z.ai 余额行固定 CNY");

// ── Z.ai：退订常态（无窗口有余额 → 按量计费）────────────────────────────────
const zaiUnsub = normalizeZai({ data: { level: "lite", limits: [] } }, api, { balanceBody: { data: { availableBalance: 3.2 } } });
assert.equal(zaiUnsub.windows.length, 0, "Z.ai 退订无窗口");
assert.equal(zaiUnsub.extras.some(e => e.kind === "note" && e.value.includes("按量计费")), true, "Z.ai 退订补按量计费说明");
assert.expectFailure(() => normalizeZai({ data: { limits: [] } }, api), "subusage/response", "Z.ai 无窗口无余额即失败");

// ── MiniMax：正常池 + 用尽 + 无上限 ─────────────────────────────────────────
const minimax = normalizeMinimax({
	base_resp: { status_code: 0 },
	model_remains: [{
		model_name: "general",
		current_interval_status: 1, current_interval_total_count: 2000, current_interval_usage_count: 1200, current_interval_remaining_percent: 40, current_interval_end_time: 1765560183000,
		current_weekly_status: 2, current_weekly_total_count: 10000, current_weekly_usage_count: 10000, current_weekly_end_time: 1765881600000
	}]
}, api);
assert.equal(minimax.windows.length, 2, "MiniMax 两窗");
assert.equal(minimax.windows[1].status, "rate-limited", "MiniMax status2 = 用尽");
assert.equal(minimax.windows[1].percent, 100, "MiniMax 用尽已用 100%");
assert.equal(minimax.windows[0].detail?.remaining, 800, "MiniMax remaining_percent 与计数方向核对（剩余口径）");

const minimaxUnlimited = normalizeMinimax({
	base_resp: { status_code: 0 },
	model_remains: [{ model_name: "general", current_interval_status: 3, current_weekly_status: 3 }]
}, api);
assert.equal(minimaxUnlimited.windows.length, 0, "MiniMax 无上限不画虚假 0%");
assert.equal(minimaxUnlimited.extras[0]?.value, "unlimited", "MiniMax 无上限说明行");

assert.expectFailure(() => normalizeMinimax({ base_resp: { status_code: 1004 }, model_remains: [] }, api), "subusage/auth", "MiniMax 认证失败分类");
assert.expectFailure(() => normalizeMinimax({ base_resp: { status_code: 0 }, model_remains: [] }, api), "subusage/response", "MiniMax 无 unambiguous 池即失败");

// ── DeepSeek 余额（金额统一两位小数）─────────────────────────────────────────
const deepseek = normalizeDeepseekBalance({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "42.5" }] }, api);
assert.equal(deepseek.extras[0].value, "42.50 CNY", "DeepSeek 余额行（两位小数）");
assert.expectFailure(() => normalizeDeepseekBalance({ balance_infos: [] }, api), "subusage/response", "DeepSeek is_available 缺席判形状错误");
const deepseekLow = normalizeDeepseekBalance({ is_available: false, balance_infos: [{ currency: "CNY", total_balance: "0.00" }] }, api);
assert.equal(deepseekLow.extras.some(e => e.kind === "plan"), true, "DeepSeek 余额不足是行动项徽标");

// ── DeepSeek 账号（本机 deepseekAccount 服务返回形状）────────────────────────
const dsAccount = normalizeDeepseekAccountBalance({ status: "ready", value: [{ currency: "USD", balance: "1.00" }, { currency: "CNY", balance: "42.50" }] }, api);
assert.equal(dsAccount.extras[0].value, "42.50 CNY", "DeepSeek 账号余额优先 CNY 钱包");
assert.expectFailure(() => normalizeDeepseekAccountBalance({ status: "ready", value: [] }, api), "subusage/response", "DeepSeek 账号无有效钱包即失败");
assert.expectFailure(() => normalizeDeepseekAccountBalance({ status: "pending" }, api), "subusage/response", "DeepSeek 账号非 ready 形状即失败");

// ── MiMo：Token Plan 套餐端点（订阅 Key）────────────────────────────────────
const mimoPlan = normalizeMimoTokenPlan({
	object: "token_plan", plan_code: "pro",
	period: { start_at: "2026-12-01 00:00:00", end_at: "2026-12-29 23:59:59" },
	quota: { total_credits: 10000, used_credits: 2000, remaining_credits: 8000 }
}, api);
assert.equal(mimoPlan.windows.length, 1, "MiMo 套餐单窗");
assert.equal(mimoPlan.windows[0].kind, "sub", "MiMo 套餐窗口 = sub 档");
assert.equal(mimoPlan.windows[0].percent, 20, "MiMo 已用 20%");
assert.equal(mimoPlan.windows[0].resetsAt, "2026-12-29T23:59:59.000Z", "MiMo period UTC 转 ISO");
assert.equal(mimoPlan.windows[0].detail?.remaining, 8000, "MiMo 剩余 detail");
assert.equal(mimoPlan.extras[0]?.value, "pro", "MiMo 套餐徽标");

// used 缺席时由 remaining 换算
const mimoPlanAlt = normalizeMimoTokenPlan({
	object: "token_plan", quota: { total_credits: 5000, remaining_credits: 1250 }
}, api);
assert.equal(mimoPlanAlt.windows[0].percent, 75, "MiMo used 缺席由 remaining 换算已用");

assert.expectFailure(() => normalizeMimoTokenPlan({ object: "balance" }, api), "subusage/response", "MiMo 套餐端点收到余额形状即失败");

// ── MiMo：按量余额端点（PAYG Key 回落）──────────────────────────────────────
const mimoBal = normalizeMimoBalance({
	object: "balance", is_available: true,
	balance_infos: [{ currency: "CNY", cash_balance: "100.50", gift_balance: "20.00", frozen_balance: "0.00", credit_available: "380.00", total_available: "500.50" }]
}, api);
assert.equal(mimoBal.extras[0].value, "500.50 CNY", "MiMo 余额 = 官方合计 total_available");
const mimoBalLow = normalizeMimoBalance({ object: "balance", is_available: false, balance_infos: [{ currency: "CNY", total_available: "0.00" }] }, api);
assert.equal(mimoBalLow.extras.some(e => e.kind === "plan"), true, "MiMo 余额不足是行动项徽标");
assert.expectFailure(() => normalizeMimoBalance({ object: "token_plan" }, api), "subusage/response", "MiMo 余额端点收到套餐形状即失败");

// ── 豆包桥（dsh-connect-doubao-plus 的 doubaoQuotaView 形状）─────────────────
const doubao = normalizeDoubaoQuota({
	ok: true, plan: "doubao-pro", exhausted: false,
	windows: {
		monthly: { usedPercent: 34, remainingPercent: 66, resetsAt: "2026-12-31T00:00:00.000Z", label: null, usedAmount: 3400, totalAmount: 10000 },
		incentive: [{ usedPercent: 10, remainingPercent: 90, resetsAt: null, label: "激励额度", usedAmount: 100, totalAmount: 1000 }]
	},
	available: 6600, fetchedAt: "2026-12-12T13:00:00.000Z", error: null
}, api);
assert.equal(doubao.windows.length, 2, "豆包 月度+激励两窗");
assert.equal(doubao.windows[0].kind, "month", "豆包月度窗口");
assert.equal(doubao.windows[0].percent, 34, "豆包 usedPercent 即已用口径");
assert.equal(doubao.windows[0].resetsAt, "2026-12-31T00:00:00.000Z", "豆包重置时间透传");
assert.equal(doubao.windows[1].label, "激励额度", "豆包激励窗口带桥侧可读名");
assert.equal(doubao.extras.some(e => e.kind === "plan" && e.value === "doubao-pro"), true, "豆包套餐徽标");
assert.equal(doubao.extras.some(e => e.kind === "balance"), false, "豆包不带余额行（只显示窗口）");
assert.equal(doubao.windows.map(w => w.kind).join(","), "month,period", "豆包窗口过排序出口（月度在上、激励在下）");

const doubaoRemaining = normalizeDoubaoQuota({
	ok: true, windows: { monthly: { remainingPercent: 40 }, incentive: [] }, available: null, error: null
}, api);
assert.equal(doubaoRemaining.windows[0].percent, 60, "豆包 usedPercent 缺席由 remainingPercent 换算已用");
assert.expectFailure(() => normalizeDoubaoQuota({ ok: false, error: "登录已过期" }, api), "subusage/http", "豆包桥报错按可重试失败");
assert.expectFailure(() => normalizeDoubaoQuota({ ok: true, windows: {}, available: 999, error: null }, api), "subusage/response", "豆包无可读窗口即失败（available 余额不再算读数）");

// ── WorkBuddy 桥（dsh-connect-workbuddy usage 文档形状）──────────────────────
const wb = normalizeWorkBuddyQuota({
	status: "signed-in", region: "cn", accountId: "acc-1", generatedAt: "2026-12-12T13:00:00.000Z",
	accounts: [{ id: "acc-1", selected: true, credits: { total: 5000, packages: [{ packageName: "月度积分", monthly: true, size: 2000, remain: 600, cycleRefreshMs: 1797436800000 }] } }],
	credits: { total: 5000, packages: [] }, expiringSoon: 0
}, api);
assert.equal(wb.windows.length, 1, "WB 月度包 → 月度窗口");
assert.equal(wb.windows[0].percent, 70, "WB 已用口径 (1 - 600/2000)");
assert.equal(wb.windows[0].resetsAt, "2026-12-16T16:00:00.000Z", "WB cycleRefreshMs 转 ISO");
assert.equal(wb.windows[0].label, "月度积分", "WB 包名透传");
assert.equal(wb.extras.some(e => e.kind === "balance"), false, "WB 不带余额行（只显示月度积分包窗口）");
assert.equal(wb.extras.some(e => e.value.includes("1 个账号")), false, "WB 单账号不加池说明");
// 剩余多于包大小（赠额叠加）：已用按 0，不因负百分比把整张卡片判成无效读数。
const wbOver = normalizeWorkBuddyQuota({ status: "signed-in", credits: { total: 600, packages: [{ packageName: "月度积分", monthly: true, size: 500, remain: 600 }] } }, api);
assert.equal(wbOver.windows[0].percent, 0, "WB 剩余 > 包大小时已用按 0");
assert.equal(wbOver.windows[0].detail.used, 0, "WB 已用不为负");

// 5.38.16 实测文档：账号行没有行内 credits，积分在顶层（liveFigures）——必须回退顶层。
const wbTopCredits = normalizeWorkBuddyQuota({ status: "signed-in", accountId: "a1", accounts: [{ id: "a1" }], credits: { total: 8000, packages: [{ packageName: "个人月度", monthly: true, size: 8000, remain: 2000 }] } }, api);
assert.equal(wbTopCredits.windows[0]?.label, "个人月度", "WB 账号行无 credits 时回退顶层 credits");
assert.equal(wbTopCredits.windows[0]?.percent, 75, "WB 已用 (8000-2000)/8000");
// 只有裸数字/总积分、没有月度包：余额不再是读数 → 失败。
assert.expectFailure(() => normalizeWorkBuddyQuota({ status: "signed-in", accounts: [], credits: 1234 }, api), "subusage/response", "WB 只有裸数字余额、没有月度包即失败");
assert.expectFailure(() => normalizeWorkBuddyQuota({ status: "signed-in", credits: { total: 980, packages: [{ packageName: "活动包", monthly: false, size: 1000, remain: 980 }] } }, api), "subusage/response", "WB 非月度包不产出窗口");
assert.expectFailure(() => normalizeWorkBuddyQuota({ status: "signed-in", creditsError: "upstream 500" }, api), "subusage/http", "WB creditsError 按可重试失败（不是没积分）");
assert.expectFailure(() => normalizeWorkBuddyQuota({ status: "signed-out" }, api), "subusage/auth", "WB 未登录按 auth（不回落）");

// ── Trae 账号池桥（dsh-connect-trae-models pool status 形状）─────────────────
const trae = normalizeTraePoolStatus({
	ok: true, region: "cn", activeAccountId: "t-2",
	accounts: [
		{ id: "t-1", label: "账号A", disabled: false, credits: { total: 900, consumed: 100, available: 800, packs: [] } },
		{ id: "t-2", label: "账号B", disabled: false, credits: { total: 2000, consumed: 500, available: 1500, packs: [{ displayDesc: "10积分包", endTimeMs: 1767225600000, creditsLimit: 10, consumed: 4 }], nearestExpiryMs: 1767225600000 } }
	]
}, api);
assert.equal(trae.windows.length, 2, "Trae 账号积分窗口 + 积分包窗口");
assert.equal(trae.windows[0].label, "账号积分", "Trae 账号级窗口恒在最上");
assert.equal(trae.windows[0].percent, 25, "Trae 账号积分已用 500/2000（当前服务账号 t-2）");
assert.deepEqual(trae.windows[0].detail, { used: 500, limit: 2000, unit: "credits" }, "Trae 账号积分明细");
assert.equal(trae.windows[0].resetsAt, undefined, "Trae 账号积分不重置");
assert.equal(trae.windows[1].label, "10积分包", "Trae 包名 displayDesc 透传");
assert.equal(trae.windows[1].percent, 40, "Trae 包已用 4/10");
assert.equal(trae.windows[1].resetsAt, undefined, "Trae 包到期不作重置时间");
assert.equal(trae.extras.some(e => e.kind === "balance"), false, "Trae 不带余额行");
assert.equal(trae.extras.some(e => e.value.includes("2 个账号")), true, "Trae 多账号池说明");
assert.equal(trae.extras.some(e => e.value.includes("最近到期")), true, "Trae 最近到期说明");
// 真机形状（2026-12-13）：积分包不带 creditsLimit，只有 total/consumed——账号级窗口是唯一的进度条。
const traePlain = normalizeTraePoolStatus({ ok: true, region: "cn", activeAccountId: "t-1", accounts: [{ id: "t-1", credits: { total: 600, consumed: 0, available: 600, packs: [{ displayDesc: "新手礼包", endTimeMs: 1767139200000 }], nearestExpiryMs: 1767139200000 } }] }, api);
assert.equal(traePlain.windows.length, 1, "Trae 无上限积分包 → 只有账号积分窗口");
assert.equal(traePlain.windows[0].percent, 0, "Trae 未使用 → 已用 0%");
assert.equal(traePlain.windows[0].status, "ok", "Trae 0% 已用状态正常");
assert.deepEqual(traePlain.windows[0].detail, { used: 0, limit: 600, unit: "credits" }, "Trae 账号积分明细 0 / 600");
assert.expectFailure(() => normalizeTraePoolStatus({ ok: true, accounts: [{ id: "t-1", credits: { total: 0, consumed: 0, available: 0, packs: [] } }] }, api), "subusage/response", "Trae 总额为 0 无读数即失败（不编造百分比）");
assert.expectFailure(() => normalizeTraePoolStatus({ ok: false }, api), "subusage/response", "Trae 池状态 ok=false 即失败");

assert.summary();
