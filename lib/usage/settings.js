// usage/settings.js —— 设置的形状与落盘（只存显示开关，无秘密）。
//
// parseSettings 是白名单解析：未知字段丢弃、非本表 id 丢弃、非布尔丢弃。
// 同一函数既校验 wire 补丁又读盘——配置 codec 双 parse 幂等：typert 网关入站先 parse 一次，
// persist 前可能再 parse 一次，所以任何改名/展开都必须认得自己展开后的形状。

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { IDS } from "./registry.js";
import { invalid } from "../kernel/failure.js";

export const CONFIG_PATH = join(homedir(), ".dsh", "dsh-agents-usage.json");
/** 对话路由注册状态（诊断用，不含任何秘密）。宿主没有可读的插件日志，状态落盘才能在真机上排查。 */
export const CHAT_STATUS_PATH = join(homedir(), ".dsh", "dsh-agents-usage.chat.json");

const DEFAULT_IO = { mkdirSync, readFileSync, writeFileSync, renameSync };

/** 写对话路由状态文件；写不了就算了（它只是诊断手段，不影响任何功能）。 */
export function persistChatStatus(status, io = DEFAULT_IO) {
	try {
		io.mkdirSync(dirname(CHAT_STATUS_PATH), { recursive: true });
		io.writeFileSync(CHAT_STATUS_PATH, JSON.stringify(status, null, 2), "utf8");
		return true;
	} catch {
		return false;
	}
}

export function defaultSettings() {
	return { visibility: { providers: {} }, connect: {} };
}

/**
 * connect 段：连接器的持久化状态（目录快照、启用模型），按服务商分键。
 * 目录行只认白名单字段——快照会被 wireJson / RPC 往返，形状必须收敛。
 */
function parseConnect(value) {
	const out = {};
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
		const enabled = Array.isArray(panel.enabledModelIds)
			? [...new Set(panel.enabledModelIds.filter(id => typeof id === "string" && id))]
			: [];
		const contextMax = withContextMax && Array.isArray(panel.contextMaxIds)
			? [...new Set(panel.contextMaxIds.filter(id => typeof id === "string" && id))]
			: [];
		const result = {
			...(catalog.length ? { catalog } : {}),
			...(enabled.length ? { enabledModelIds: enabled } : {}),
			...(contextMax.length ? { contextMaxIds: contextMax } : {}),
			...(typeof panel.syncedAt === "string" && panel.syncedAt ? { syncedAt: panel.syncedAt } : {})
		};
		return Object.keys(result).length ? result : undefined;
	};
	for (const [key, withContextMax] of [["trae", true], ["doubao", false], ["workbuddy", false]]) {
		const panel = parsePanel(value?.[key], withContextMax) ?? {};
		if (Object.keys(panel).length) out[key] = panel;
	}
	return out;
}
export function parseSettings(value) {
	if (value === undefined || value === null) return defaultSettings();
	if (typeof value !== "object" || Array.isArray(value)) throw invalid("Invalid dsh-agents-usage settings");
	const s = defaultSettings();
	const providers = value.visibility?.providers;
	if (providers && typeof providers === "object" && !Array.isArray(providers)) {
		for (const id of IDS) if (typeof providers[id] === "boolean") s.visibility.providers[id] = providers[id];
	}
	// connect 段只认已知服务商键；空段不落属性（与「字段缺席就不要写属性」同口径）。
	const connect = parseConnect(value.connect);
	if (Object.keys(connect).length) s.connect = connect;
	return s;
}

/** 配置版本令牌：visibility 的稳定哈希；保存对比、多窗口冲突检测用。 */
export function settingsRevision(settings) {
	const json = JSON.stringify(settings.visibility ?? {});
	let h = 5381;
	for (let i = 0; i < json.length; i++) h = ((h << 5) + h + json.charCodeAt(i)) | 0;
	return `v1-${(h >>> 0).toString(36)}`;
}

/** 读盘：损坏/缺失一律当默认（缓存坏了绝不影响启动）。 */
export function loadSettings(io = DEFAULT_IO) {
	try {
		const raw = JSON.parse(io.readFileSync(CONFIG_PATH, "utf8"));
		const parsed = parseSettings(raw);
		const revision = typeof raw?.revision === "string" && raw.revision ? raw.revision : settingsRevision(parsed);
		return { visibility: parsed.visibility, ...(Object.keys(parsed.connect).length ? { connect: parsed.connect } : {}), revision };
	} catch {
		const fallback = defaultSettings();
		return { visibility: fallback.visibility, revision: settingsRevision(fallback) };
	}
}

/** 原子落盘：先写临时文件再 rename，读到的永远不会是半截 JSON。 */
export function persistSettings(settings, io = DEFAULT_IO) {
	const revision = settingsRevision(settings);
	io.mkdirSync(dirname(CONFIG_PATH), { recursive: true });
	const tmp = `${CONFIG_PATH}.tmp`;
	io.writeFileSync(tmp, JSON.stringify({ revision, visibility: settings.visibility, ...(Object.keys(settings.connect ?? {}).length ? { connect: settings.connect } : {}) }, null, 2), "utf8");
	io.renameSync(tmp, CONFIG_PATH);
	return { visibility: settings.visibility, ...(Object.keys(settings.connect ?? {}).length ? { connect: settings.connect } : {}), revision };
}
