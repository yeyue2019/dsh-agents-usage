// lib/wire-json.js —— wire 边界净化。
//
// DSH typert 的 isRemoteJsonValue 拒绝嵌套 undefined、NaN/Infinity/-0、符号键、
// 非普通对象与带洞数组——任一处违规整条 RPC 输出作废。所有对外出口统一过这里兜底：
// 递归丢 undefined 属性、-0 归 0、非有限数剔除、符号键与非普通对象值剔除、断循环引用。
//
// 配套纪律：字段缺席就不要写属性（条件展开），wireJson 只是最后防线而不是借口。
export function wireJson(value, ancestors = new Set()) {
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : undefined;
	if (typeof value !== "object" || value === null) return undefined;
	if (ancestors.has(value)) return undefined;
	ancestors.add(value);
	try {
		if (Array.isArray(value)) return value.map(item => wireJson(item, ancestors));
		if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return undefined;
		const out = {};
		for (const key of Object.keys(value)) {
			const v = wireJson(value[key], ancestors);
			if (v !== undefined) out[key] = v;
		}
		return out;
	} finally { ancestors.delete(value); }
}
