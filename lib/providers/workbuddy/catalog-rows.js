// providers/workbuddy/catalog-rows.js —— 上游模型行 → 展示行（wire 安全；字段缺失就缺席，不补 0 不猜）。
// 单独成文件：连接器（同步/持久化）与对话装配（适配器目录）共用同一份投影。

export function workbuddyCatalogRows(models) {
	const rows = [];
	for (const model of Array.isArray(models) ? models : []) {
		if (typeof model?.id !== "string" || model.id === "") continue;
		const efforts = Array.isArray(model.reasoning?.supportedEfforts) ? model.reasoning.supportedEfforts.filter(e => typeof e === "string" && e) : [];
		rows.push({
			id: model.id,
			name: typeof model.name === "string" && model.name ? model.name : model.id,
			...(typeof model.creditMultiplier === "number" && Number.isFinite(model.creditMultiplier) ? { rate: `x${model.creditMultiplier.toFixed(2)}` } : {}),
			...(typeof model.contextWindow === "number" && model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
			...(typeof model.maxTokens === "number" && model.maxTokens > 0 ? { maxOutputTokens: model.maxTokens } : {}),
			...(efforts.length ? { efforts } : {}),
			...(typeof model.reasoning?.defaultEffort === "string" && model.reasoning.defaultEffort ? { defaultEffort: model.reasoning.defaultEffort } : {}),
			...(model.reasoning !== undefined ? { reasoningSupported: true } : {}),
			...(model.multimodal === true ? { multimodal: true } : {})
		});
	}
	return rows;
}
