// providers/trae/catalog.js —— Trae 模型目录同步（单账号国内版）。
//
// 三个来源按上游的顺序合并：Remote 目录是骨架（display id / 名称 / 上下文 / 倍率 / 档位），
// wire 名册补 config_name 与倍率现价，官方 IDE 名册只做可选修正（读不到就跳过，绝不让刷新失败）。
// 这里只产出「展示用」的行（倍率、上下文、档位），不产出 DSH 适配器行——适配器在第二步接线。

import { TraeSoloUpstreamClient, TRAE_DIRECTORY_FUNCTIONS } from "./upstream/solo.js";
import { TraeSoloRemoteCatalogClient } from "./upstream/solo-remote.js";
import { TraeOfficialRosterClient, officialVerdictOf } from "./upstream/official-roster.js";
import { orderTraeModels } from "./upstream/model-order.js";
import { mergeTraeModelSources, withChatCallableFunctions, sanitizeCatalog, traeModelDisplayName } from "./upstream/catalog.js";
import { traeFailure } from "./usage.js";
import { failure } from "../../kernel/failure.js";

/** 目录行 → 展示行（wire 安全；字段缺失就缺席，不补 0 不猜）。口径对齐 Trae 自己的选择器：
 *  名称、倍率、默认/最大上下文、是否支持思考（含默认档与可选档）、图片理解。 */
export function catalogRowsOf(models) {
	const rows = [];
	for (const model of sanitizeCatalog(Array.isArray(models) ? models : [])) {
		if (typeof model?.id !== "string" || model.id === "") continue;
		const rate = typeof model.creditMultiplier === "number" && Number.isFinite(model.creditMultiplier)
			? `x${model.creditMultiplier.toFixed(2)}`
			: typeof model.creditMultiplier === "string" && model.creditMultiplier.trim() !== "" ? model.creditMultiplier.trim() : undefined;
		const efforts = Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.length
			? model.reasoningEfforts.filter(e => typeof e === "string" && e)
			: Array.isArray(model.reasoning?.supported) ? model.reasoning.supported.filter(e => typeof e === "string" && e) : [];
		rows.push({
			id: model.id,
			name: typeof model.name === "string" && model.name ? traeModelDisplayName(model, false) : model.id,
			...(rate === undefined ? {} : { rate }),
			...(typeof model.contextWindow === "number" && model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
			...(typeof model.maxContextWindow === "number" && model.maxContextWindow > 0 ? { contextMaxWindow: model.maxContextWindow } : {}),
			...(efforts.length ? { efforts } : {}),
			...(model.reasoning?.defaultEffort ? { defaultEffort: model.reasoning.defaultEffort } : {}),
			...(model.reasoningSupported === true || efforts.length ? { reasoningSupported: true } : {}),
			...(model.multimodal === true ? { multimodal: true } : {}),
			...(model.wireFunction === undefined ? {} : { wireFunction: model.wireFunction })
		});
	}
	return rows;

}

/** 组装目录同步用的三个客户端（都是回调取登录态；fetchImpl 可注入）。 */
export function catalogClients(login, options = {}) {
	if (login.state !== "signed-in") throw failure("subusage/auth", "Trae 未登录，无法同步模型目录");
	const credential = async () => options.credentialOf?.() ?? login.credential;
	const identity = async () => login.identity;
	const fetchImpl = options.fetchImpl;
	const log = () => {};
	return {
		remote: new TraeSoloRemoteCatalogClient({ credential, log, ...(fetchImpl === undefined ? {} : { fetchImpl }) }),
		solo: new TraeSoloUpstreamClient({ credential, identity, ...(fetchImpl === undefined ? {} : { fetchImpl }) }),
		roster: new TraeOfficialRosterClient({ credential, identity, log, ...(fetchImpl === undefined ? {} : { fetchImpl }) })
	};
}

/**
 * 同步一次模型目录。远端目录限频很凶（偶发 401），按上游惯例失败后重试一次再放弃；
 * wire 与官方名册失败不拖垮刷新——骨架拿不到才是失败。
 */
export async function syncTraeCatalog(login, options = {}) {
	const clients = catalogClients(login, options);
	const fetchModels = async () => {
		try {
			return await clients.remote.fetchModels(options.signal);
		} catch (first) {
			try {
				return await clients.remote.fetchModels(options.signal);
			} catch (second) {
				throw traeFailure(second, "Trae 模型目录读取失败");
			}
		}
	};
	const remote = await fetchModels();
	const [wireModels, roster] = await Promise.all([
		clients.solo.fetchModels(options.signal).catch(() => undefined),
		clients.roster.fetch(options.signal).catch(() => undefined)
	]);
	const region = typeof login.region === "string" && login.region ? login.region : "cn";
	const merged = mergeTraeModelSources(remote, wireModels ?? [], { allowTenantConfigured: false });
	const callable = withChatCallableFunctions(merged, TRAE_DIRECTORY_FUNCTIONS[region] ?? []);
	// 官方名册成功时对齐 Trae 自己的选择器：只留 IDE 名册点到名的行（名册没提的行 IDE 也不显示），
	// 每个 IDE 都隐藏的行（verdict hide）剔除。名册读不到时不筛——上游的保守行为。
	let visible = callable;
	if (roster !== undefined) {
		visible = callable.filter(model => {
			const key = (model.wireConfigName ?? model.id).trim().toLowerCase();
			const mentioned = roster.channels?.has?.(key) === true;
			if (!mentioned) return false;
			const verdict = officialVerdictOf(model, roster, TRAE_DIRECTORY_FUNCTIONS[region] ?? []);
			return verdict.kind !== "hide";
		});
	}
	// 同名去重：wire 提升的快照行（如 Xxx-0915）可能与远端骨架行显示同一个名字，IDE 只显示一个。
	// 规范行 = id 即 wire 名（wireConfigName 缺席，骨架行的特征）；平局保持先出现者。
	const byDisplayName = new Map();
	for (const model of visible) {
		const name = typeof model.name === "string" && model.name ? traeModelDisplayName(model, false) : model.id;
		const incumbent = byDisplayName.get(name);
		if (incumbent === undefined) { byDisplayName.set(name, model); continue; }
		const prefer = incumbent.wireConfigName === undefined || model.wireConfigName !== undefined ? incumbent : model;
		byDisplayName.set(name, prefer);
	}
	const ordered = orderTraeModels([...byDisplayName.values()], region);
	const rows = catalogRowsOf(ordered);
	if (!rows.length) throw failure("subusage/response", "Trae 目录同步成功但没有可展示的模型");
	// rows 给设置界面（白名单快照）；models 是完整行（带 reasoning/wireFunction），给对话适配器。
	return { rows, models: ordered };
}
