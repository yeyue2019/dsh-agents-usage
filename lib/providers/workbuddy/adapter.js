// providers/workbuddy/adapter.js —— WorkBuddy 的 DSH 模型适配器（自写，纯 MIT）。
//
// 只用 DSH 官方扩展点：`@deepseek-ai/dsh-llm-pi-ai` 的 PiAiAdapter + pi-ai 的 createProvider /
// openAICompletionsApi。**不搬**上游 dsh-connect-workbuddy 的 `adapter.ts`（其文件头登记了对
// dsh-codex-connect（Apache-2.0）的间接参照；项目要求纯 MIT）。
//
// 档位口径（按 DSH 0.3.0 的 PiAiAdapter 语义）：
//   - 模型行 `reasoning: false` ⇒ 只支持 off；路由默认档（high）接不上，所以适配器把
//     「没指名档位」的请求归一成 off，并在 resolveModel/prepareCall 里只通告 off（不带 defaultEffort）。
//   - 支持思考的模型：可选档位 = 上游声明的档位（未声明的映射为 null = 不提供）；off 一律提供
//     （上游对个别模型拒绝字面 off 时，shim 会把它删掉，效果是「不思考」——语义一致）。
//   - 每模型的默认档 = 上游声明的 defaultEffort，否则路由默认 high；不支持时退回该模型第一个可选档。
// 不猜：上游没声明的档位不提供；上游没给上下文就用安全兜底值（路由级，避免整条路由因缺字段失效）。

import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";

export const WORKBUDDY_PROVIDER = "workbuddy";
/** 路由默认思考档（上游实测：不发 reasoning_effort 时上游零思考，所以默认要给一个档）。 */
export const WORKBUDDY_ROUTE_DEFAULT_EFFORT = "high";
/** 流式空闲看门狗（与上游适配器同值：5 分钟无字节才算挂）。 */
export const WORKBUDDY_STREAM_IDLE_TIMEOUT_MS = 300_000;
/** 上游没给上下文时的安全兜底（与上游目录兜底同值）。 */
export const WORKBUDDY_FALLBACK_CONTEXT_WINDOW = 200_000;
const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];

const capable = row => row?.reasoningSupported === true || (Array.isArray(row?.efforts) && row.efforts.length > 0);

/** 该模型可选的档位（与 DSH 0.3.0 getSupportedThinkingLevels 的结果一致：off 恒在，其余按声明）。 */
export function supportedLevelsOf(row) {
	if (!capable(row)) return ["off"];
	return ["off", ...LEVELS.filter(level => row.efforts.includes(level))];
}

/** 展示行 → pi-ai 模型行。 */
export function toPiModel(row, baseUrl) {
	const isCapable = capable(row);
	const thinkingLevelMap = { off: "off" };
	for (const level of LEVELS) thinkingLevelMap[level] = Array.isArray(row.efforts) && row.efforts.includes(level) ? level : null;
	return {
		id: row.id,
		name: typeof row.name === "string" && row.name ? row.name : row.id,
		api: "openai-completions",
		provider: WORKBUDDY_PROVIDER,
		baseUrl,
		input: row.multimodal === true ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: isCapable,
		...(isCapable ? { thinkingLevelMap } : {}),
		contextWindow: typeof row.contextWindow === "number" && row.contextWindow > 0 ? row.contextWindow : WORKBUDDY_FALLBACK_CONTEXT_WINDOW,
		...(typeof row.maxOutputTokens === "number" && row.maxOutputTokens > 0 ? { maxTokens: row.maxOutputTokens } : {}),
		compat: { supportsReasoningEffort: isCapable }
	};
}

/** 请求里最终生效的档位：显式请求原样（不支持时交给宿主如实拒绝）；隐式默认按模型归一。 */
export function normalizeEffort(row, requested) {
	const supported = supportedLevelsOf(row);
	const effective = requested ?? WORKBUDDY_ROUTE_DEFAULT_EFFORT;
	if (supported.includes(effective)) return effective;
	if (requested !== undefined) return requested;
	const declared = row?.defaultEffort;
	if (typeof declared === "string" && supported.includes(declared)) return declared;
	// 上游没声明默认档：不替用户选档，退回 off（不发 reasoning_effort）。
	return "off";
}

