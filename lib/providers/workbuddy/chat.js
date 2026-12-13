// providers/workbuddy/chat.js —— WorkBuddy 对话路由接管（第二步）。
//
// 装配：上游 MIT 组件（WorkBuddyUpstreamClient + createWorkBuddyShim，回环 OpenAI 兼容服务）
// + **自写适配器**（adapter.js；不搬上游带 Apache-2.0 转引说明的 adapter.ts）。路由 id `workbuddy`
// （与现役桥一致，保住已有会话与默认模型）。不调 registerConfigurableProviders /
// registerModelDiscovery：模型进会话选择器、不进 DSH「设置 → 模型」页（用户决定）。
//
// 单账号：shim 的 store 只是一个 resolve() 门面（我们的凭据层：桌面端 + 封存副本 + 续期）。

import { createWorkBuddyShim } from "./upstream/shim.js";
import { WorkBuddyUpstreamClient } from "./upstream/upstream.js";
import { createWorkBuddyAdapter, WORKBUDDY_PROVIDER } from "./adapter.js";
import { workbuddyCatalogRows } from "./catalog-rows.js";
import { registerChatRoute } from "../../kernel/chat-route.js";

export const WORKBUDDY_CHAT_ROUTE = WORKBUDDY_PROVIDER;

export async function createWorkBuddyChat(options = {}) {
	const log = options.log ?? (() => { });
	const client = options.client ?? new WorkBuddyUpstreamClient((message, detail) => log(message, detail), {}, {});
	const refresh = credential => client.refreshToken(credential);
	// 上游模型行（shim 的 /v1/models 与 wire 解析用）与展示行（适配器用）同源。
	let upstreamModels = [];
	// 启动即有模型：先用设置里存下的目录行（上次同步的结果），不必等后台同步成功——
	// 否则注册后到同步完成之间（以及同步失败时）会话选择器里一个 WorkBuddy 模型都没有。
	let rows = (Array.isArray(options.initialRows) ? options.initialRows : [])
		.filter(row => row && typeof row === "object" && typeof row.id === "string" && row.id);
	/** undefined = 从未配置（服务全部）；数组 = 用户勾选。 */
	let enabledIds = options.enabledModelIds;
	const visible = () => (enabledIds === undefined ? rows : rows.filter(row => enabledIds.includes(row.id)));

	const shim = createWorkBuddyShim({
		store: { resolve: () => options.store.resolve({ refresh }) },
		client: { chatStream: (credential, bodyJson, signal, sessionConversationId) => client.chatStream(credential, bodyJson, signal, sessionConversationId) },
		catalog: { current: () => upstreamModels },
		logger: { warn: (message, detail) => log(message, detail), error: (message, detail) => log(message, detail) }
	});
	await shim.ready;
	const bundle = createWorkBuddyAdapter({ shim, rows: visible(), ...(options.resolveAttachments === undefined ? {} : { resolveAttachments: options.resolveAttachments }) });
	const changed = () => options.onCatalogChanged?.();
	return {
		adapter: bundle.adapter,
		client,
		baseUrl: () => shim.baseUrl(),
		token: () => shim.token(),
		/** 模型测试走上游 probeChat（与真实对话同一套请求头）。 */
		probe: (request, signal) => client.probeChat(request.credential, JSON.stringify(request.body), signal),
		/** 目录同步后：换上游行 + 展示行 + 适配器失效 + 广播。 */
		applyModels(models) {
			upstreamModels = Array.isArray(models) ? models : [];
			rows = workbuddyCatalogRows(upstreamModels);
			bundle.setRows(visible());
			changed();
		},
		/** 勾选变更：过滤适配器目录 + 广播（选择器实时刷新）。 */
		setEnabledModelIds(ids) {
			enabledIds = Array.isArray(ids) ? ids : undefined;
			bundle.setRows(visible());
			changed();
		},
		close: () => shim.close()
	};
}

export const registerWorkBuddyRoute = registerChatRoute;
