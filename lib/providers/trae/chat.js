// providers/trae/chat.js —— Trae 对话路由接管（第二步）。
//
// 装配全部来自上游 MIT 组件（solo 上游客户端 → solo-bridge SSE 转 OpenAI 块 → 回环 shim
// → createTraeAdapter），这里只做三件事：把它们接到单账号登录态上、把目录同步的新模型
// 灌回适配器（wire 表与 adapter profiles 一起失效重建）、以及路由被占时的让位判定——
// 现役桥还在（listProviders 已有 connect-trae-models）就跳过注册，卸桥重启后自动接管。
// 不调用 registerConfigurableProviders / registerModelDiscovery：模型照常进会话选择器，
// 但不出现在 DSH「设置 → 模型」页（用户决定）。

import { TraeSoloUpstreamClient } from "./upstream/solo.js";
import { TraeSoloBridge, wireTargetsOf } from "./upstream/solo-bridge.js";
import { TraeDelegatingUpstreamClient } from "./upstream/delegating-upstream.js";
import { createTraeShim } from "./upstream/shim.js";
import { createTraeAdapter } from "./upstream/adapter.js";
import { TraeCatalog } from "./upstream/catalog.js";

export const TRAE_CHAT_ROUTE = "connect-trae-models";

export async function createTraeChat(options = {}) {
	const log = options.log ?? (() => {});
	// 静态兜底目录起步（只有 id/名称/上下文）；注册后立刻后台同步一次，把真实行补上。
	const catalog = new TraeCatalog("cn");
	let wire = wireTargetsOf(catalog.current());
	const wireResolver = id => wire.byId.get(id) ?? wire.byName.get(String(id).trim().toLowerCase());
	const solo = new TraeSoloUpstreamClient({ credential: options.credential, identity: options.identity, log });
	const bridge = new TraeSoloBridge(solo, catalog, wireResolver, (message, detail) => log(message, detail));
	const shim = createTraeShim({
		catalog,
		routes: [{ label: "solo", client: new TraeDelegatingUpstreamClient(bridge) }],
		logger: { warn: (message, detail) => log(message, detail) }
	});
	// shim 的端口监听是异步的；适配器装配要读 baseUrl，必须先等 listening。
	await shim.ready;
	const bundle = createTraeAdapter({
		provider: TRAE_CHAT_ROUTE,
		displayName: options.displayName ?? "Trae",
		catalog,
		shim,
		log
	});
	return {
		adapter: bundle.adapter,
		/** 模型测试直接走对话桥（返回标准 Response，probe 读 .text()）。 */
		chatStream: (bodyJson, signal) => bridge.chatStream(bodyJson, signal),
		baseUrl: () => shim.baseUrl(),
		token: () => shim.token(),
		/** 目录同步成功后调用：换行 + wire 表重建 + 适配器 profiles 失效（下次读取重建）。 */
		applyModels(models) {
			catalog.set(models);
			wire = wireTargetsOf(models);
			bundle.invalidate();
		},
		close: () => shim.close()
	};
}

/**
 * 路由让位判定 + 注册。返回 true 表示完成接管，false 表示现役桥在场、本次让位。
 * listProviders 异常按「被占」处理：宁可让位，不做重复注册（DUPLICATE_ADAPTER 会炸插件）。
 */
export function registerTraeRoute(ctx, route, buildAdapter) {
	let owned = true;
	try {
		owned = ctx.llm.listProviders().some(provider => provider.id === route);
	} catch {
		owned = true;
	}
	if (owned) return false;
	const bundle = buildAdapter();
	ctx.effect(() => () => { void bundle.dispose?.(); }, `dsh-agents-usage: trae chat route ${route}`);
	ctx.llm.registerAdapter([route], bundle.adapter);
	return true;
}
