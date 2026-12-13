// providers/doubao/chat.js —— 豆包对话路由接管（第二步）。
//
// 装配全部来自上游 MIT 组件：createDoubaoShim（回环 OpenAI 兼容服务 + 豆包方言）→
// createDoubaoAdapter（PiAiAdapter）。单账号裁剪：不传工具模拟开关（默认开）、不接生图/
// 项目归档/统计落盘；模型目录由 discovery 提供（远端菜单 + 静态兜底），启用集合来自设置。
// 不调用 registerConfigurableProviders / registerModelDiscovery：模型进会话选择器、
// 不进 DSH「设置 → 模型」页（用户决定）。

import { createDoubaoShim } from "./upstream/doubao-shim.js";
import { createDoubaoAdapter } from "./upstream/doubao-adapter.js";
import { discoverModels } from "./upstream/doubao-discovery.js";
import { registerChatRoute } from "../../kernel/chat-route.js";

export const DOUBAO_CHAT_ROUTE = "doubao";

export async function createDoubaoChat(options = {}) {
	const announce = () => options.onCatalogChanged?.();
	const shim = createDoubaoShim({
		...(options.resolveCredentials === undefined ? {} : { resolveCredentials: options.resolveCredentials })
	});
	const bundle = createDoubaoAdapter({
		shim,
		// undefined = 从未配置（服务全部）；数组 = 用户勾选（空数组按上游语义服务 0 个）。
		enabledModelIds: options.enabledModelIds,
		modelsProvider: () => discoverModels(),
		onBaseUrlReady: () => { bundle.invalidate(); announce(); }
	});
	// shim 的端口绑定是异步的；适配器要先有 baseUrl 才能发布模型。
	await shim.baseUrl();
	bundle.invalidate();
	return {
		adapter: bundle.adapter,
		baseUrl: () => shim.baseUrlSync(),
		token: () => shim.token(),
		/** 勾选变更：换启用集合 + 广播（选择器实时刷新）。 */
		setEnabledModelIds(ids) { bundle.setEnabledModelIds(ids); announce(); },
		/** 目录同步后：discovery 换了新数组，失效适配器缓存 + 广播。 */
		invalidate() { bundle.invalidate(); announce(); },
		/** 模型测试走 shim 的 OpenAI 兼容端点（与 DSH 真实对话同一条路），返回原始 Response。 */
		probe(request, signal) {
			return fetch(`${shim.baseUrlSync()}/v1/chat/completions`, {
				method: "POST",
				headers: { authorization: `Bearer ${shim.token()}`, "content-type": "application/json", accept: "text/event-stream" },
				body: JSON.stringify({
					model: request.model,
					messages: [{ role: "user", content: "ping" }],
					tools: [],
					max_tokens: 1,
					...(typeof request.reasoningEffort === "string" && request.reasoningEffort ? { reasoning_effort: request.reasoningEffort } : {})
				}),
				...(signal === undefined ? {} : { signal })
			});
		},
		close: () => shim.close()
	};
}

export const registerDoubaoRoute = registerChatRoute;