const levelName = level => (level === "off" ? "Off" : `${level.charAt(0).toUpperCase()}${level.slice(1)}`);

export class WorkBuddyAdapter extends PiAiAdapter {
	constructor(config, rowsOf) {
		super(config);
		this.rowsOf = rowsOf;
	}

	/** 通告给宿主的档位信息：只列可选档；默认档 = 上游声明，否则路由默认（不支持则不带）。 */
	patch(info, row) {
		if (!info || typeof info !== "object" || row === undefined) return info;
		const supported = supportedLevelsOf(row);
		const declared = row.defaultEffort;
		const defaultEffort = typeof declared === "string" && supported.includes(declared) ? declared
			: supported.includes(WORKBUDDY_ROUTE_DEFAULT_EFFORT) ? WORKBUDDY_ROUTE_DEFAULT_EFFORT : undefined;
		return { ...info, reasoning: { efforts: supported.map(level => ({ id: level, name: levelName(level) })), ...(defaultEffort === undefined ? {} : { defaultEffort }) } };
	}

	normalize(options, row) {
		if (row === undefined || options === null || typeof options !== "object") return options;
		return { ...options, reasoningEffort: normalizeEffort(row, options.reasoningEffort) };
	}

	async resolveModel(provider, model, signal) {
		return this.patch(await super.resolveModel(provider, model, signal), this.rowsOf().find(row => row.id === model));
	}

	async prepareCall(provider, model, signal) {
		const row = this.rowsOf().find(entry => entry.id === model);
		const call = await super.prepareCall(provider, model, signal);
		return { ...call, model: this.patch(call.model, row), stream: options => super.stream(this.normalize(options, row)) };
	}

	stream(options) {
		const row = this.rowsOf().find(entry => entry.id === options?.model);
		return super.stream(this.normalize(options, row));
	}
}

/**
 * @param options { shim, rows, resolveAttachments? }
 * @returns {{ adapter, invalidate(), setRows(rows) }}
 */
export function createWorkBuddyAdapter(options) {
	let rows = Array.isArray(options.rows) ? options.rows : [];
	const baseUrl = `${options.shim.baseUrl()}/v1`;
	const buildProvider = () => createProvider({
		id: WORKBUDDY_PROVIDER,
		name: "WorkBuddy",
		// 进程内回环 secret：真实令牌不交给 pi-ai（shim 自己从凭据层解析）。
		auth: { apiKey: { name: "WorkBuddy loopback secret", async resolve() { return { auth: { apiKey: options.shim.token() }, source: "WorkBuddy loopback" }; } } },
		models: rows.map(row => toPiModel(row, baseUrl)),
		api: openAICompletionsApi()
	});
	const profile = {
		piProvider: buildProvider(),
		displayName: "WorkBuddy",
		modelErrors: new Map(),
		configuredMaxTokens: new Map(rows.filter(row => typeof row.maxOutputTokens === "number" && row.maxOutputTokens > 0).map(row => [row.id, row.maxOutputTokens])),
		reasoning: WORKBUDDY_ROUTE_DEFAULT_EFFORT,
		// DSH 0.3.0 的流式看门狗要求正的有限值（缺了会在发请求前就抛错——真机冒烟抓到的）。
		streamIdleTimeoutMs: WORKBUDDY_STREAM_IDLE_TIMEOUT_MS
	};
	let profiles = new Map([[WORKBUDDY_PROVIDER, profile]]);
	const adapter = new WorkBuddyAdapter({
		profiles: () => profiles,
		resolveApiKey: async () => options.shim.token(),
		...(options.resolveAttachments === undefined ? {} : { resolveAttachments: options.resolveAttachments })
	}, () => rows);
	return {
		adapter,
		/** profiles 换引用：下一次读取重建（目录/勾选变更后调用）。 */
		invalidate() { profiles = new Map([[WORKBUDDY_PROVIDER, profile]]); },
		setRows(next) {
			rows = Array.isArray(next) ? next : [];
			profile.piProvider = buildProvider();
			profile.configuredMaxTokens = new Map(rows.filter(row => typeof row.maxOutputTokens === "number" && row.maxOutputTokens > 0).map(row => [row.id, row.maxOutputTokens]));
			this.invalidate();
		}
	};
}
