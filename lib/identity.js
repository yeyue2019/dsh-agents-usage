// identity.js —— 插件身份（全插件唯一出处）。
// NAME 是 cordis 插件名、Typert 契约包名、客户端模块 id 三处共用的名字；
// SERVICE 是 RPC 服务名（Client 经 ctx.get("remote.agentsUsage") 取到它）。

export const NAME = "dsh-agents-usage";
export const SERVICE = "agentsUsage";
