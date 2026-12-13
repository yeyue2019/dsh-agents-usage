// kernel/chat-route.js —— 对话路由注册的让位判定（各连接器共用）。
//
// 路由被占（现役桥还在跑，或 listProviders 异常）就跳过注册——同一个 provider id 不能注册两次
// （DUPLICATE_ADAPTER 会炸插件）。让位是「逐家替换」的让位半步：桥卸载并重启后自动接管。
// 注意：registerAdapter 内部用 ctx.effect 执行校验，校验失败不一定在调用点抛出——
// 所以状态要经 connectState.chatReady 下发到界面，而不是只看这里返回 true。

/**
 * @param ctx      带 llm 与 effect 的作用域
 * @param route    要接管的 provider 路由 id
 * @param build    () => ({ adapter, dispose? })，仅在路由空闲时调用
 * @returns true = 已注册；false = 让位（未构建、未注册）
 */
export function registerChatRoute(ctx, route, build) {
	let taken = true;
	try {
		taken = ctx.llm.listProviders().some(provider => provider.id === route);
	} catch {
		taken = true; // 读不到注册表按被占处理：宁可让位，不做重复注册
	}
	if (taken) return false;
	const bundle = build();
	// ctx.effect(fn) 的语义：fn 立即执行，返回值才是卸载回调（双箭头）。
	ctx.effect(() => () => { void bundle.dispose?.(); }, `dsh-agents-usage: chat route ${route}`);
	ctx.llm.registerAdapter([route], bundle.adapter);
	return true;
}
