// dsh-agents-usage —— 插件入口（Host 侧）：只做装配。
//
// 职责按文件拆分（出问题只改一处）：
//   identity.js / version.js          插件身份与版本
//   kernel/failure.js                 失败语义（用量服务与连接器共用）
//   usage/registry.js                 订阅用量 provider 注册表
//   usage/settings.js                 设置形状与落盘
//   usage/fetch.js                    取数（凭据解析 → 请求 → 归一化 → 条目）
//   usage/linked-entry.js             页面代取型 provider 的条目构造
//   usage/normalize/*.js              归一化纯函数（窗口行 / 连坐 / 排序只在这里定义）
//   usage/codec.js                    RPC 契约
//   usage/service.js                  服务：缓存、refresh、save
//   wire-json.js                      wire 边界净化
//
// 设计约定见 AGENTS.md：wire lossless、不猜、失败带语义、归一化纯函数化。

import { NAME as name, SERVICE } from "./identity.js";
import { agentsUsageRemote } from "./usage/codec.js";
import { AgentsUsageService } from "./usage/service.js";
import { PROVIDERS, IDS, ROUTE_ALIASES, CLIENT_FETCH_IDS } from "./usage/registry.js";
import { parseSettings, settingsRevision, CONFIG_PATH, CHAT_STATUS_PATH } from "./usage/settings.js";
import { fetchJson, withTimeout } from "./usage/fetch.js";
import { windowApi } from "./usage/normalize/api.js";
import { wireJson } from "./wire-json.js";

/** llm 服务用于检测本机已注册的模型路由（设置页「已接入」标记）。 */
const inject = ["llm"];

function registerRemotes(ctx) {
	ctx.inject(["typert"], scope => {
		scope.effect(() => scope.typert.register({
			package: name, face: "host", schemas: [], model: { services: [], events: [], objects: [] },
			invocations: agentsUsageRemote.descriptors
		}));
	});
}

function apply(ctx) {
	registerRemotes(ctx);
	ctx.plugin(AgentsUsageService, {});
	ctx.logger?.info?.(`${name}: providers ${IDS.join(" / ")} usage service ready`);
}

// 导出面：apply/inject/name 是 cordis 插件契约；agentsUsageRemote 已在上面 import；
// 其余供测试、双端契约比对与只读复用（不暴露实例内部状态）。
export {
	apply, inject, name, SERVICE, agentsUsageRemote,
	PROVIDERS, IDS, ROUTE_ALIASES, CLIENT_FETCH_IDS, CONFIG_PATH, CHAT_STATUS_PATH,
	parseSettings, settingsRevision, AgentsUsageService,
	wireJson, fetchJson, withTimeout, windowApi
};
export default { name, inject, apply };
