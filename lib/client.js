// dsh-agents-usage —— 订阅用量显示（Client 侧）
//
// 两块 UI：
//   1. 用量药丸（conversation.input.right 槽，紧邻模型选择器）：按当前选中模型的 provider
//      显示对应模型商的额度，成功显余量、失败显原因；点开看窗口明细与余额。
//   2. 设置页（settings.section 槽）：服务商状态卡片列表；凭据只来自环境变量，
//      没有手动 Key 输入；每家一个显示开关。
//   3. 「服务商接入」设置菜单（第二个 section：agents-connect）：tab 切换服务商，每个 tab
//      纵向三块（登录 / 积分和签到 / 模型配置）。栏目本体在分块 client.connect.js 里，由入口按需加载。
//
// 入口保持很薄：只放同步必需的部分（词典、契约、RPC、共享 store、视图套件）；较重的界面放分块
// （文件命名为 client.<name>.js，用 require.async 取回——见下文「客户端分块」）。
//
// Remote 契约与 Host 的 lib/usage/codec.js 对齐（dsh-agents-usage#AgentsUsageResult / Settings /
// Query），两端 descriptors 逐字段镜像，由 tests/test-contract.mjs 比对。

window.__ModuleLoader__.load({
	id: "dsh-agents-usage",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const react = require("react");
		const h = react.createElement;

		const name = "dsh-agents-usage";
		const NS = "dsh-agents-usage";

		// ── 词典 ────────────────────────────────────────────────────────────────
		const zh = {
			nav: "订阅用量",
			successCount: "{ok}/{total} 家数据获取成功",
			refreshAll: "刷新全部",
			refreshNow: "立即刷新",
			updated: "更新于 {time}",
			remainingSuffix: "剩余",
			usedOf: "已用 {used} / 总计 {limit} {unit}",
			cascadeNote: "受连累（剩余 {left}%）",
			unlimited: "无上限",
			resetAt: "重置于 {time}",
			expired: "已到期",
			inMinutes: "还有 {n} 分钟",
			inHours: "还有 {n} 小时",
			inDays: "还有 {n} 天",
			noKey: "未配置 Key",
			noKeyHint: "设置环境变量 {env}，或在 DSH 对应提供商配置里保存 Key 后自动接入",
			errorTitle: "读取失败",
			statusOk: "额度充足",
			statusLow: "额度偏少",
			statusUsed: "额度已用尽",
			staleNote: "显示上次成功数据（{time}），刷新失败：{reason}",
			balance: "余额",
			loading: "读取中…",
			showProvider: "显示 {name}",
			refreshFailed: "刷新失败：{reason}",
			saveFailed: "保存失败：{reason}",
			w5h: "5 小时", wday: "每日", w7d: "7 天", wweek: "每周", wmonth: "每月",
			wsub: "订阅周期", wperiod: "周期", wrolling: "滚动",
			// ── 服务商接入栏目（client.connect.js 分块用；词典必须在入口同步注册）──
			connectNav: "服务商",
			providerWorkbuddy: "WorkBuddy", providerTrae: "TRAE CN", providerDoubao: "豆包",
			loginTitle: "登录",
			loginByBridge: "已接入：登录态由桥接插件 {bridge} 提供",
			loginNeeded: "桥接插件 {bridge} 已安装，但账号未登录：{reason}",
			loginError: "登录态读取失败：{reason}",
			loginBridgeMissing: "未检测到桥接插件 {bridge}",
			loginPending: "直接接入完成后，这里提供登录与登出。",
			quotaTitle: "积分和签到",
			checkin: "签到",
			checkinPending: "签到功能随直接接入一起提供",
			refreshCredits: "刷新积分",
			quotaMissing: "未读取到额度",
			staleShort: "显示上次成功数据，刷新失败：{reason}",
			modelsTitle: "模型配置",
			syncModels: "同步模型",
			modelsPendingShort: "模型同步随直接接入一起提供",
			colEnabled: "启用", colModel: "模型", colRate: "倍率", colContext: "上下文", colOutput: "最大输出", colEffort: "思考档位",
			modelsPending: "等待直接接入：同步后在这里显示 {name} 的全部可用模型",
			modelsNote: "模型仍可在会话的模型选择器里选用；改造后不再出现在 DSH 的「模型」设置页。",
			// ── Trae 连接器（第一个真实接入的服务商）──
			loginScan: "扫码登录", loginScanPending: "拉起浏览器扫码（最长约 5 分钟）…",
			rescan: "重新检测",
			loginSignedIn: "已登录{account}{source}{expired}",
			loginAccountPrefix: " · ",
			loginSourceDesktop: "（桌面端登录）",
			loginSourceCli: "（CLI 登录）",
			loginExpired: "，令牌已过期，将在下次使用时自动续期",
			loginSignedOut: "未检测到本机 Trae CN 登录：登录 Trae CN 桌面端后点「重新检测」",
			loginSignedOutDoubao: "未检测到豆包登录：点「扫码登录」",
			loginSignedOutWorkbuddy: "未检测到 WorkBuddy 登录：登录 WorkBuddy 桌面端后点「重新检测」，或点「OAuth 登录」",
			loginEncryptedWorkbuddy: "WorkBuddy 桌面端的登录文件是加密的，但没取到解密密钥：请确认桌面端已安装并登录",
			loginWrongRegion: "WorkBuddy 凭据属于国际版，本插件只接入国内版",
			loginSourceOauth: "（OAuth 登录）", loginOAuth: "OAuth 登录", logout: "退出登录",
			oauthPending: "已在浏览器打开授权页，请在页面完成登录；没弹出的话点此打开：",
			oauthTimeout: "等待授权超时，请重新点「OAuth 登录」",
			ctxOutputLine: "输出 {o}", testNeedsChatWorkbuddy: "WorkBuddy 对话路由尚未接入（第二步）：接入后可用",
			checkinSigned: "已领取",
			checkinReward: "签到 +{n}",
			checkinDone: "今日已签到{deviceNote}",
			checkinDeviceNote: "（按设备每天一次）",
			checkinFailed: "签到失败：{reason}",
			modelsEmpty: "尚未同步模型：点「同步模型」拉取 {name} 当前可用的全部模型",
			modelsSyncedAt: "同步于 {time}",
			modelsDraftHint: "勾选改动需点「保存」才生效；启用集合将在模型接入会话调用时生效",
			modelsSaved: "已保存（{n} 个启用）",
			actionFailed: "{label}失败：{reason}",
			chatRouteTitle: "对话路由",
			chatRoutePending: "注册中…（重启 DSH 后生效；若会话里仍看不到模型，把 ~/.dsh/dsh-agents-usage.chat.json 发给我）",
			chatRouteYielded: "路由被现役桥接插件占用，本次让位：卸载对应桥并重启 DSH 后自动接管",
			chatRouteFailed: "注册失败：{reason}",
			imgBadge: "图片", reasonBadge: "推理", thinkingLabel: "思考强度",
			testModels: "测试", testModelsHint: "只测试已经勾选的模型（逐个发真实最小请求）", testOne: "测试", testNeedsChat: "对话路由尚未接管：卸载对应桥接插件并重启后可用", testNeedsChatDoubao: "豆包对话路由尚未接入（第二步）：接入后可用",
			vAvailable: "可用", vGated: "套餐不覆盖", vUnsupported: "上游不提供", vRateLimited: "被限流", vAuth: "凭据被拒", vUnknown: "本次未测出", vTesting: "测试中…",
			effortLow: "轻", effortMedium: "中", effortMid: "中", effortHigh: "高", effortXhigh: "极高", effortMax: "Max",
			ctxDefaultLine: "上下文 默认 {d}", ctxMaxLine: "上下文 默认 {d} · 最大 {m}", ctxToggle: "更大上下文", ctxToggleTitle: "开启后上下文窗口扩展至 {m}，适用于复杂任务", modelsAutoNote: "勾选即时生效"
		};
		const en = {
			nav: "Usage",
			successCount: "{ok}/{total} providers up to date",
			refreshAll: "Refresh all",
			refreshNow: "Refresh now",
			updated: "Updated {time}",
			remainingSuffix: "left",
			usedOf: "Used {used} / of {limit} {unit}",
			cascadeNote: "Cascade limited ({left}% left)",
			unlimited: "Unlimited",
			resetAt: "Resets {time}",
			expired: "Expired",
			inMinutes: "{n} min left",
			inHours: "{n} h left",
			inDays: "{n} d left",
			noKey: "No API key",
			noKeyHint: "Set environment variable {env} (or save the key in the provider's own settings) to enable",
			errorTitle: "Read failed",
			statusOk: "Quota healthy",
			statusLow: "Quota running low",
			statusUsed: "Quota exhausted",
			staleNote: "Showing last good read ({time}); refresh failed: {reason}",
			balance: "Balance",
			loading: "Loading…",
			showProvider: "Show {name}",
			refreshFailed: "Refresh failed: {reason}",
			saveFailed: "Save failed: {reason}",
			w5h: "5 hours", wday: "Daily", w7d: "7 days", wweek: "Weekly", wmonth: "Monthly",
			wsub: "Billing period", wperiod: "Period", wrolling: "Rolling",
			// ── Provider access section (used by the client.connect.js chunk; registered here because the
			//    dictionary must exist synchronously when the entry applies) ──
			connectNav: "Providers",
			providerWorkbuddy: "WorkBuddy", providerTrae: "TRAE CN", providerDoubao: "Doubao",
			loginTitle: "Sign-in",
			loginByBridge: "Connected: sign-in state comes from bridge plugin {bridge}",
			loginNeeded: "Bridge plugin {bridge} is installed, but the account is signed out: {reason}",
			loginError: "Could not read sign-in state: {reason}",
			loginBridgeMissing: "Bridge plugin {bridge} not detected",
			loginPending: "Sign-in and sign-out controls arrive with direct integration.",
			quotaTitle: "Credits & check-in",
			checkin: "Check in",
			checkinPending: "Check-in arrives with direct integration",
			refreshCredits: "Refresh credits",
			quotaMissing: "No credit reading yet",
			staleShort: "Showing last good read; refresh failed: {reason}",
			modelsTitle: "Models",
			syncModels: "Sync models",
			modelsPendingShort: "Model sync arrives with direct integration",
			colEnabled: "On", colModel: "Model", colRate: "Rate", colContext: "Context", colOutput: "Max output", colEffort: "Reasoning",
			modelsPending: "Waiting for direct integration: synced models from {name} will be listed here",
			modelsNote: "Models stay available in the conversation model picker; they will no longer appear in DSH's Models settings page.",
			// ── Trae connector (first real provider) ──
			loginScan: "Scan to sign in", loginScanPending: "Opening the browser for QR sign-in (up to ~5 minutes)…",
			rescan: "Re-scan",
			loginSignedIn: "Signed in{account}{source}{expired}",
			loginAccountPrefix: " · ",
			loginSourceDesktop: " (desktop sign-in)",
			loginSourceCli: " (CLI sign-in)",
			loginExpired: "; token expired, renews automatically on next use",
			loginSignedOut: "No local Trae CN sign-in found: sign in on the Trae CN desktop app, then press Re-scan",
			loginSignedOutDoubao: "No Doubao sign-in found: press Scan to sign in",
			loginSignedOutWorkbuddy: "No WorkBuddy sign-in found: sign in on the WorkBuddy desktop app and press Re-scan, or press OAuth sign-in",
			loginEncryptedWorkbuddy: "The WorkBuddy desktop sign-in file is encrypted and its key could not be read: make sure the desktop app is installed and signed in",
			loginWrongRegion: "This WorkBuddy credential belongs to the international edition; only the domestic edition is supported",
			loginSourceOauth: " (OAuth sign-in)", loginOAuth: "OAuth sign-in", logout: "Sign out",
			oauthPending: "The authorization page opened in your browser; finish signing in there. Not shown? Open it here: ",
			oauthTimeout: "Timed out waiting for authorization; press OAuth sign-in again",
			ctxOutputLine: "Output {o}", testNeedsChatWorkbuddy: "WorkBuddy chat route not integrated yet (step 2)",
			checkinSigned: "Claimed",
			checkinReward: "Check in +{n}",
			checkinDone: "Checked in today{deviceNote}",
			checkinDeviceNote: " (once per device per day)",
			checkinFailed: "Check-in failed: {reason}",
			modelsEmpty: "No models synced yet: press Sync models to fetch everything {name} currently offers",
			modelsSyncedAt: "Synced {time}",
			modelsDraftHint: "Checkbox edits need Save; the enablement set takes effect once models are wired into conversations",
			modelsSaved: "Saved ({n} enabled)",
			actionFailed: "{label} failed: {reason}",
			chatRouteTitle: "Chat route",
			chatRoutePending: "registering… (takes effect after restarting DSH; if models still don't show up in a chat, send me ~/.dsh/dsh-agents-usage.chat.json)",
			chatRouteYielded: "the route is held by the installed bridge plugin; it takes over after the bridge is removed and DSH restarts",
			chatRouteFailed: "registration failed: {reason}",
			imgBadge: "Vision", reasonBadge: "Reasoning", thinkingLabel: "Thinking",
			testModels: "Test", testModelsHint: "Tests only the checked models (one real minimal request each)", testOne: "Test", testNeedsChat: "Chat route not taken over yet: uninstall the bridge plugin and restart",
			vAvailable: "Available", vGated: "Plan gated", vUnsupported: "Not served", vRateLimited: "Rate limited", vAuth: "Auth rejected", vUnknown: "Inconclusive", vTesting: "Testing…",
			effortLow: "Light", effortMedium: "Medium", effortMid: "Medium", effortHigh: "High", effortXhigh: "Ultra", effortMax: "Max",
			ctxDefaultLine: "Context {d}", ctxMaxLine: "Context {d} · Max {m}", ctxToggle: "Bigger context", ctxToggleTitle: "Extends the context window to {m} for complex tasks", modelsAutoNote: "Toggles apply immediately"
		};

		// ── provider 元数据（与 Host PROVIDERS 表同步，test-contract 比对）────────
		const PROVIDER_ORDER = ["zai-coding-cn", "kimi-coding", "minimax-cn", "deepseek", "xiaomi-token-plan-cn", "doubao", "workbuddy", "trae"];
		const PROVIDER_META = {
			"zai-coding-cn": { label: "GLM Coding Plan", short: "GLM", envName: "ZAI_CODING_CN_API_KEY" },
			"kimi-coding": { label: "Kimi Code Plan", short: "Kimi", envName: "KIMI_CODING_API_KEY" },
			"minimax-cn": { label: "MiniMax M Plan", short: "MiniMax", envName: "MINIMAX_CN_API_KEY" },
			"deepseek": { label: "DeepSeek", short: "DeepSeek", envName: "DEEPSEEK_API_KEY" },
			"xiaomi-token-plan-cn": { label: "Xiaomi MIMO Token Plan", short: "MiMo", envName: "XIAOMI_TOKEN_PLAN_CN_API_KEY" },
			"doubao": { label: "豆包", short: "豆包", envName: "" },
			"workbuddy": { label: "WorkBuddy", short: "WB", envName: "" },
			"trae": { label: "TRAE CN", short: "TRAE", envName: "" }
		};
		/** 页面代取路由（与 Host PROVIDERS[id].route 同步，test-contract 比对）：
		 *  这些额度挂在兄弟插件注册到 DSH 本机 web 服务的路由上（/plugins/*）。桌面版宿主进程
		 *  其实也能直连；走页面代取是为了不依赖 webServer 服务、对远程/网关部署同样成立 ——
		 *  由 Client 先 fetch 响应体，再随 refresh 的 sources 交回宿主归一化。
		 *  Trae 已改为连接器直读（lib/providers/trae/），不再页面代取。 */
		const CLIENT_FETCH_ROUTES = {};
		/** 代取限频（毫秒）：探测型路由（逐账号探测上游）在上次成功代取后的窗口内轮询跳过（宿主原样回放上次读数）；force 刷新不受限。
		 *  当前表为空——Trae 退出页面代取后没有探测型路由；机制保留给将来的连接器路由。 */
		const ROUTE_MIN_INTERVAL_MS = {};
		/** 限频按路径（不含查询串）匹配：代取路由带 ?region=cn 这类查询串，拿整串查表会落空、限频静默失效。 */
		function routeMinInterval(route) {
			return ROUTE_MIN_INTERVAL_MS[String(route).split("?")[0]] ?? 0;
		}
		/** 药丸路由归并：模型路由 id → 订阅 id。identity 之外只收常见别名，新增须与 Host 对齐。 */
		const ROUTE_PROVIDER_ALIAS = {
			"zai": "zai-coding-cn", "zai-coding": "zai-coding-cn", "zai-coding-cn": "zai-coding-cn",
			"kimi": "kimi-coding", "kimi-coding": "kimi-coding",
			"minimax": "minimax-cn", "minimax-cn": "minimax-cn",
			"deepseek": "deepseek", "deepseek-api": "deepseek", "deepseek api": "deepseek",
			"xiaomi-token-plan-cn": "xiaomi-token-plan-cn",
			"mimo": "xiaomi-token-plan-cn", "xiaomi-mimo": "xiaomi-token-plan-cn", "mimo-open": "xiaomi-token-plan-cn",
			"doubao": "doubao", "dsh-connect-doubao-plus": "doubao",
			"workbuddy": "workbuddy",
			// Trae 国内池的路由 id（connect-trae-models）；国际池 connect-trae-models-global 不别名——
			// 别过去会显示 cn 区域的额度，错区域比不显示更糟。
			"trae": "trae", "connect-trae-models": "trae"
		};

		// ── Remote 契约（与 Host descriptors 逐字段镜像）────────────────────────
		const invalid = (message) => new TypeError(message);
		const IDS = PROVIDER_ORDER;
	function parseQuery(value) {
		if (value === undefined || value === null) return { providerIds: [], unknown: [], force: false, sources: [], defaultQuery: true };
		if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray(value.providerIds) || typeof value.force !== "boolean") throw invalid("Invalid refresh request");
		const requested = [...new Set(value.providerIds)].filter(id => typeof id === "string");
		const known = id => IDS.includes(id);
		let sources = [];
		if (value.sources !== undefined) {
			if (!Array.isArray(value.sources) || value.sources.length > 6) throw invalid("Invalid sources");
			sources = value.sources.map(row => {
				if (!row || typeof row !== "object" || !Object.hasOwn(CLIENT_FETCH_ROUTES, row.providerId) || typeof row.ok !== "boolean" || !Number.isFinite(row.status)) throw invalid("Invalid source row");
				if (row.body !== null && (typeof row.body !== "object" || Array.isArray(row.body))) throw invalid("Invalid source body");
				return { providerId: row.providerId, ok: row.ok, status: row.status, body: row.body ?? null };
			});
		}
		return { providerIds: requested.filter(known), unknown: requested.filter(id => !known(id)), force: value.force, sources, defaultQuery: false };
	}
		function parseSettings(value) {
			if (value === undefined || value === null) return { visibility: { providers: {} }, connect: {} };
			if (typeof value !== "object" || Array.isArray(value)) throw invalid("Invalid dsh-agents-usage settings");
			const s = { visibility: { providers: {} }, connect: {} };
			const providers = value.visibility?.providers;
			if (providers && typeof providers === "object" && !Array.isArray(providers)) {
				for (const id of IDS) if (typeof providers[id] === "boolean") s.visibility.providers[id] = providers[id];
			}
			// connect 段按服务商白名单透传（save 补丁不写它，但双 parse 幂等要求认得它）。
			const parsePanel = (panel, withContextMax) => {
				if (!panel || typeof panel !== "object" || Array.isArray(panel)) return undefined;
				const catalog = Array.isArray(panel.catalog)
					? panel.catalog.filter(row => row && typeof row === "object" && !Array.isArray(row) && typeof row.id === "string" && row.id).map(row => ({
						id: row.id,
						name: typeof row.name === "string" && row.name ? row.name : row.id,
						...(typeof row.rate === "string" && row.rate ? { rate: row.rate } : {}),
						...(typeof row.contextWindow === "number" && row.contextWindow > 0 ? { contextWindow: row.contextWindow } : {}),
						...(typeof row.contextMaxWindow === "number" && row.contextMaxWindow > 0 ? { contextMaxWindow: row.contextMaxWindow } : {}),
						...(typeof row.maxOutputTokens === "number" && row.maxOutputTokens > 0 ? { maxOutputTokens: row.maxOutputTokens } : {}),
						...(Array.isArray(row.efforts) && row.efforts.length ? { efforts: row.efforts.filter(e => typeof e === "string" && e).slice(0, 8) } : {}),
						...(typeof row.defaultEffort === "string" && row.defaultEffort ? { defaultEffort: row.defaultEffort } : {}),
						...(row.reasoningSupported === true ? { reasoningSupported: true } : {}),
						...(row.multimodal === true ? { multimodal: true } : {})
					}))
					: [];
				const enabled = Array.isArray(panel.enabledModelIds) ? [...new Set(panel.enabledModelIds.filter(id => typeof id === "string" && id))] : [];
				const contextMax = withContextMax && Array.isArray(panel.contextMaxIds) ? [...new Set(panel.contextMaxIds.filter(id => typeof id === "string" && id))] : [];
				const next = {
					...(catalog.length ? { catalog } : {}),
					...(enabled.length ? { enabledModelIds: enabled } : {}),
					...(contextMax.length ? { contextMaxIds: contextMax } : {}),
					...(typeof panel.syncedAt === "string" && panel.syncedAt ? { syncedAt: panel.syncedAt } : {})
				};
				return Object.keys(next).length ? next : undefined;
			};
			for (const [key, withContextMax] of [["trae", true], ["doubao", false], ["workbuddy", false]]) {
				const panel = parsePanel(value.connect?.[key], withContextMax);
				if (panel !== undefined) s.connect[key] = panel;
			}
			return s;
		}
		function parseResult(value) {
			if (!value || typeof value !== "object" || !Array.isArray(value.entries) || !value.settings || !value.configured || typeof value.updatedAt !== "string") throw invalid("Invalid result");
			return value;
		}
		const codec = (type, parse) => ({ mode: "strict", typeSymbol: `dsh-agents-usage#${type}`, schema: { parse }, create: () => ({ parse }) });
		const resultCodec = codec("AgentsUsageResult", parseResult);
		const queryCodec = codec("AgentsUsageQuery", parseQuery);
		const settingsCodec = codec("AgentsUsageSettings", parseSettings);
		const CONNECT_PROVIDERS = ["trae", "doubao"];
		function parseConnectQuery(value) {
			if (!value || typeof value !== "object" || Array.isArray(value) || !CONNECT_PROVIDERS.includes(value.provider)) throw invalid("Invalid connect request");
			return { provider: value.provider };
		}
		function parseConnectAction(value) {
			if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("Invalid connect action");
			if (typeof value.provider !== "string" || value.provider === "") throw invalid("Invalid connect provider");
			if (!["login", "oauth-start", "oauth-poll", "logout", "rescan", "checkin", "sync-models", "save-models", "test-models"].includes(value.action)) throw invalid("Invalid connect action");
			const payload = value.payload === undefined ? {} : value.payload;
			if (payload === null || typeof payload !== "object" || Array.isArray(payload)) throw invalid("Invalid connect payload");
			// 与 Host 的 parseConnectAction 逐条镜像（payload 白名单：启用集合 / 更大上下文 / 单测 id / OAuth 会话）。
			const enabledModelIds = payload.enabledModelIds === undefined ? undefined
				: Array.isArray(payload.enabledModelIds) ? payload.enabledModelIds.filter(id => typeof id === "string" && id) : undefined;
			const contextMaxIds = payload.contextMaxIds === undefined ? undefined
				: Array.isArray(payload.contextMaxIds) ? payload.contextMaxIds.filter(id => typeof id === "string" && id) : undefined;
			const ids = payload.ids === undefined ? undefined
				: Array.isArray(payload.ids) ? payload.ids.filter(id => typeof id === "string" && id) : undefined;
			const loginId = typeof payload.loginId === "string" && payload.loginId ? payload.loginId : undefined;
			const next = {};
			if (enabledModelIds !== undefined) next.enabledModelIds = enabledModelIds;
			if (contextMaxIds !== undefined) next.contextMaxIds = contextMaxIds;
			if (ids !== undefined) next.ids = ids;
			if (loginId !== undefined) next.loginId = loginId;
			return { provider: value.provider, action: value.action, payload: next };
		}
		function parseConnectResult(value) {
			if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.provider !== "string") throw invalid("Invalid connect result");
			return value;
		}
		const connectQueryCodec = codec("AgentsUsageConnectQuery", parseConnectQuery);
		const connectActionCodec = codec("AgentsUsageConnectAction", parseConnectAction);
		const connectResultCodec = codec("AgentsUsageConnectResult", parseConnectResult);
		const agentsUsageRemote = {
			package: name,
			descriptors: [
				{ id: `${name}#agentsUsage/read`, service: "agentsUsage", namespace: "agentsUsage", method: "read", invocation: { kind: "direct" }, parameters: [{ name: "request", wire: "request", source: "json", acceptsUndefined: true, codec: queryCodec }], result: resultCodec },
				{ id: `${name}#agentsUsage/refresh`, service: "agentsUsage", namespace: "agentsUsage", method: "refresh", invocation: { kind: "direct" }, parameters: [{ name: "request", wire: "request", source: "json", codec: queryCodec }], result: resultCodec },
				{ id: `${name}#agentsUsage/save`, service: "agentsUsage", namespace: "agentsUsage", method: "save", invocation: { kind: "direct" }, parameters: [{ name: "settings", wire: "settings", source: "json", codec: settingsCodec }], result: resultCodec },
				{ id: `${name}#agentsUsage/connectRead`, service: "agentsUsage", namespace: "agentsUsage", method: "connectRead", invocation: { kind: "direct" }, parameters: [{ name: "request", wire: "request", source: "json", codec: connectQueryCodec }], result: connectResultCodec },
				{ id: `${name}#agentsUsage/connectAction`, service: "agentsUsage", namespace: "agentsUsage", method: "connectAction", invocation: { kind: "direct" }, parameters: [{ name: "request", wire: "request", source: "json", codec: connectActionCodec }], result: connectResultCodec }
			]
		};

		// ── 展示口径 ────────────────────────────────────────────────────────────
		const INFO = "#3b82f6";
		const TONE = { ok: "#22c55e", warn: "#eab308", error: "#ef4444", idle: "#94a3b8" };
		/** 进度条轨道底色（对齐 dsh-subusage）：灰半透明，深浅主题都可见。 */
		const TRACK = "rgba(128,128,128,.22)";
		const alpha = (hex, a) => {
			const m = /^#([0-9a-f]{6})$/i.exec(hex);
			if (!m) return hex;
			const n = parseInt(m[1], 16);
			return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
		};
		/** 状态圆片上的文字色：按底色亮度选深/浅，保证 ✓/✕ 在任何告警色上都可读。 */
		function onColor(hex) {
			const m = /^#([0-9a-f]{6})$/i.exec(hex);
			if (!m) return "#fff";
			const n = parseInt(m[1], 16);
			const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
			return lum > 0.65 ? "#1f2937" : "#fff";
		}
		/** 状态圆片（对齐 dsh-subusage）：实底圆 + 按亮度取反的图标。 */
		function statusGlyph(color, icon, size) {
			return h("span", { "aria-hidden": "true", style: { flex: "none", width: size, height: size, borderRadius: "50%", background: color, color: onColor(color), display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: Math.round(size * 0.62), fontWeight: 700, lineHeight: 1 } }, icon);
		}
		const LINE = "color-mix(in srgb, currentColor 14%, transparent)";
		const SURFACE = "color-mix(in srgb, currentColor 4%, transparent)";
		const WINDOW_KEY = { "5h": "w5h", day: "wday", "7d": "w7d", week: "wweek", month: "wmonth", sub: "wsub", period: "wperiod", rolling: "wrolling" };

		/** 窗口剩余百分比（已用口径取补），clamp 0–100。 */
		function windowLeft(w) {
			const left = 100 - (typeof w?.percent === "number" ? w.percent : 100);
			return Math.max(0, Math.min(100, Math.round(left * 10) / 10));
		}
		function leftTone(left) { return left <= 10 ? "error" : left <= 30 ? "warn" : "ok"; }
		/** 最紧窗口 = 已用百分比最高的那条。 */
		function mostTenseWindow(windows) {
			let best = null;
			for (const w of Array.isArray(windows) ? windows : []) if (w && typeof w.percent === "number" && (!best || w.percent > best.percent)) best = w;
			return best;
		}
		function formatReset(iso, nowMs, t) {
			const ts = Date.parse(iso);
			if (!Number.isFinite(ts)) return null;
			const diff = ts - nowMs;
			const at = new Date(ts);
			const pad = n => String(n).padStart(2, "0");
			const clock = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
			const dayPart = `${at.getFullYear()}/${at.getMonth() + 1}/${at.getDate()} ${clock}`;
			if (diff <= 0) return { time: dayPart, left: t("expired"), expired: true };
			const hours = diff / 3600000;
			const left = hours < 1 ? t("inMinutes", { n: Math.max(1, Math.round(diff / 60000)) })
				: hours < 48 ? t("inHours", { n: Math.max(1, Math.round(hours)) })
					: t("inDays", { n: Math.max(1, Math.round(hours / 24)) });
			return { time: dayPart, left };
		}
		function balanceExtras(entry) { return (Array.isArray(entry?.extras) ? entry.extras : []).filter(e => e?.kind === "balance" && typeof e.value === "string"); }
		function planExtras(entry) { return (Array.isArray(entry?.extras) ? entry.extras : []).filter(e => e?.kind === "plan" && typeof e.value === "string"); }
		function noteExtras(entry) { return (Array.isArray(entry?.extras) ? entry.extras : []).filter(e => ["note", "quota-status"].includes(e?.kind) && typeof e.value === "string"); }

		/**
		 * 条目状态判定（药丸与设置页共用，不查 providerId）：
		 * loading / no-key / error / ok（窗口或余额）/ ok-empty。
		 */
		function computeStatus(entry) {
			if (!entry || typeof entry !== "object") return { kind: "loading", tone: "idle" };
			if (entry.state === "no-key") return { kind: "no-key", tone: "idle" };
			if (entry.state === "error") return { kind: "error", tone: "error", message: typeof entry.error === "string" ? entry.error : "" };
			if (entry.state !== "ok") return { kind: "loading", tone: "idle" };
			const windows = Array.isArray(entry.windows) ? entry.windows : [];
			const tense = mostTenseWindow(windows);
			if (tense) {
				const left = windowLeft(tense);
				return { kind: "windows", tone: tense.status === "rate-limited" && tense.percent >= 100 ? "error" : leftTone(left), left, tense, stale: entry.freshness === "stale" };
			}
			const balance = balanceExtras(entry)[0];
			if (balance) return { kind: "amount", tone: "ok", text: balance.value, stale: entry.freshness === "stale" };
			return { kind: "ok-empty", tone: "idle", stale: entry.freshness === "stale" };
		}

		// ── 共享 store ──────────────────────────────────────────────────────────
		function createUsageStore(call, options = {}) {
			let snapshot = { updatedAt: null, settings: null, configured: {}, entries: [] };
			let disposed = false, refs = 0, timer = null, sequence = 0, inflightAll = null;
			const listeners = new Set();
			const providerSeq = new Map();
			const emit = () => { if (!disposed) for (const fn of listeners) fn(); };
			const mark = ids => { const version = ++sequence; for (const id of ids) providerSeq.set(id, version); return version; };
			// 页面代取：兄弟插件的额度路由（挂在 DSH 本机 web 服务上）由页面 fetch 后随 RPC 交回响应体。
			// ROUTE_MIN_INTERVAL_MS 限频：上次成功代取后的窗口内，轮询跳过该路由（宿主原样回放上次读数），
			// force 刷新不受限。routes/minIntervals 可注入（测试用合成路由；生产用模块常量）。
			const fetchRoutes = options.routes ?? CLIENT_FETCH_ROUTES;
			const minIntervals = options.minIntervals ?? ROUTE_MIN_INTERVAL_MS;
			const routeMinInterval = route => minIntervals[String(route).split("?")[0]] ?? 0;
			const lastFetchAt = new Map();
			const gatherSources = async (ids, force = false) => {
				const rows = [];
				for (const [id, route] of Object.entries(fetchRoutes)) {
					if (Array.isArray(ids) && ids.length && !ids.includes(id)) continue;
					const min = routeMinInterval(route);
					if (!force && min > 0 && Date.now() - (lastFetchAt.get(route) ?? 0) < min) continue;
					try {
						const res = await fetch(route, { credentials: "same-origin", headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
						let body;
						try { body = await res.json(); } catch { body = null; }
						rows.push({ providerId: id, ok: res.ok, status: res.status, body });
						// 只有成功代取才起算限频窗口：失败（桥未装 404 / 网络错误）不占窗口，下一轮轮询
						// 照常重试——否则刚装好桥要干等一个窗口药丸才出现。
						if (res.ok) lastFetchAt.set(route, Date.now());
					} catch { rows.push({ providerId: id, ok: false, status: 0, body: null }); }
				}
				return rows;
			};
			// 全量响应整体替换（关闭的 provider 自然移除）；点名响应按请求代次合并，过期结果丢弃。
			const merge = (incoming, request = null) => {
				if (disposed) return snapshot;
				const value = incoming && typeof incoming === "object" ? incoming : {};
				let entries;
				if (!request) entries = new Map((Array.isArray(value.entries) ? value.entries : []).filter(e => e && typeof e.providerId === "string").map(e => [e.providerId, e]));
				else {
					// 守卫：快照条目必须是带 providerId 的对象，防止上游异常数据让 Map 构造器
					// 抛「Iterator value undefined is not an entry object」。
					entries = new Map((Array.isArray(snapshot.entries) ? snapshot.entries : []).filter(e => e && typeof e.providerId === "string").map(e => [e.providerId, e]));
					for (const e of Array.isArray(value.entries) ? value.entries : []) {
						if (!e || typeof e.providerId !== "string") continue;
						if (providerSeq.get(e.providerId) === request.version) entries.set(e.providerId, e);
					}
				}
				snapshot = { ...snapshot, updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : snapshot.updatedAt, settings: value.settings ?? snapshot.settings, configured: value.configured ?? snapshot.configured, entries: [...entries.values()] };
				emit();
				return snapshot;
			};
			const ensureAll = (force = false) => {
				if (inflightAll && !force) return inflightAll;
				mark([]);
				inflightAll = Promise.resolve()
					.then(async () => {
					const sources = await gatherSources([], force);
					return call(force ? "refresh" : "read", { providerIds: [], force, ...(sources.length ? { sources } : {}) });
					})
					.then(value => merge(value, null))
					.finally(() => { inflightAll = null; });
				return inflightAll;
			};
			const refresh = (ids, force = true) => {
				const wanted = [...new Set(ids)].filter(id => typeof id === "string");
				const version = mark(wanted);
				return Promise.resolve().then(async () => {
					const sources = await gatherSources(wanted, force);
					return call("refresh", { providerIds: wanted, force, ...(sources.length ? { sources } : {}) });
				}).then(value => merge(value, { version }));
			};
			const tick = () => { ensureAll(false).catch(error => console.error("[dsh-agents-usage] poll:", error)); };
			return {
				subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
				getSnapshot: () => snapshot,
				activate() {
					refs += 1;
					if (refs === 1) { timer = setInterval(tick, 60000); void ensureAll(false).catch(error => console.error("[dsh-agents-usage] read:", error)); }
				},
				deactivate() {
					refs = Math.max(0, refs - 1);
					if (refs === 0 && timer !== null) { clearInterval(timer); timer = null; }
				},
				readSettings() { return snapshot.settings ? Promise.resolve(snapshot) : ensureAll(false); },
				refresh,
				setVisibility(id, enabled) {
					mark([]);
					return Promise.resolve().then(() => call("save", { visibility: { providers: { [id]: enabled === true } } })).then(value => merge(value, null));
				},
				dispose() { disposed = true; if (timer !== null) { clearInterval(timer); timer = null; } listeners.clear(); }
			};
		}

		// ── 窗口行 / 弹层 ───────────────────────────────────────────────────────
		/** 窗口行视图；key 由调用方给（同档位可有多根窗口，如积分包，只用 kind/label 会撞 key）。 */
		function windowRowView(w, t, nowMs, compact, key) {
			const left = windowLeft(w);
			const tone = TONE[leftTone(left)];
			// 桥接联动窗口带桥自己的可读名（如「激励额度」），优先于档位名。
			const label = typeof w?.label === "string" && w.label ? w.label : t(WINDOW_KEY[w?.kind] ?? "wperiod");
			const cascaded = w?.status === "rate-limited" && w?.percent < 100;
			const exhausted = w?.status === "rate-limited" && !(w?.percent < 100);
			const detail = w?.detail && typeof w.detail === "object" && typeof w.detail.used === "number" && typeof w.detail.limit === "number" ? w.detail : null;
			const reset = typeof w?.resetsAt === "string" ? formatReset(w.resetsAt, nowMs, t) : null;
			// 灰卡片窗口行（尺寸对齐 dsh-subusage）：padding 10/12、radius 10、灰底；用尽/连坐时染告警底色。
			return h("div", { key: key ?? `${w?.kind}:${w?.label ?? ""}`, style: { marginTop: compact ? 6 : 8, padding: "10px 12px", borderRadius: 10, background: exhausted ? alpha(TONE.error, ".09") : cascaded ? alpha(TONE.warn, ".09") : "rgba(128,128,128,.07)" } },
				h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
					h("span", { style: { fontSize: 12.5, fontWeight: 600 } }, label),
					h("span", { style: { flex: 1 } }),
					h("strong", { style: { fontSize: 18, lineHeight: 1.1, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" } }, `${left}%`),
					h("span", { style: { fontSize: 11, opacity: .65, whiteSpace: "nowrap" } }, t("remainingSuffix"))),
				// 轨道条（满格 = 100% 剩余，随已用扣减）：track + fill，fill 最小 4px 保证低余量可见。
				h("div", { role: "progressbar", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": left, "aria-label": label, style: { width: "100%", height: 8, marginTop: 8, borderRadius: 99, background: TRACK, overflow: "hidden" } },
					h("div", { style: { width: `${left}%`, minWidth: left > 0 ? 4 : 0, height: "100%", borderRadius: 99, background: tone } })),
				detail ? h("div", { style: { fontSize: 11, opacity: .7, marginTop: 6, overflowWrap: "anywhere" } }, t("usedOf", { used: detail.used, limit: detail.limit, unit: typeof detail.unit === "string" ? detail.unit : "" })) : null,
				reset ? h("div", { style: { fontSize: 11, opacity: .7, marginTop: detail ? 2 : 6, overflowWrap: "anywhere" } }, `${t("resetAt", { time: reset.time })}（${reset.left}）`) : null,
				cascaded ? h("div", { style: { fontSize: 11, color: TONE.warn, marginTop: 4 } }, t("cascadeNote", { left })) : null);
		}

		/**
		 * 视图套件：交给分块（client.*.js）复用的展示口径。分块只能异步加载、不能同步 import 入口，
		 * 所以共享口径由入口在槽位 inject 里以 props 传入——窗口行的数字口径仍然只定义一处。
		 */
		const viewKit = {
			TONE, INFO, LINE, SURFACE, TRACK, alpha, statusGlyph, formatReset, windowLeft, leftTone,
			windowRowView, noteExtras, balanceExtras,
			button: { minHeight: 26, padding: "2px 10px", font: "inherit", fontSize: 11.5, borderRadius: 7, border: `1px solid ${LINE}`, background: "transparent", color: "inherit", cursor: "pointer", whiteSpace: "nowrap" }
		};

		// ── 客户端分块 ───────────────────────────────────────────────────────────
		// DSH 允许一个插件带多个客户端文件：入口 client.js 之外，同目录下命名为 client.<name>.js 的
		// 文件由入口用 require.async("./client.<name>.js") 按需取回（宿主按 /plugins/<id>/client.<name>.js
		// 提供）。分块只能异步加载——同步 require 只认已注册的工厂——所以入口保持很薄，只放同步必需的
		// 部分（词典、契约、RPC、共享 store），较重的界面放进分块。
		const chunkPromises = new Map();
		const loadChunk = name => {
			if (!chunkPromises.has(name)) chunkPromises.set(name, require.async(`./${name}`));
			return chunkPromises.get(name);
		};
		/**
		 * 分块组件包装：首帧不渲染，分块取回并物化后再渲染真组件。加载失败只损失这一个组件
		 * （渲染为空并打日志），不牵连入口里的其它槽位。
		 */
		function lazyChunk(name, pick) {
			let mod = null, started = false;
			const waiters = new Set();
			const start = () => {
				started = true;
				loadChunk(name)
					.then(m => { mod = m; }, error => { console.error(`[dsh-agents-usage] client.${name}.js 加载失败:`, error); })
					.then(() => { for (const tick of [...waiters]) tick(); waiters.clear(); });
			};
			return function LazyChunk(props) {
				const [, tick] = react.useState(0);
				if (!started) start();
				if (mod === null) { waiters.add(tick); return null; }
				waiters.delete(tick);
				return h(pick(mod), props);
			};
		}

		function Popover({ meta, entry, t, getLocale, usageStore, onClose }) {
			const [, tickState] = react.useState(0);
			const [busy, setBusy] = react.useState(false);
			const [notice, setNotice] = react.useState(null);
			react.useEffect(() => {
				const timer = setInterval(() => tickState(x => x + 1), 30000);
				return () => clearInterval(timer);
			}, []);
			const refresh = async () => {
				setBusy(true); setNotice(null);
				try { await usageStore.refresh([meta.id], true); } catch (error) { setNotice(String(error?.message ?? error)); } finally { setBusy(false); }
			};
			const status = computeStatus(entry);
			const tone = TONE[status.tone] ?? TONE.idle;
			const nowMs = Date.now();
			const statusReset = status.kind === "windows" && typeof status.tense?.resetsAt === "string" ? formatReset(status.tense.resetsAt, nowMs, t) : null;
			// 横幅摘要点名最紧窗口：带桥侧可读名（「账号积分」「Buddy AI 个人体验版」）时用它，否则用档位名。
			const tenseLabel = typeof status.tense?.label === "string" && status.tense.label ? status.tense.label : t(WINDOW_KEY[status.tense?.kind] ?? "wperiod");
			const plan = planExtras(entry)[0];
			const stale = status.stale === true;
			// 弹层容器与头部（尺寸/配色对齐 dsh-subusage）：实底 surface token、14px 圆角、
			// sticky 头部把「结论」钉住，长内容滚动时结论不卷走。
			// 文本对齐必须显式回左：药丸外层 block 容器是右对齐，弹层是它的绝对定位后代，
			// 不覆盖就继承右对齐（说明行、窗口卡片的「已用/重置于」贴右边缘）。
			return h("div", {
				role: "dialog", "aria-label": meta.label,
				style: { position: "absolute", bottom: "calc(100% + 6px)", right: 0, zIndex: 50, width: "min(340px, calc(100vw - 24px))", maxHeight: "min(70vh, calc(100vh - 72px))", overflowY: "auto", boxSizing: "border-box", textAlign: "left", padding: 14, borderRadius: 14, background: "var(--dsh-surface, Canvas)", color: "var(--dsh-text, CanvasText)", border: "1px solid rgba(128,128,128,.28)", boxShadow: "0 12px 32px rgba(0,0,0,.28)", font: "12px/1.5 sans-serif" }
			},
				h("div", { style: { position: "sticky", top: -14, zIndex: 1, margin: "-14px -14px 0", padding: "14px 14px 8px", background: "var(--dsh-surface, Canvas)", borderRadius: "14px 14px 0 0" } },
					h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
						h("strong", { style: { fontSize: 13 } }, meta.label),
						h("span", { style: { flex: 1 } }),
						plan ? h("span", { style: { fontSize: 11, fontWeight: 600, padding: "1px 8px", borderRadius: 999, background: "rgba(128,128,128,.16)", whiteSpace: "nowrap" } }, plan.value) : null,
						stale ? h("span", { "aria-label": "stale", style: { width: 7, height: 7, borderRadius: 999, background: TONE.warn, flex: "none" } }) : null),
					// 状态横幅（仅窗口型）：30px 状态圆片 + 结论 + 最紧窗口摘要，配色按告警档位。
					status.kind === "windows" ? h("div", { role: "status", style: { display: "flex", alignItems: "center", gap: 12, marginTop: 10, padding: "12px 14px", borderRadius: 12, background: alpha(tone, ".10"), border: `1px solid ${alpha(tone, ".28")}` } },
						statusGlyph(tone, tone === TONE.error ? "✕" : "✓", 30),
						h("div", { style: { minWidth: 0, flex: 1 } },
							h("div", { style: { fontSize: 15, fontWeight: 700, lineHeight: 1.3 } }, status.tone === "error" ? t("statusUsed") : status.left <= 30 ? t("statusLow") : t("statusOk")),
							h("div", { style: { fontSize: 11.5, opacity: .75, marginTop: 2 } },
								`${tenseLabel} · ${t("remainingSuffix")} ${status.left}%${statusReset ? ` · ${statusReset.left}` : ""}`))) : null,
					status.kind === "error" ? h("div", { role: "alert", style: { display: "flex", alignItems: "center", gap: 12, marginTop: 10, padding: "12px 14px", borderRadius: 12, background: alpha(TONE.error, ".10"), border: `1px solid ${alpha(TONE.error, ".28")}` } },
						statusGlyph(TONE.error, "✕", 30),
						h("div", { style: { minWidth: 0, flex: 1 } },
							h("div", { style: { fontSize: 15, fontWeight: 700, lineHeight: 1.3 } }, t("errorTitle")),
							h("div", { style: { fontSize: 11.5, opacity: .85, marginTop: 2, overflowWrap: "anywhere" } }, status.message))) : null,
					stale && typeof entry?.error === "string" && status.kind !== "error" ? h("p", { role: "note", style: { margin: "8px 0 0", fontSize: 11, lineHeight: 1.5, color: TONE.warn } },
						t("staleNote", { time: typeof entry?.lastSuccessAt === "string" ? formatReset(entry.lastSuccessAt, nowMs, t)?.time ?? entry.lastSuccessAt : "", reason: entry.error })) : null),
				(Array.isArray(entry?.windows) ? entry.windows : []).map((w, index) => windowRowView(w, t, nowMs, false, `row:${index}:${w?.kind}:${w?.label ?? ""}`)),
				balanceExtras(entry).map(row => h("div", { key: `bal:${row.value}`, style: { display: "flex", alignItems: "baseline", justifyContent: "space-between", padding: "8px 0", borderBottom: `1px solid ${LINE}` } },
					h("span", { style: { fontSize: 12, opacity: .85 } }, t("balance")),
					h("span", { style: { fontSize: 14, fontWeight: 700, fontVariantNumeric: "tabular-nums" } }, row.value))),
				noteExtras(entry).map(row => h("div", { key: `note:${row.value}`, style: { marginTop: 6, fontSize: 11, opacity: .75 } }, row.value)),
				notice ? h("div", { style: { marginTop: 8, fontSize: 11, color: TONE.error } }, notice) : null,
				h("div", { style: { display: "flex", alignItems: "center", gap: 8, marginTop: 12 } },
					h("span", { style: { flex: 1, minWidth: 0, fontSize: 11, opacity: .6 } }, typeof entry?.updatedAt === "string" ? t("updated", { time: new Date(entry.updatedAt).toLocaleString(getLocale()) }) : t("loading")),
					h("button", { type: "button", onClick: refresh, disabled: busy, style: { padding: "4px 12px", borderRadius: 8, border: "none", background: alpha(INFO, ".14"), color: "inherit", font: "inherit", fontWeight: 600, cursor: busy ? "default" : "pointer", whiteSpace: "nowrap" } }, busy ? "…" : t("refreshNow"))));
		}

		// ── 药丸 ────────────────────────────────────────────────────────────────
		// 错误边界：药丸/弹层的渲染异常只损失药丸自己（渲染为空），不把宿主组件树整个炸掉。
		// 离线桩没有 react.Component，守卫降级为直通（真实运行时恒有 Component）。
		const PillErrorBoundary = typeof react.Component === "function"
			? class PillErrorBoundary extends react.Component {
				constructor(props) { super(props); this.state = { crashed: false }; }
				static getDerivedStateFromError() { return { crashed: true }; }
				render() { return this.state.crashed ? null : this.props.children; }
			}
			: props => props.children;

		function UsagePill({ meta, entry, t, getLocale, usageStore }) {
			const [open, setOpen] = react.useState(false);
			const [busy, setBusy] = react.useState(false);
			const rootRef = react.useRef(null);
			react.useEffect(() => {
				if (!open) return;
				const onDoc = e => { if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false); };
				const onKey = e => { if (e.key === "Escape") setOpen(false); };
				document.addEventListener("mousedown", onDoc);
				document.addEventListener("keydown", onKey);
				return () => { document.removeEventListener("mousedown", onDoc); document.removeEventListener("keydown", onKey); };
			}, [open]);
			const status = computeStatus(entry);
			if (status.kind === "loading") return null;
			if (status.kind === "no-key") return null; // 未配置（无环境 Key）不占输入区
			const tone = TONE[status.tone] ?? TONE.idle;
			const alert = status.kind === "error" || status.tone === "warn" || status.tone === "error";
			const windows = status.kind === "windows" ? (Array.isArray(entry?.windows) ? entry.windows : []).slice(0, 3) : [];
			const text = status.kind === "error" ? meta.short
				: status.kind === "amount" ? status.text
					: status.kind === "windows" ? `${status.left}%`
						: meta.short;
			return h("span", { ref: rootRef, style: { position: "relative", display: "inline-flex", alignItems: "center" } },
				h("button", {
					type: "button", "aria-expanded": open, "aria-label": `${meta.label} ${t("nav")}`,
					onClick: () => setOpen(v => !v),
					// 沉浸式：与右侧模型选择器 trigger 同一套观感——定高 28px、8px 圆角、无边框、透明底、
					// 次级文字色；告警态保留染色底（inline 写不出 :hover，常态样式全部 inline 自管）。
					style: { display: "inline-flex", alignItems: "center", gap: 6, height: 28, padding: "0 8px", borderRadius: "var(--dsw-radius-sm, 8px)", border: "1px solid transparent", background: alert ? alpha(tone, .14) : "transparent", color: alert ? tone : "var(--dsw-alias-label-secondary, inherit)", font: "inherit", fontSize: 12, fontWeight: 400, cursor: "pointer", whiteSpace: "nowrap" }
				},
				status.kind === "error" ? h("span", { "aria-hidden": "true", style: { color: tone } }, "✕")
					// 药丸迷你余量条（对齐 dsh-subusage miniBars）：一个窗口一根 track+fill 横条，
				// 满格 = 100% 剩余；窗口越多条越细（最多 3 根），颜色是该窗口自己的档位色。
					: status.kind === "windows" ? h("span", { "aria-hidden": "true", style: { display: "inline-flex", flexDirection: "column", justifyContent: "center", gap: windows.length <= 2 ? 3 : 2, width: 34, flex: "none" } },
						windows.map((w, index) => h("span", { key: `bar:${index}:${w.kind}:${w?.label ?? ""}`, style: { display: "block", height: windows.length === 1 ? 6 : windows.length === 2 ? 5 : 4, borderRadius: 99, background: TRACK, overflow: "hidden" } },
							h("span", { style: { display: "block", width: `${windowLeft(w)}%`, minWidth: windowLeft(w) > 0 ? 3 : 0, height: "100%", borderRadius: 99, background: TONE[leftTone(windowLeft(w))] } }))))
						: null,
					h("span", { style: { fontVariantNumeric: "tabular-nums" } }, text)),
				open ? h(Popover, { meta, entry, t, getLocale, usageStore }) : null);
		}

		/** 槽包装：先看当前模型的 provider，再分发到对应药丸。 */
		function PillEntry({ store, usageStore, t, getLocale }) {
			const state = react.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
			const lastProvider = react.useRef(null);
			// 每个会话有自己的模型目录 store：store 换了就是换了会话，暂存选择必须丢，
			// 否则新会话目录还在 loading 时会把别的对话的厂商额度画到本会话的药丸上。
			const storeRef = react.useRef(store);
			if (storeRef.current !== store) { storeRef.current = store; lastProvider.current = null; }
			const currentProvider = state.current?.provider;
			// loading/error 的暂态保留已知选择；ready 的空选择或显式换厂商不能沿用。
			if (currentProvider || !["loading", "error"].includes(state.status)) lastProvider.current = currentProvider ?? null;
			const provider = currentProvider ?? (["loading", "error"].includes(state.status) ? lastProvider.current : null);
			const usage = react.useSyncExternalStore(usageStore.subscribe, usageStore.getSnapshot, usageStore.getSnapshot);
			react.useEffect(() => {
				usageStore.activate();
				return () => usageStore.deactivate();
			}, [usageStore]);
			// 所有 Hook 先于条件返回：模型切换或重连时 provider 可能暂时为空。
			const resolved = provider != null ? (ROUTE_PROVIDER_ALIAS[provider] ?? provider) : null;
			const meta = resolved != null ? PROVIDER_META[resolved] : null;
			if (!meta) return null;
			const entry = usage.entries.find(e => e?.providerId === resolved);
			// 外层用块级容器右对齐：多个插件往同一槽注册药丸时一上一下堆叠，而不是挤成一行两列。
			// 槽容器若是 flex 行布局，block 元素宽度自动、也不挤压邻居（两种容器下都不劣于 inline）。
			return h("div", { style: { display: "block", textAlign: "right" } },
				h(PillErrorBoundary, null, h(UsagePill, { key: meta.id, meta, entry, t, getLocale, usageStore })));
		}

		// ── 设置页 ──────────────────────────────────────────────────────────────
		/**
		 * 设置菜单栏图标（settings.section.icon 槽）：注册 id 必须等于 section id（agents-usage），
		 * 否则壳不渲染。内容是图标视觉本身，currentColor 跟随菜单深浅主题；壳未注册该槽时静默跳过。
		 */
		function SectionIcon() {
			return h("svg", { width: 16, height: 16, viewBox: "0 0 16 16", fill: "currentColor", "aria-hidden": "true", style: { display: "block" } },
				h("rect", { x: 2, y: 8, width: 3, height: 6, rx: 1 }),
				h("rect", { x: 6.5, y: 4.5, width: 3, height: 9.5, rx: 1 }),
				h("rect", { x: 11, y: 2, width: 3, height: 12, rx: 1 }));
		}

		/** 「服务商」菜单图标：三个接入节点，currentColor 跟随主题。 */
		function ConnectSectionIcon() {
			return h("svg", { width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.5, "aria-hidden": "true", style: { display: "block" } },
				h("circle", { cx: 8, cy: 3.5, r: 2, fill: "currentColor", stroke: "none" }),
				h("circle", { cx: 3, cy: 12.5, r: 2 }),
				h("circle", { cx: 13, cy: 12.5, r: 2 }),
				h("path", { d: "M7 5.2 4 10.7M9 5.2l3 5.5" }));
		}

		function ProviderCard({ id, meta, entry, enabled, t, getLocale, usageStore, onError }) {
			const [busy, setBusy] = react.useState(false);
			const status = computeStatus(entry);
			const nowMs = Date.now();
			const toggle = async () => {
				setBusy(true);
				try { await usageStore.setVisibility(id, !enabled); } catch (error) { onError(String(error?.message ?? error)); } finally { setBusy(false); }
			};
			const refresh = async () => {
				setBusy(true); onError(null);
				try { await usageStore.refresh([id], true); } catch (error) { console.error("[dsh-agents-usage] refresh failed:", id, error); onError(String(error?.message ?? error)); } finally { setBusy(false); }
			};
			const dotTone = enabled ? (status.tone ?? "idle") : "off";
			const windows = Array.isArray(entry?.windows) ? entry.windows : [];
			const balance = balanceExtras(entry)[0];
			const plan = planExtras(entry)[0];
			return h("div", { style: { marginTop: 10, padding: "10px 12px", borderRadius: 10, border: `1px solid ${LINE}`, background: SURFACE, opacity: enabled ? 1 : .62 } },
				h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
					h("span", { "aria-hidden": "true", style: { flex: "none", width: 8, height: 8, borderRadius: 999, background: dotTone === "off" ? "color-mix(in srgb, currentColor 28%, transparent)" : TONE[dotTone] ?? TONE.idle } }),
					h("span", { style: { fontWeight: 600 } }, meta.label),
					// 会员档次徽标：上游报了 plan/level 才显示（GLM level / Kimi user_level_name / MiMo plan_code）。
					plan ? h("span", { style: { fontSize: 11, padding: "1px 7px", borderRadius: 999, border: `1px solid ${LINE}`, opacity: .85 } }, plan.value) : null,
					h("span", { style: { flex: 1 } }),
					h("button", { type: "button", onClick: refresh, disabled: busy, "aria-label": `${meta.label} ${t("refreshNow")}`, style: { padding: "2px 8px", fontSize: 11, borderRadius: 7, border: `1px solid ${LINE}`, background: "transparent", color: "inherit", cursor: busy ? "default" : "pointer", opacity: busy ? .55 : 1 } }, busy ? "…" : t("refreshNow")),
					h("button", { type: "button", role: "switch", "aria-checked": enabled, "aria-label": t("showProvider", { name: meta.label }), disabled: busy, onClick: toggle, style: { position: "relative", flex: "none", width: 36, height: 20, padding: 0, border: 0, borderRadius: 999, cursor: "pointer", background: enabled ? INFO : LINE, transition: "background-color .15s" } },
						h("span", { "aria-hidden": "true", style: { position: "absolute", top: 2, left: enabled ? 18 : 2, width: 16, height: 16, borderRadius: 999, background: "#fff", boxShadow: "0 1px 3px rgba(0,0,0,.35)", transition: "left .15s" } }))),
				!enabled ? null
					: status.kind === "no-key" ? h("div", { style: { marginTop: 6, fontSize: 12, opacity: .75 } },
						h("span", { style: { fontWeight: 600 } }, `${t("noKey")} · `),
						// Host 的 no-key 文案带本家可行动提示（如 DeepSeek 的「登录账号或配 Key」），优先展示。
						typeof entry?.error === "string" && entry.error ? entry.error : t("noKeyHint", { env: meta.envName }))
						: status.kind === "error" ? h("div", { style: { marginTop: 6, fontSize: 12 } },
							h("span", { style: { fontWeight: 600, color: TONE.error } }, `${t("errorTitle")} · `),
							h("span", { style: { opacity: .85 } }, status.message))
							: h("div", { style: { marginTop: 4 } },
								windows.map((w, index) => windowRowView(w, t, nowMs, true, `card:${index}:${w?.kind}:${w?.label ?? ""}`)),
								balance ? h("div", { style: { display: "flex", alignItems: "baseline", justifyContent: "space-between", padding: "6px 0", borderBottom: `1px solid ${LINE}` } },
									h("span", { style: { fontSize: 12, opacity: .85 } }, t("balance")),
									h("span", { style: { fontSize: 13, fontWeight: 700, fontVariantNumeric: "tabular-nums" } }, balance.value)) : null,
								noteExtras(entry).map(row => h("div", { key: `note:${row.value}`, style: { marginTop: 4, fontSize: 11, opacity: .7 } }, row.value))),
				enabled && typeof entry?.updatedAt === "string" ? h("div", { style: { marginTop: 6, fontSize: 11, opacity: .6 } },
					t("updated", { time: new Date(entry.updatedAt).toLocaleString(getLocale()) })) : null);
		}

		function SubusageSection({ usageStore, t, getLocale }) {
			const usage = react.useSyncExternalStore(usageStore.subscribe, usageStore.getSnapshot, usageStore.getSnapshot);
			const [notice, setNotice] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			react.useEffect(() => {
				usageStore.activate();
				return () => usageStore.deactivate();
			}, [usageStore]);
			const refreshAll = async () => {
				setBusy(true); setNotice(null);
				try { await usageStore.refresh([...IDS], true); } catch (error) { console.error("[dsh-agents-usage] refresh all failed:", error); setNotice(String(error?.message ?? error)); } finally { setBusy(false); }
			};
			const entries = Array.isArray(usage.entries) ? usage.entries : [];
			const okCount = entries.filter(e => e?.state === "ok").length;
			const settings = usage.settings;
			return h("div", { style: { fontSize: 13, lineHeight: 1.55 } },
				h("div", { style: { display: "flex", alignItems: "center", gap: 10 } },
					h("span", { style: { fontSize: 13, opacity: .8 } }, t("successCount", { ok: okCount, total: IDS.length })),
					h("span", { style: { flex: 1 } }),
					h("button", { type: "button", onClick: refreshAll, disabled: busy, style: { minHeight: 28, padding: "3px 12px", fontSize: 12, borderRadius: 8, border: `1px solid ${LINE}`, background: SURFACE, color: "inherit", cursor: busy ? "default" : "pointer", opacity: busy ? .55 : 1 } }, busy ? "…" : t("refreshAll"))),
				notice ? h("div", { role: "alert", style: { marginTop: 8, padding: "8px 10px", borderRadius: 8, border: `1px solid ${alpha(TONE.error, .35)}`, background: alpha(TONE.error, .08), fontSize: 12 } }, notice) : null,
				PROVIDER_ORDER.map(id => h(ProviderCard, {
					key: id, id, meta: PROVIDER_META[id],
					entry: entries.find(e => e?.providerId === id),
					enabled: settings?.visibility?.providers?.[id] !== false,
					t, getLocale, usageStore, onError: setNotice
				})));
		}

		// ── 装配 ────────────────────────────────────────────────────────────────
		const inject = ["slots", "locale", "remote"];
		function apply(ctx) {
			try { ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-agents-usage: copy dictionaries"); } catch (error) { console.error("[dsh-agents-usage] locale 注册失败:", error); }
			let bound = null;
			try { bound = ctx.locale.bind(NS); } catch (error) { console.error("[dsh-agents-usage] locale bind 失败:", error); }
			const getLocale = () => { try { return ctx.locale.getLocale().active; } catch { return "zh"; } };
			const t = (key, params) => {
				let s;
				try { const v = bound ? bound(key, params) : undefined; if (typeof v === "string") s = v; } catch { s = undefined; }
				if (typeof s !== "string") s = (getLocale().startsWith("zh") ? zh : en)[key] ?? zh[key] ?? key;
				if (params) for (const [k, v] of Object.entries(params)) s = s.split(`{${k}}`).join(typeof v === "string" || typeof v === "number" ? String(v) : "");
				return s;
			};
			let mounted = Promise.resolve(), disposed = false;
			const pendingTimers = new Set();
			try { mounted = ctx.remote.$mount(agentsUsageRemote); ctx.effect(async () => await mounted, "dsh-agents-usage: mount remotes"); }
			catch (error) { mounted = Promise.reject(error); mounted.catch(() => {}); }
			const wait = ms => new Promise(resolve => { const timer = setTimeout(() => { pendingTimers.delete(timer); resolve(); }, ms); pendingTimers.add(timer); });
			const call = async (method, ...args) => {
				const deadline = Date.now() + 20000;
				for (;;) {
					if (disposed) throw new Error("Client 已卸载");
					const service = ctx.get("remote.agentsUsage");
					if (service !== undefined) {
						if (typeof service[method] !== "function") throw new Error(getLocale().startsWith("zh") ? `Host/Client 契约版本不匹配：Host 缺少 ${method}；请同时更新两端并重新加载或重启。` : `Host/Client contract version mismatch: Host has no ${method}; update both sides and reload or restart.`);
						let timer;
						const timeout = new Promise((_, reject) => { timer = setTimeout(() => { pendingTimers.delete(timer); reject(new Error(`remote ${method} 调用超时（20 秒）`)); }, Math.max(1, deadline - Date.now())); pendingTimers.add(timer); });
						try {
							const rpc = Promise.resolve(service[method](...args)).then(result => { if (!result.ok) throw result.error; return result.value; });
							return await Promise.race([rpc, timeout]);
						} finally { clearTimeout(timer); pendingTimers.delete(timer); }
					}
					if (Date.now() > deadline) throw new Error("remote.agentsUsage 挂载超时（20 秒）：Host 端 agentsUsage 服务未就绪");
					await wait(250);
				}
			};
			const usageStore = createUsageStore(call);
			ctx.effect(() => () => {
				disposed = true;
				usageStore.dispose();
				for (const timer of pendingTimers) clearTimeout(timer);
				pendingTimers.clear();
			}, "dsh-agents-usage: dispose shared store and RPC timers");
			try {
				ctx.slots.inject("settings.section", () => ctx.slots.register({ name: "settings.section", id: "agents-usage", order: 22, label: () => t("nav"), inject: () => ({ usageStore, t, getLocale }) }, SubusageSection));
			ctx.slots.inject("settings.section.icon", () => ctx.slots.register({ name: "settings.section.icon", id: "agents-usage" }, SectionIcon));
			// 第二个设置菜单「服务商接入」：图标在这里同步注册（菜单项不该先空着），
			// 栏目本体在 client.connect.js 分块里——tab 切换服务商，每个 tab 纵向三块：
			// 登录 → 积分和签到 → 模型配置。connect 是连接器 RPC 的薄封装（分块不能 import 入口）。
			// rpc：method 调用（timeoutMs 可调——模型测试逐个串行，可能几分钟）。
			const rpc = (method, request, timeoutMs = 20000) => {
				const deadline = Date.now() + timeoutMs;
				return (async () => {
					for (;;) {
						if (disposed) throw new Error("Client 已卸载");
						const service = ctx.get("remote.agentsUsage");
						if (service !== undefined) {
							if (typeof service[method] !== "function") throw new Error(getLocale().startsWith("zh") ? `Host/Client 契约版本不匹配：Host 缺少 ${method}；请同时更新两端并重新加载或重启。` : `Host/Client contract version mismatch: Host has no ${method}; update both sides and reload or restart.`);
							let timer;
							const timeout = new Promise((_, reject) => { timer = setTimeout(() => { pendingTimers.delete(timer); reject(new Error(`remote ${method} 调用超时（${Math.round(timeoutMs / 1000)} 秒）`)); }, Math.max(1, deadline - Date.now())); pendingTimers.add(timer); });
							try {
								const res = Promise.resolve(service[method](request)).then(result => { if (!result.ok) throw result.error; return result.value; });
								return await Promise.race([res, timeout]);
							} finally { clearTimeout(timer); pendingTimers.delete(timer); }
						}
						if (Date.now() > deadline) throw new Error(`remote.${method} 等待超时：Host 端服务未就绪`);
						await wait(250);
					}
				})();
			};
			const connect = {
				read: provider => rpc("connectRead", { provider }),
				action: (provider, action, payload, opts) => rpc("connectAction", payload === undefined ? { provider, action } : { provider, action, payload }, opts?.timeoutMs ?? 20000)
			};
			ctx.slots.inject("settings.section", () => ctx.slots.register({ name: "settings.section", id: "agents-connect", order: 11, label: () => t("connectNav"), inject: () => ({ usageStore, t, getLocale, kit: viewKit, connect }) },
				lazyChunk("client.connect.js", mod => mod.ConnectSection)));
			ctx.slots.inject("settings.section.icon", () => ctx.slots.register({ name: "settings.section.icon", id: "agents-connect" }, ConnectSectionIcon));
		} catch (error) { console.error("[dsh-agents-usage] 设置页注册失败:", error); }
			ctx.inject(["modelDirectories"], scope => {
				try {
					scope.slots.inject("conversation.input.right", () => scope.slots.register({ name: "conversation.input.right", id: "agents-usage-pill", order: 1001,
						inject: sessionId => ({ usageStore, t, getLocale, store: scope.modelDirectories.directoryFor(sessionId).store }) }, PillEntry));
				} catch (error) { console.error("[dsh-agents-usage] 药丸注册失败:", error); }
			});
		}

		exports.apply = apply;
		exports.inject = inject;
		exports.name = name;
		exports.agentsUsageRemote = agentsUsageRemote;
		exports.PROVIDER_META = PROVIDER_META;
		exports.PROVIDER_ORDER = PROVIDER_ORDER;
		exports.ROUTE_PROVIDER_ALIAS = ROUTE_PROVIDER_ALIAS;
		exports.CLIENT_FETCH_ROUTES = CLIENT_FETCH_ROUTES;
		exports.routeMinInterval = routeMinInterval;
		exports.createUsageStore = createUsageStore;
		return module.exports;
	}
});
