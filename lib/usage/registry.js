// usage/registry.js —— 订阅用量 provider 注册表（只读数据，无行为）。
//
// 一行 = 一家的身份与取数入口：
//   envName     凭据环境变量名（连接器型为空：登录态来自本机桌面端 / 浏览器登录）
//   kind        "windows"（百分比窗口型）| "balance"（余额型）
//   clientFetch true = 页面代取型：Client 先 fetch 兄弟插件路由，响应体随 RPC sources 交回宿主归一化
//   linkedKind  页面代取型归一化分发键（normalize/linked.js）
//   connector   连接器直读型：usage/service.js 把这家的条目交给 lib/providers/<connector>/ 产出
//
// 新增一家 = 这里加一行 + normalize/ 下一个归一化函数 + fetch.js 一个分支
// + Client PROVIDER_META/PROVIDER_ORDER（+ 必要的 ROUTE_PROVIDER_ALIAS 别名）
// + tests/test-contract.mjs 双端比对自动把关 + 计数断言与 README 表同步。

export const PROVIDERS = {
	// GLM Coding Plan（Z.ai）：套餐窗口；账户余额行按产品决策不展示，也不请求余额端点。
	"zai-coding-cn": {
		label: "GLM Coding Plan", envName: "ZAI_CODING_CN_API_KEY", kind: "windows",
		usageUrl: "https://open.bigmodel.cn/api/monitor/usage/quota/limit?type=1"
	},
	"kimi-coding": {
		label: "Kimi Code Plan", envName: "KIMI_CODING_API_KEY", kind: "windows",
		usageUrl: "https://api.kimi.com/coding/v1/usages",
		planUrl: "https://api.kimi.com/coding/v1/me"
	},
	"minimax-cn": {
		label: "MiniMax M Plan", envName: "MINIMAX_CN_API_KEY", kind: "windows",
		usageUrl: "https://api.minimaxi.com/v1/token_plan/remains"
	},
	// DeepSeek：双源自动判断——本机 deepseekAccount 服务就绪（已登录）走账号余额，
	// 否则回落 API Key（与推理同一把）。noKeyHint 覆盖两种可能，比通用文案更可行动。
	"deepseek": {
		label: "DeepSeek", envName: "DEEPSEEK_API_KEY", kind: "balance",
		usageUrl: "https://api.deepseek.com/user/balance",
		noKeyHint: "本机未检测到已登录的 DeepSeek 账号，也未配置 API Key：在 DSH 的账号与余额页登录，或设置环境变量 DEEPSEEK_API_KEY"
	},
	// MiMo：Token Plan 订阅 id 与本机 llm-pi-ai 路由 id 逐字一致，凭据就是路由的
	// apiKeyEnv（XIAOMI_TOKEN_PLAN_CN_API_KEY，与推理同一把订阅 Key）。
	// 官方 API 按 Key 类型分端点：订阅 Key 走套餐端点，按量 Key 走余额端点（认证失败自动回落）。
	// 响应字段依据社区实测记录（magpie#8464 / cc-switch#2488），已实机验证的部分见卡片读数。
	"xiaomi-token-plan-cn": {
		label: "Xiaomi MIMO Token Plan", envName: "XIAOMI_TOKEN_PLAN_CN_API_KEY", kind: "windows",
		usageUrl: "https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan",
		fallbackBalanceUrl: "https://api.xiaomimimo.com/v1/platform/balance"
	},
	// 豆包（桥接联动）：额度由兄弟插件 dsh-connect-doubao-plus 注册在 DSH 本机 web 服务的路由上
	// （/plugins/*）——由 Client 页面代取响应体、经 RPC sources 交回宿主归一化（normalize/linked.js；
	// 桌面版宿主进程其实也能直连，走页面代取是为了不依赖 webServer 服务、兼容远程/网关部署）。
	// 桥未安装时探测式缺席；无凭据槽、无环境变量。
	// llm 路由 id 为 dsh-connect-doubao-plus（Client ROUTE_PROVIDER_ALIAS 归并到 doubao）。
	"doubao": { label: "豆包", envName: "", kind: "windows", clientFetch: true, linkedKind: "doubao", route: "/plugins/dsh-connect-doubao-plus/quota" },
	// WorkBuddy（桥接联动）：dsh-connect-workbuddy 的 usage 路由（region 缺省 cn），文档含登录态
	// 与选中账号积分；未登录由归一化报 auth（不回落旧数据，掩盖不了「要重新登录」）。
	"workbuddy": { label: "WorkBuddy", envName: "", kind: "windows", clientFetch: true, linkedKind: "workbuddy", route: "/plugins/dsh-connect-workbuddy/usage?region=cn" },
	// Trae（连接器直读）：lib/providers/trae/ 直接读本机 Trae CN 桌面端的登录态（storage.json），
	// 积分/签到/模型目录走连接器——不再依赖桥接插件，也不走页面代取。单账号、仅国内版。
	"trae": { label: "TRAE CN", envName: "", kind: "windows", connector: "trae" }
};

export const IDS = Object.keys(PROVIDERS);
/** 页面代取型 provider：额度在兄弟插件的同源路由上，Client 先 fetch 再随 RPC 交回响应体。 */
export const CLIENT_FETCH_IDS = IDS.filter(id => PROVIDERS[id].clientFetch === true);

/**
 * 模型路由 id → 订阅 id（路由 id 与订阅 id 不同名时归并；Client ROUTE_PROVIDER_ALIAS
 * 必须包含同样条目，test-contract 比对）。当前 5 家订阅 id 与本机路由 id 逐字一致，为空。
 */
export const ROUTE_ALIASES = {};
