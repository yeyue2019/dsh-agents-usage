// dsh-agents-usage —— 「服务商接入」设置栏目（Client 分块 client.connect.js）
//
// 这是插件的第二个设置菜单。DSH 允许一个插件带多个客户端文件：本文件不随入口 client.js 一起加载，
// 而是由入口用 require.async("./client.connect.js") 在栏目首次渲染时取回。分块里的代码不能同步
// import 入口，所以共享的展示口径（窗口行、告警色、按钮样式）由入口以 kit props 传入——
// 数字口径仍然只在入口定义一处。
//
// 布局：顶部 tab 切换服务商，每个 tab 纵向三块：登录 → 积分和签到 → 模型配置。
//   Trae  已直接接入（lib/providers/trae/）：登录态 / 签到 / 模型目录都是真实数据与操作；
//   其余  RPC 回 unsupported 标记，如实显示「等待直接接入」，不编造数据。
// 积分窗口行来自订阅用量条目（usageStore），与药丸同一份读数、同一套归一化。

window.__ModuleLoader__.load({
	id: "dsh-agents-usage",
	chunk: "client.connect.js",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		const react = require("react");
		const h = react.createElement;

		/** 服务商（tab 顺序）。id 是订阅用量条目的 providerId；connected = 是否已直接接入。 */
		const PROVIDERS = [
			{ id: "workbuddy", name: "providerWorkbuddy", connected: false },
			{ id: "trae", name: "providerTrae", connected: true },
			{ id: "doubao", name: "providerDoubao", connected: false }
		];

		/** 一块：标题 + 右上角动作区 + 正文。 */
		function Block({ title, actions, kit, children }) {
			return h("section", { style: { marginTop: 10, padding: "10px 12px", borderRadius: 10, border: `1px solid ${kit.LINE}`, background: kit.SURFACE } },
				h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
					h("strong", { style: { fontSize: 13 } }, title),
					h("span", { style: { flex: 1 } }),
					actions ?? null),
				children);
		}

		const pendingText = key => key; // 占位文案走词典（t），这里仅标记可读性
		void pendingText;

		/** 登录块。Trae 用连接器的真实登录态；未接入的服务商如实占位。 */
		function LoginBlock({ provider, data, t, kit, onRescan, busy }) {
			const actions = provider.connected
				? h("button", { type: "button", onClick: onRescan, disabled: busy, style: { ...kit.button, opacity: busy ? .55 : 1, cursor: busy ? "default" : "pointer" } }, busy ? "…" : t("rescan"))
				: null;
			const body = [];
			if (!provider.connected) {
				body.push(h("div", { key: "login-state", role: "status", style: { display: "flex", alignItems: "center", gap: 8, marginTop: 6, fontSize: 12 } },
					h("span", { "aria-hidden": "true", style: { flex: "none", width: 8, height: 8, borderRadius: 999, background: kit.TONE.idle } }),
					h("span", { style: { minWidth: 0, overflowWrap: "anywhere" } }, t("loginPending"))));
			} else {
				const login = data?.login;
				let tone = "idle", line = t("loginSignedOut");
				if (login?.state === "signed-in") {
					tone = login.expired === true ? "warn" : "ok";
					line = t("loginSignedIn", {
						account: typeof login.accountName === "string" && login.accountName ? `${t("loginAccountPrefix")}${login.accountName}` : "",
						source: login.source === "cli" ? t("loginSourceCli") : t("loginSourceDesktop"),
						expired: login.expired === true ? t("loginExpired") : ""
					});
				} else if (login?.state === "error") {
					tone = "error"; line = login.reason ?? "";
				}
				body.push(h("div", { key: "state", role: "status", style: { display: "flex", alignItems: "center", gap: 8, marginTop: 6, fontSize: 12 } },
					h("span", { "aria-hidden": "true", style: { flex: "none", width: 8, height: 8, borderRadius: 999, background: kit.TONE[tone] } }),
					h("span", { style: { minWidth: 0, overflowWrap: "anywhere" } }, line)));
			}
			return h(Block, { title: t("loginTitle"), kit, actions }, ...body);
		}

		/** 积分和签到块。窗口行来自订阅用量条目；签到按钮只在已接入且签到状态可读时可用。 */
		function QuotaBlock({ provider, entry, data, t, getLocale, usageStore, kit, onError, onCheckin, busy }) {
			const refresh = async () => {
				onError(null);
				try { await usageStore.refresh([provider.id], true); } catch (error) { onError(String(error?.message ?? error)); }
			};
			const checkin = provider.connected ? data?.checkin : null;
			const checkinButton = checkin === null || checkin === undefined ? null
				: h("button", { type: "button", disabled: busy || checkin.checkedIn === true, "aria-label": `${t(provider.name)} ${t("checkin")}`, onClick: onCheckin, style: { ...kit.button, cursor: busy || checkin.checkedIn ? "default" : "pointer", opacity: busy || checkin.checkedIn ? .55 : 1 } },
					checkin.checkedIn === true ? t("checkinSigned") : typeof checkin.credits === "number" && checkin.credits > 0 ? t("checkinReward", { n: checkin.credits }) : t("checkin"));
			const actions = h("div", { style: { display: "flex", gap: 8 } },
				checkinButton,
				h("button", { type: "button", onClick: refresh, disabled: busy, "aria-label": `${t(provider.name)} ${t("refreshCredits")}`, style: { ...kit.button, opacity: busy ? .55 : 1, cursor: busy ? "default" : "pointer" } }, busy ? "…" : t("refreshCredits")));
			const body = [];
			if (entry?.state === "ok") {
				const nowMs = Date.now();
				const windows = Array.isArray(entry.windows) ? entry.windows : [];
				// 同档位可有多根窗口（积分包、激励额度），key 必须带序号。
				body.push(...windows.map((w, index) => kit.windowRowView(w, t, nowMs, true, `connect:${provider.id}:${index}:${w?.kind}:${w?.label ?? ""}`)));
				body.push(...kit.noteExtras(entry).map(row => h("div", { key: `note:${row.value}`, style: { marginTop: 4, fontSize: 11, opacity: .7 } }, row.value)));
				if (entry.freshness === "stale" && typeof entry.error === "string") body.push(h("div", { key: "stale", role: "note", style: { marginTop: 4, fontSize: 11, color: kit.TONE.warn } }, t("staleShort", { reason: entry.error })));
				if (typeof entry.updatedAt === "string") body.push(h("div", { key: "updated", style: { marginTop: 6, fontSize: 11, opacity: .6 } }, t("updated", { time: new Date(entry.updatedAt).toLocaleString(getLocale()) })));
			} else if (entry?.state === "error" && entry.errorCode !== "subusage/bridge-missing") {
				body.push(h("div", { key: "error", role: "alert", style: { marginTop: 6, fontSize: 12 } },
					h("span", { style: { fontWeight: 600, color: kit.TONE.error } }, `${t("errorTitle")} · `),
					h("span", { style: { opacity: .85 } }, entry.error ?? "")));
			} else {
				body.push(h("div", { key: "missing", style: { marginTop: 6, fontSize: 12, opacity: .75 } }, t("quotaMissing")));
			}
			return h(Block, { title: t("quotaTitle"), kit, actions }, ...body);
		}

		/** 模型配置块：Trae 是真实目录（同步 + 启用勾选 + 保存）；未接入的服务商如实占位。 */
		function ModelsBlock({ provider, data, t, kit, onSync, onSave, busy, draftIds, draftDirty, onToggle }) {
			const columns = ["colEnabled", "colModel", "colRate", "colContext", "colOutput", "colEffort"];
			const grid = { display: "grid", gridTemplateColumns: "44px minmax(0, 2fr) 64px 88px 72px minmax(0, 1.4fr)", gap: 8, alignItems: "center" };
			const catalog = Array.isArray(data?.catalog) ? data.catalog : null;
			const actions = [];
			if (provider.connected) {
				actions.push(h("button", { key: "sync", type: "button", onClick: onSync, disabled: busy, style: { ...kit.button, opacity: busy ? .55 : 1, cursor: busy ? "default" : "pointer" } }, busy ? "…" : t("syncModels")));
				if (catalog !== null && draftDirty) actions.push(h("button", { key: "save", type: "button", onClick: onSave, disabled: busy, style: { ...kit.button, fontWeight: 600 } }, t("save")));
			} else {
				actions.push(h("button", { key: "sync", type: "button", disabled: true, title: t("modelsPendingShort"), style: { ...kit.button, opacity: .55, cursor: "default" } }, t("syncModels")));
			}
			const rows = [];
			if (catalog === null) {
				rows.push(h("div", { key: "models-pending", role: "row", style: { ...grid, fontSize: 12, opacity: .7, padding: "8px 0" } },
					h("span", null),
					h("span", { style: { gridColumn: "2 / 7", overflowWrap: "anywhere" } },
						provider.connected ? t("modelsEmpty", { name: t(provider.name) }) : t("modelsPending", { name: t(provider.name) }))));
			} else {
				catalog.forEach((row, index) => {
					const enabled = draftIds.has(row.id);
					rows.push(h("div", { key: `model:${index}:${row.id}`, role: "row", style: { ...grid, fontSize: 12, padding: "4px 0", borderBottom: index < catalog.length - 1 ? `1px solid ${kit.LINE}` : "none" } },
						h("input", { type: "checkbox", "aria-label": `${row.name} ${t("colEnabled")}`, checked: enabled, onChange: () => onToggle(row.id), style: { margin: 0, accentColor: kit.INFO } }),
						h("span", { style: { overflowWrap: "anywhere" } }, row.name ?? row.id),
						h("span", { style: { fontVariantNumeric: "tabular-nums", opacity: row.rate ? 1 : .4 } }, row.rate ?? "—"),
						h("span", { style: { fontVariantNumeric: "tabular-nums", opacity: row.contextWindow ? 1 : .4 } }, row.contextWindow ? `${Math.round(row.contextWindow / 1000)}K` : "—"),
						h("span", { style: { opacity: .4 } }, "—"),
						h("span", { style: { opacity: .8, overflowWrap: "anywhere" } }, Array.isArray(row.efforts) && row.efforts.length ? row.efforts.join(" / ") : "—")));
				});
				rows.push(h("div", { key: "hint", style: { gridColumn: "1 / 7", marginTop: 6, fontSize: 11, opacity: .6 } },
					typeof data?.syncedAt === "string" ? `${t("modelsSyncedAt", { time: new Date(data.syncedAt).toLocaleString() })} · ` : "", t("modelsDraftHint")));
			}
			return h(Block, { title: t("modelsTitle"), kit, actions: h("div", { style: { display: "flex", gap: 8 } }, ...actions) },
				h("div", { role: "table", "aria-label": `${t(provider.name)} ${t("modelsTitle")}`, style: { marginTop: 6 } },
					h("div", { role: "row", style: { ...grid, fontSize: 11, opacity: .6, padding: "4px 0", borderBottom: `1px solid ${kit.LINE}` } },
						columns.map(key => h("span", { key, role: "columnheader" }, t(key)))),
					...rows),
				h("div", { style: { marginTop: 6, fontSize: 11, opacity: .6 } }, t("modelsNote")));
		}

		/** 栏目本体：tab 切换服务商；连接器状态（登录 / 签到 / 目录）按 tab 现读。 */
		function ConnectSection({ usageStore, connect, t, getLocale, kit }) {
			const [tab, setTab] = react.useState(PROVIDERS[0].id);
			const [data, setData] = react.useState(null);
			const [notice, setNotice] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			const [draftIds, setDraftIds] = react.useState(() => new Set());
			const [draftDirty, setDraftDirty] = react.useState(false);
			const usage = react.useSyncExternalStore(usageStore.subscribe, usageStore.getSnapshot, usageStore.getSnapshot);
			react.useEffect(() => { usageStore.activate(); return () => usageStore.deactivate(); }, [usageStore]);
			const provider = PROVIDERS.find(item => item.id === tab) ?? PROVIDERS[0];
			const entry = (Array.isArray(usage.entries) ? usage.entries : []).find(e => e?.providerId === provider.id) ?? null;
			// 连接器状态：切 tab 即读；失败不炸整栏，显示可读原因。
			react.useEffect(() => {
				let alive = true;
				setData(null); setNotice(null); setDraftIds(new Set()); setDraftDirty(false);
				if (!provider.connected) return () => { alive = false; };
				setBusy(true);
				connect.read(provider.id)
					.then(value => { if (alive) { setData(value); setDraftIds(new Set(Array.isArray(value?.enabledModelIds) ? value.enabledModelIds : [])); } })
					.catch(error => { if (alive) setNotice(String(error?.message ?? error)); })
					.finally(() => { if (alive) setBusy(false); });
				return () => { alive = false; };
			}, [provider.id]);
			const runAction = async (action, payload) => {
				setBusy(true); setNotice(null);
				try {
					const result = await connect.action(provider.id, action, payload);
					const value = await connect.read(provider.id).catch(() => null);
					if (value !== null) { setData(value); setDraftIds(new Set(Array.isArray(value?.enabledModelIds) ? value.enabledModelIds : [])); setDraftDirty(false); }
					if (action === "save-models") setNotice(null);
					return result;
				} catch (error) {
					const label = { rescan: t("rescan"), checkin: t("checkin"), "sync-models": t("syncModels"), "save-models": t("colAction") }[action] ?? action;
					setNotice(t("actionFailed", { label, reason: String(error?.message ?? error) }));
					return null;
				} finally { setBusy(false); }
			};
			const toggle = id => {
				setDraftIds(previous => {
					const next = new Set(previous);
					if (next.has(id)) next.delete(id); else next.add(id);
					return next;
				});
				setDraftDirty(true);
			};
			return h("div", { style: { fontSize: 13, lineHeight: 1.55 } },
				h("div", { role: "tablist", "aria-label": t("connectNav"), style: { display: "flex", gap: 6, flexWrap: "wrap" } },
					PROVIDERS.map(item => {
						const active = item.id === provider.id;
						return h("button", { key: item.id, type: "button", role: "tab", "aria-selected": active, onClick: () => { setTab(item.id); setNotice(null); },
							style: { minHeight: 28, padding: "3px 14px", font: "inherit", fontSize: 12, borderRadius: 999, border: `1px solid ${active ? kit.INFO : kit.LINE}`, background: active ? kit.alpha(kit.INFO, .14) : "transparent", color: "inherit", fontWeight: active ? 600 : 400, cursor: "pointer" } },
							t(item.name));
					})),
				notice ? h("div", { role: "alert", style: { marginTop: 8, padding: "8px 10px", borderRadius: 8, border: `1px solid ${kit.alpha(kit.TONE.error, .35)}`, background: kit.alpha(kit.TONE.error, .08), fontSize: 12 } }, notice) : null,
				h(LoginBlock, { key: "login", provider, data, t, kit, busy, onRescan: () => runAction("rescan") }),
				h(QuotaBlock, { key: "quota", provider, entry, data, t, getLocale, usageStore, kit, onError: setNotice, busy, onCheckin: () => runAction("checkin") }),
				h(ModelsBlock, { key: "models", provider, data, t, kit, busy, draftIds, draftDirty, onToggle: toggle, onSync: () => runAction("sync-models"), onSave: () => runAction("save-models", { enabledModelIds: [...draftIds] }) }));
		}

		exports.ConnectSection = ConnectSection;
		return module.exports;
	}
});
