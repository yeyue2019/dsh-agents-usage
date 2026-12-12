// lib/usage/normalize/shared.js —— provider 归一化共用 API（纯函数，无 DSH 核心包依赖）。
//
// 归一化模块只经 `createWindowApi({ failure })` 造出的窗口 API 与宿主通信，不直引核心包、
// 不共享模块私有状态。数字口径（百分比截断、档位划分、排序、连坐）只在这里定义一处——
// 复刻一份就会出现「Host 说连坐、药丸说正常」这类分叉。

function numeric(v) { return typeof v === "number" && Number.isFinite(v) && v >= 0; }

const RANK = { month: 0, sub: 0, period: 0, week: 1, "7d": 1, day: 2, "5h": 2, rolling: 2 };
/** 周期长度档位（越小越短），只服务展示排序与连坐层级两处。 */
const PERIOD_LEN = { "5h": 1, day: 2, rolling: 2, "7d": 3, week: 3, month: 4, period: 5, sub: 6 };

/**
 * 展示顺序：**短周期在上、长周期在下**（5 小时 → 日 → 周 → 月 → 周期）。
 * 上游下发顺序不固定，不排的话同一界面会在两次刷新之间上下颠倒。排序稳定，同周期保持上游顺序。
 */
export function sortWindowsByPeriod(windows) {
	if (!Array.isArray(windows) || windows.length < 2) return windows;
	const len = w => PERIOD_LEN[w?.kind] ?? 9;
	windows.sort((a, b) => len(a) - len(b));
	return windows;
}

/** 窗口秒数 → 档位；判断不出大小时退回通用 `period`，不从套餐名或百分比反推。 */
export function windowKindFromSeconds(seconds) {
	if (seconds <= 6 * 3600) return "5h";
	if (seconds <= 36 * 3600) return "day";
	if (seconds <= 8 * 86400) return "week";
	if (seconds <= 32 * 86400) return "month";
	return "period";
}

/**
 * 上层窗口用尽 → 下层窗口连坐（递归标红）。
 * 本插件的 provider 都不分池，scope 恒为 "all"；连坐不改写读数——受连累窗口的 percent
 * 仍是它自己的真实读数，渲染必须保留（压成 0 会显示成「100% 已用」）。
 */
export function cascadeRateLimitedRaw(windows) {
	const roots = windows.filter(w => w.status === "rate-limited");
	for (const w of windows) {
		const blockers = roots.filter(root => (RANK[root.kind] ?? 3) < (RANK[w.kind] ?? 3));
		if (blockers.length) {
			if (w.status !== "rate-limited") w.cascade = true;
			w.status = "rate-limited";
			w.detail = { ...w.detail, blockedBy: [...new Set(blockers.map(root => root.kind))] };
		}
	}
	return windows;
}

/** 排序 + 连坐：**所有窗口型 provider 的必经之路**（顺序统一在出口处定）。 */
export function cascadeRateLimited(windows) {
	return cascadeRateLimitedRaw(sortWindowsByPeriod(windows));
}

/**
 * 建一份窗口 API。failure 是调用方的错误工厂（签名与 RemoteError 一致）。
 * numeric 随 API 一并下发：各归一化的数字判定口径与宿主一致。
 */
export function createWindowApi({ failure }) {
	if (typeof failure !== "function") throw new TypeError("createWindowApi 需要 failure 工厂");
	/**
	 * 构造单个窗口行：百分比缺失即抛错（失败好过编造 0%）、<100 截到 99.9、
	 * raw>=100 强制 rate-limited、resetsAt 必须能解析成日期才带上、label 是非空字符串才带上
	 * （桥接窗口带桥自己的可读名，显示时优先于档位名）。
	 */
	function windowRow(kind, raw, resetsAt, status, detail, label) {
		if (!numeric(raw)) throw failure("subusage/response", "用量百分比缺失或无效");
		const percent = raw < 100 ? Math.min(99.9, Math.round(raw * 10) / 10) : Math.round(raw * 10) / 10;
		return {
			kind, percent,
			status: status === "rate-limited" || raw >= 100 ? "rate-limited" : "ok",
			...(typeof resetsAt === "string" && Number.isFinite(Date.parse(resetsAt)) ? { resetsAt: new Date(resetsAt).toISOString() } : {}),
			...(detail && typeof detail === "object" ? { detail } : {}),
			...(typeof label === "string" && label ? { label } : {})
		};
	}
	/** 「窗口 + 附加行」型 provider 的统一返回结构：windows 统一过排序与连坐。 */
	function windowExtrasResult({ windows = [], extras = [], coverage = "complete" } = {}) {
		return { windows: cascadeRateLimited(windows), extras, coverage };
	}
	return { failure, windowRow, windowKindFromSeconds, windowExtrasResult, cascadeRateLimited, sortWindowsByPeriod, numeric };
}
