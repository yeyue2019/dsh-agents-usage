// dsh-agents-usage —— 「服务商」设置栏目（Client 分块 client.connect.js）
//
// 插件的第二个设置菜单（排在 DSH「模型」页下面）。DSH 允许一个插件带多个客户端文件：本文件
// 不随入口 client.js 一起加载，而是由入口用 require.async("./client.connect.js") 在栏目首次
// 渲染时取回。分块里的代码不能同步 import 入口，所以共享的展示口径（窗口行、告警色、按钮样式）
// 由入口以 kit props 传入——数字口径仍然只在入口定义一处。
//
// 布局：顶部 tab 切换服务商，每个 tab 纵向三块：登录 → 积分和签到 → 模型配置。
//   TRAE CN 已直接接入（lib/providers/trae/）：登录态 / 签到 / 模型目录都是真实数据与操作；
//   其余 RPC 回 unsupported 标记，如实显示「等待直接接入」，不编造数据。
// 模型配置的样式对齐 Trae 自己的选择器（基准插件的口径）：每行 名称 + 图片/推理徽标 + 倍率，
// 下行思考强度 chips（默认档高亮），下行上下文 默认/最大；勾选默认全选，改动即时保存。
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
			{ id: "workbuddy", name: "providerWorkbuddy", connected: true },
			{ id: "trae", name: "providerTrae", connected: true },
			{ id: "doubao", name: "providerDoubao", connected: true }
		];

		const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

		/** 思考强度档位 → 词典键（Trae 自己的叫法：轻/中/高/极高/Max）。 */
		const EFFORT_KEYS = { low: "effortLow", mid: "effortMid", medium: "effortMedium", high: "effortHigh", xhigh: "effortXhigh", max: "effortMax" };
		/** 上下文的可读口径：1M / 500K / 128K（对齐 Trae 的「扩展至 1M」）。 */
		const ctxShort = n => n >= 1_000_000 ? `${Math.round(n / 100_000) / 10}M` : `${Math.round(n / 1000)}K`;

		/** 一块：标题 + 右上角动作区 + 正文。 */
		function Block({ title, actions, kit, children }) {
			return h("section", { style: { marginTop: 10, padding: "10px 12px", borderRadius: 10, border: `1px solid ${kit.LINE}`, background: kit.SURFACE } },
				h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
					h("strong", { style: { fontSize: 13 } }, title),
					h("span", { style: { flex: 1 } }),
					actions ?? null),
				children);
		}

		/** 登录块。已接入的服务商用连接器的真实登录态；WorkBuddy 另有 OAuth 登录与退出。 */
		function LoginBlock({ provider, data, t, kit, onRescan, onLogin, onOAuth, onLogout, busy, oauth }) {
			const actions = provider.connected
				? h("div", { style: { display: "flex", gap: 8 } },
					// 扫码登录只有豆包有（Trae 只能读本机桌面端登录态）；OAuth 登录只有 WorkBuddy 有。
					provider.id === "doubao" ? h("button", { type: "button", onClick: onLogin, disabled: busy, title: t("loginScanPending"), style: { ...kit.button, fontWeight: 600, opacity: busy ? .55 : 1, cursor: busy ? "default" : "pointer" } }, busy ? "…" : t("loginScan")) : null,
					provider.id === "workbuddy" ? h("button", { type: "button", onClick: onOAuth, disabled: busy, style: { ...kit.button, fontWeight: 600, opacity: busy ? .55 : 1, cursor: busy ? "default" : "pointer" } }, busy ? "…" : t("loginOAuth")) : null,
					h("button", { type: "button", onClick: onRescan, disabled: busy, style: { ...kit.button, opacity: busy ? .55 : 1, cursor: busy ? "default" : "pointer" } }, busy ? "…" : t("rescan")),
					// 「退出登录」只清插件自有副本（桌面端登录不受影响），所以只在来源是插件时出现。
					provider.id === "workbuddy" && data?.login?.state === "signed-in" && data.login.source === "plugin" ? h("button", { type: "button", onClick: onLogout, disabled: busy, style: { ...kit.button, opacity: busy ? .55 : 1, cursor: busy ? "default" : "pointer" } }, t("logout")) : null)
				: null;
			const body = [];
			if (!provider.connected) {
				body.push(h("div", { key: "login-state", role: "status", style: { display: "flex", alignItems: "center", gap: 8, marginTop: 6, fontSize: 12 } },
					h("span", { "aria-hidden": "true", style: { flex: "none", width: 8, height: 8, borderRadius: 999, background: kit.TONE.idle } }),
					h("span", { style: { minWidth: 0, overflowWrap: "anywhere" } }, t("loginPending"))));
			} else {
				const login = data?.login;
				let tone = "idle";
				// 还没读到本服务商的状态：显示读取中，不显示误导性的「未登录」。
				let line = data === null || data === undefined ? t("loading")
					: provider.id === "doubao" ? t("loginSignedOutDoubao") : provider.id === "workbuddy" ? t("loginSignedOutWorkbuddy") : t("loginSignedOut");
				if (login?.state === "signed-in") {
					tone = login.expired === true ? "warn" : "ok";
					// 豆包登录态来自密封凭据文件（无桌面端/CLI 之分），不带来源尾巴。
					const source = login.source === undefined ? "" : login.source === "cli" ? t("loginSourceCli") : login.source === "plugin" ? t("loginSourceOauth") : t("loginSourceDesktop");
					line = t("loginSignedIn", {
						account: typeof login.accountName === "string" && login.accountName ? `${t("loginAccountPrefix")}${login.accountName}` : "",
						source,
						expired: login.expired === true ? t("loginExpired") : ""
					});
				} else if (login?.state === "encrypted") {
					tone = "error"; line = t("loginEncryptedWorkbuddy");
				} else if (login?.state === "wrong-region") {
					tone = "error"; line = t("loginWrongRegion");
				} else if (login?.state === "error") {
					tone = "error"; line = login.reason ?? "";
				}
				body.push(h("div", { key: "login-state", role: "status", style: { display: "flex", alignItems: "center", gap: 8, marginTop: 6, fontSize: 12 } },
					h("span", { "aria-hidden": "true", style: { flex: "none", width: 8, height: 8, borderRadius: 999, background: kit.TONE[tone] } }),
					h("span", { style: { minWidth: 0, overflowWrap: "anywhere" } }, line)));
				// OAuth 进行中：给出可点击的授权页链接（弹窗被拦时也能打开）。
				if (oauth && oauth.provider === provider.id) body.push(h("div", { key: "oauth-pending", style: { marginTop: 6, fontSize: 11.5, opacity: .8, overflowWrap: "anywhere" } },
					t("oauthPending"), h("a", { href: oauth.uri, target: "_blank", rel: "noopener noreferrer" }, oauth.uri)));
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
				// 总积分（上游 total）：服务商页签里要一眼看到全部积分，不只是窗口百分比。
				const balance = kit.balanceExtras(entry)[0];
				if (balance) body.push(h("div", { key: "balance", style: { display: "flex", alignItems: "baseline", justifyContent: "space-between", padding: "2px 0 6px" } },
					h("span", { style: { fontSize: 12, opacity: .85 } }, t("balance")),
					h("span", { style: { fontSize: 14, fontWeight: 700, fontVariantNumeric: "tabular-nums" } }, balance.value)));
				// 同档位可有多根窗口（积分包、激励额度），key 必须带序号。
				body.push(...windows.map((w, index) => kit.windowRowView(w, t, nowMs, true, `connect:${provider.id}:${index}:${w?.kind}:${w?.label ?? ""}`)));
				body.push(...kit.noteExtras(entry).map(row => h("div", { key: `note:${row.value}`, style: { marginTop: 4, fontSize: 11.5, opacity: .8 } }, row.value)));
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

		/** 徽标（图片 / 推理）：Trae「可用功能」的小胶囊。 */
		function FeatureBadge({ label, kit }) {
			return h("span", { style: { flex: "none", fontSize: 10, lineHeight: 1.6, padding: "0 6px", borderRadius: 999, border: `1px solid ${kit.LINE}`, opacity: .75, whiteSpace: "nowrap" } }, label);
		}

		/** 思考强度 chips：可选档一排，默认档高亮（对齐 Trae 的 轻/高/极高）。 */
		function EffortChips({ row, t, kit }) {
			const efforts = Array.isArray(row.efforts) ? row.efforts : [];
			if (!efforts.length) return h("span", { style: { fontSize: 11, opacity: .4 } }, "—");
			return h("span", { style: { display: "inline-flex", gap: 4, flexWrap: "wrap" } },
				efforts.map(effort => {
					const isDefault = effort === row.defaultEffort;
					return h("span", { key: effort, style: { fontSize: 10.5, lineHeight: 1.6, padding: "0 7px", borderRadius: 999, whiteSpace: "nowrap",
						border: `1px solid ${isDefault ? kit.INFO : kit.LINE}`,
						background: isDefault ? kit.alpha(kit.INFO, .14) : "transparent",
						fontWeight: isDefault ? 600 : 400 } },
						// 未映射的档位显示原文（不冒充别的档位）。
						EFFORT_KEYS[effort] === undefined ? effort : t(EFFORT_KEYS[effort]));
				}));
		}

		/** 「更大上下文」小开关（对齐 Trae；仅声明了 Max 窗口的模型出现）。 */
		function ContextSwitch({ id, checked, t, kit, onToggle }) {
			return h("button", { type: "button", role: "switch", "aria-checked": checked, "aria-label": `${t("ctxToggle")} ${id}`, onClick: () => onToggle(id, !checked),
				style: { position: "relative", flex: "none", width: 30, height: 17, padding: 0, border: 0, borderRadius: 999, cursor: "pointer", background: checked ? kit.INFO : kit.LINE, transition: "background-color .15s" } },
				h("span", { "aria-hidden": "true", style: { position: "absolute", top: 2, left: checked ? 15 : 2, width: 13, height: 13, borderRadius: 999, background: "#fff", boxShadow: "0 1px 3px rgba(0,0,0,.35)", transition: "left .15s" } }));
		}

		/** 单个模型行：勾选 + 名称/徽标 + 倍率；下行思考强度，下行上下文（默认 + 可选更大窗口开关）。 */
		function ModelRow({ row, index, total, checked, ctxMax, t, kit, onToggle, onToggleCtx, result, testBlocked, testTitle, busy, onTestOne, testingThis }) {
			const isTesting = testingThis === true && result === undefined;
			return h("div", { key: `model:${index}:${row.id}`, role: "row", style: { padding: "8px 0", borderBottom: index < total - 1 ? `1px solid ${kit.LINE}` : "none" } },
				h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
					h("input", { type: "checkbox", "aria-label": `${row.name} ${t("colEnabled")}`, checked, onChange: () => onToggle(row.id, !checked), style: { margin: 0, flex: "none", accentColor: kit.INFO } }),
					h("span", { style: { fontWeight: 500, minWidth: 0, overflowWrap: "anywhere" } }, row.name ?? row.id),
					row.multimodal === true ? h(FeatureBadge, { label: t("imgBadge"), kit }) : null,
					row.reasoningSupported === true ? h(FeatureBadge, { label: t("reasonBadge"), kit }) : null,
					h("span", { style: { flex: 1 } }),
					h("button", { type: "button", disabled: busy || testBlocked, "aria-label": `${row.name} ${t("testOne")}`, title: testBlocked ? testTitle : undefined, onClick: () => onTestOne(row.id),
						style: { ...kit.button, flex: "none", opacity: busy || testBlocked ? .55 : 1, cursor: busy || testBlocked ? "default" : "pointer" } }, isTesting ? "…" : t("testOne")),
					h("span", { style: { flex: "none", fontVariantNumeric: "tabular-nums", opacity: row.rate ? 1 : .4 } }, row.rate ?? "—")),
				// 判定独占一行：可换行、不挤压模型名。
				result !== undefined || isTesting ? h("div", { style: { marginTop: 3, paddingLeft: 24 } },
					isTesting ? h("span", { style: { fontSize: 11, opacity: .6 } }, t("vTesting")) : h(VerdictLine, { result, t, kit })) : null,
				h("div", { style: { display: "flex", alignItems: "center", gap: 8, marginTop: result !== undefined || isTesting ? 2 : 4, paddingLeft: 24 } },
					h("span", { style: { flex: "none", fontSize: 11, opacity: .6 } }, `${t("thinkingLabel")}`),
					h(EffortChips, { row, t, kit }),
					h("span", { style: { flex: 1 } }),
					row.contextWindow ? h("span", { style: { flex: "none", fontSize: 11, opacity: .6, fontVariantNumeric: "tabular-nums" } },
						t(row.contextMaxWindow ? "ctxMaxLine" : "ctxDefaultLine", { d: ctxShort(row.contextWindow), m: ctxShort(row.contextMaxWindow ?? 0) })) : null,
					row.maxOutputTokens ? h("span", { style: { flex: "none", fontSize: 11, opacity: .6, fontVariantNumeric: "tabular-nums" } }, t("ctxOutputLine", { o: ctxShort(row.maxOutputTokens) })) : null,
					row.contextMaxWindow ? h("span", { style: { display: "inline-flex", alignItems: "center", gap: 5, flex: "none" } },
						h("span", { style: { fontSize: 11, opacity: .6 } }, t("ctxToggle")),
						h(ContextSwitch, { id: row.id, checked: ctxMax, t, kit, onToggle: onToggleCtx })) : null));
		}

		/** 测试判定 → 展示（色 + 文案）。 */
		const VERDICT_KEYS = { available: "vAvailable", gated: "vGated", unsupported: "vUnsupported", rate_limited: "vRateLimited", auth: "vAuth", unknown: "vUnknown" };
		function VerdictLine({ result, t, kit }) {
			const tone = result?.verdict === "available" ? "ok" : result?.verdict === "auth" || result?.verdict === "unsupported" ? "error" : "warn";
			// 上游 detail 可能是很长的英文说明：截断 + 允许换行，绝不 nowrap（会把模型名挤成一字一行）。
			const detail = typeof result?.detail === "string" && result.detail ? (result.detail.length > 110 ? `${result.detail.slice(0, 110)}…` : result.detail) : "";
			return h("span", { style: { display: "block", minWidth: 0, fontSize: 11, lineHeight: 1.5, color: kit.TONE[tone], overflowWrap: "anywhere" } },
				t(VERDICT_KEYS[result?.verdict] ?? "vUnknown"), detail ? ` · ${detail}` : "");
		}

		/** 模型配置块：TRAE CN 是真实目录（Trae 选择器同款行样式）；未接入的服务商如实占位。 */
		function ModelsBlock({ provider, data, t, kit, onSync, onTest, onTestOne, onToggle, onToggleCtx, busy, draftIds, ctxMaxIds, testResults, chatReady, testing }) {
			const catalog = Array.isArray(data?.catalog) ? data.catalog : null;
			const chatBlocked = provider.connected && chatReady === false;
			const testTitle = chatBlocked ? t(provider.id === "doubao" ? "testNeedsChatDoubao" : provider.id === "workbuddy" ? "testNeedsChatWorkbuddy" : "testNeedsChat") : undefined;
			void testTitle;
			const actions = provider.connected
				? h("div", { style: { display: "flex", gap: 8 } },
					h("button", { type: "button", onClick: onTest, disabled: busy || chatBlocked, "aria-label": t("testModels"), title: testTitle ?? t("testModelsHint"), style: { ...kit.button, opacity: busy || chatBlocked ? .55 : 1, cursor: busy || chatBlocked ? "default" : "pointer" } }, busy ? "…" : t("testModels")),
					h("button", { type: "button", onClick: onSync, disabled: busy, style: { ...kit.button, opacity: busy ? .55 : 1, cursor: busy ? "default" : "pointer" } }, busy ? "…" : t("syncModels")))
				: h("button", { type: "button", disabled: true, title: t("modelsPendingShort"), style: { ...kit.button, opacity: .55, cursor: "default" } }, t("syncModels"));
			const rows = [];
			if (catalog === null) {
				rows.push(h("div", { key: "models-pending", role: "row", style: { fontSize: 12, opacity: .7, padding: "8px 0" } },
					provider.connected ? t("modelsEmpty", { name: t(provider.name) }) : t("modelsPending", { name: t(provider.name) })));
			} else {
				rows.push(...catalog.map((row, index) => h(ModelRow, {
					key: `model:${index}:${row.id}`, row, index, total: catalog.length,
					checked: draftIds.has(row.id), ctxMax: ctxMaxIds.has(row.id), t, kit, onToggle, onToggleCtx,
					result: testResults?.get(row.id),
					testBlocked: chatBlocked, testTitle, busy, onTestOne,
					testingThis: testing === row.id || (testing === "batch" && draftIds.has(row.id))
				})));
				rows.push(h("div", { key: "meta", style: { marginTop: 6, fontSize: 11, opacity: .6, display: "flex", gap: 8 } },
					typeof data?.syncedAt === "string" ? h("span", null, t("modelsSyncedAt", { time: new Date(data.syncedAt).toLocaleString() })) : null,
					h("span", null, t("modelsAutoNote"))));
			}
			return h(Block, { title: t("modelsTitle"), kit, actions },
				h("div", { role: "table", "aria-label": `${t(provider.name)} ${t("modelsTitle")}`, style: { marginTop: 6 } }, ...rows));
		}

		/** 栏目本体：tab 切换服务商；连接器状态（登录 / 签到 / 目录）按 tab 现读。 */
		function ConnectSection({ usageStore, connect, t, getLocale, kit, pollIntervalMs = 2000 }) {
			const [tab, setTab] = react.useState(PROVIDERS[0].id);
			// 当前页签的引用：异步结果回来时先核对页签，迟到的别家结果一律丢弃
			// （否则会覆盖当前页签的状态——表现就是「切换后登录块不刷新/串台」）。
			const tabRef = react.useRef(tab);
			tabRef.current = tab;
			const stillHere = id => tabRef.current === id;
			const [data, setData] = react.useState(null);
			const [notice, setNotice] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			const [draftIds, setDraftIds] = react.useState(() => new Set());
			const [ctxMaxIds, setCtxMaxIds] = react.useState(() => new Set());
			const [testResults, setTestResults] = react.useState(null);
			const [testing, setTesting] = react.useState(null);
			const [oauth, setOauth] = react.useState(null);
			const usage = react.useSyncExternalStore(usageStore.subscribe, usageStore.getSnapshot, usageStore.getSnapshot);
			react.useEffect(() => { usageStore.activate(); return () => usageStore.deactivate(); }, [usageStore]);
			const provider = PROVIDERS.find(item => item.id === tab) ?? PROVIDERS[0];
			// 数据归属校验：异步 read 的 then 可能带着上一个 provider 的状态迟到，
			// 块组件只认自己 provider 的数据（否则切 tab 会闪现别家的模型行）。
			const providerData = data?.provider === provider.id ? data : null;
			const entry = (Array.isArray(usage.entries) ? usage.entries : []).find(e => e?.providerId === provider.id) ?? null;
			// 连接器状态：切 tab 即读；失败不炸整栏，显示可读原因。
			react.useEffect(() => {
				let alive = true;
				setData(null); setNotice(null); setDraftIds(new Set()); setCtxMaxIds(new Set()); setTestResults(null); setTesting(null); setOauth(null);
				if (!provider.connected) return () => { alive = false; };
				setBusy(true);
				connect.read(provider.id)
					.then(value => { if (alive) applyData(value); })
					.catch(error => { if (alive && stillHere(provider.id)) setNotice(String(error?.message ?? error)); })
					.finally(() => { if (alive && stillHere(provider.id)) setBusy(false); });
				return () => { alive = false; };
			}, [provider.id]);
			/** 只接受「属于当前页签」的数据（迟到/串家的结果丢弃）。 */
			const applyData = value => {
				if (value === null || value === undefined || value.provider !== provider.id || !stillHere(provider.id)) return;
				setData(value);
				applyConnectState(value);
			};
			/** 从连接器状态推导勾选集合：用户保存过就跟随保存值；没保存过且已有目录 → 默认全选。 */
			const applyConnectState = value => {
				const saved = Array.isArray(value?.enabledModelIds) ? value.enabledModelIds : [];
				const catalog = Array.isArray(value?.catalog) ? value.catalog : [];
				setDraftIds(new Set(saved.length ? saved : catalog.map(row => row.id).filter(id => typeof id === "string")));
				setCtxMaxIds(new Set(Array.isArray(value?.contextMaxIds) ? value.contextMaxIds.filter(id => typeof id === "string") : []));
			};
			const runAction = async (action, payload, timeoutMs) => {
				const id = provider.id;
				setBusy(true); setNotice(null);
				try {
					const result = await connect.action(id, action, payload, timeoutMs === undefined ? undefined : { timeoutMs });
					const value = await connect.read(id).catch(() => null);
					applyData(value);
					return result;
				} catch (error) {
					const label = { rescan: t("rescan"), login: t("loginScan"), checkin: t("checkin"), "sync-models": t("syncModels"), "save-models": t("colAction") }[action] ?? action;
					if (stillHere(id)) setNotice(t("actionFailed", { label, reason: String(error?.message ?? error) }));
					return null;
				} finally { if (stillHere(id)) setBusy(false); }
			};
			// 勾选与「更大上下文」都即时生效：先本地翻转（不闪），再后台 save-models；失败由 notice 呈现。
			const persistSelections = (enabled, ctxMax) => {
				const id = provider.id;
				void connect.action(id, "save-models", { enabledModelIds: [...enabled], contextMaxIds: [...ctxMax] }).catch(error => {
					if (stillHere(id)) setNotice(t("actionFailed", { label: t("colAction"), reason: String(error?.message ?? error) }));
				});
			};
			const toggle = (id, checked) => {
				setDraftIds(previous => {
					const next = new Set(previous);
					if (checked) next.add(id); else next.delete(id);
					persistSelections(next, ctxMaxIds);
					return next;
				});
			};
			// WorkBuddy OAuth：发起 → 打开授权页 → 轮询直到完成（最长 expiresIn 秒）。
			const onOAuth = async () => {
				const id = provider.id;
				setBusy(true); setNotice(null);
				try {
					const started = await connect.action(id, "oauth-start", undefined, { timeoutMs: 60000 });
					// 轮询在后台继续（登录不中断），但等待行只属于发起它的服务商页签。
					if (stillHere(id)) setOauth({ provider: id, loginId: started.loginId, uri: started.verificationUri });
					try { window.open(started.verificationUri, "_blank", "noopener"); } catch { /* 弹窗被拦：下面有链接 */ }
					const until = Date.now() + (typeof started.expiresIn === "number" ? started.expiresIn : 600) * 1000;
					for (;;) {
						await sleep(pollIntervalMs);
						const result = await connect.action(id, "oauth-poll", { loginId: started.loginId });
						if (result?.pending !== true) break;
						if (Date.now() > until) throw new Error(t("oauthTimeout"));
					}
					await runAction("rescan");
				} catch (error) {
					if (stillHere(id)) setNotice(t("actionFailed", { label: t("loginOAuth"), reason: String(error?.message ?? error) }));
				} finally { if (stillHere(id)) { setBusy(false); setOauth(null); } }
			};
			const onLogout = () => runAction("logout");

			// 测试模型（串行真实请求，可能数分钟——专用长超时；结果只留在当前视图）。
			const runTest = async (ids, marker) => {
				const id = provider.id;
				setBusy(true); setNotice(null); setTesting(marker);
				try {
					const value = await connect.action(id, "test-models", ids === undefined ? undefined : { ids }, { timeoutMs: 600000 });
					if (!stillHere(id)) return;
					setTestResults(previous => {
						const map = previous === null ? new Map() : new Map(previous);
						for (const row of Array.isArray(value?.results) ? value.results : []) map.set(row.id, row);
						return map;
					});
				} catch (error) {
					if (stillHere(id)) setNotice(t("actionFailed", { label: t("testModels"), reason: String(error?.message ?? error) }));
				} finally { if (stillHere(id)) { setBusy(false); setTesting(null); } }
			};
			const onTest = () => runTest(undefined, "batch");
			const onTestOne = id => runTest([id], id);
			const toggleCtx = (id, checked) => {
				setCtxMaxIds(previous => {
					const next = new Set(previous);
					if (checked) next.add(id); else next.delete(id);
					persistSelections(draftIds, next);
					return next;
				});
			};
			// 对话路由注册状态：只有没就绪才提示（就绪时不占地方）；原因原样带出，便于真机排查。
			const chat = providerData?.chat;
			const chatLine = chat === null || chat === undefined || chat.state === "ready" ? null
				: h("div", { key: "chat", role: "note", style: { marginTop: 8, padding: "6px 10px", borderRadius: 8, border: `1px solid ${kit.alpha(kit.TONE.warn, .35)}`, background: kit.alpha(kit.TONE.warn, .08), fontSize: 12 } },
					h("span", { style: { fontWeight: 600 } }, `${t("chatRouteTitle")} · `),
					h("span", { style: { opacity: .9, wordBreak: "break-word" } },
						chat.state === "pending" ? t("chatRoutePending")
							: chat.state === "yielded" ? t("chatRouteYielded")
								: t("chatRouteFailed", { reason: typeof chat.detail === "string" && chat.detail ? chat.detail : chat.state })));
			return h("div", { style: { fontSize: 13, lineHeight: 1.55 } },
				h("div", { role: "tablist", "aria-label": t("connectNav"), style: { display: "flex", gap: 6, flexWrap: "wrap" } },
					PROVIDERS.map(item => {
						const active = item.id === provider.id;
						return h("button", { key: item.id, type: "button", role: "tab", "aria-selected": active, onClick: () => { setTab(item.id); setNotice(null); },
							style: { minHeight: 28, padding: "3px 14px", font: "inherit", fontSize: 12, borderRadius: 999, border: `1px solid ${active ? kit.INFO : kit.LINE}`, background: active ? kit.alpha(kit.INFO, .14) : "transparent", color: "inherit", fontWeight: active ? 600 : 400, cursor: "pointer" } },
							t(item.name));
					})),
				chatLine,
				notice ? h("div", { role: "alert", style: { marginTop: 8, padding: "8px 10px", borderRadius: 8, border: `1px solid ${kit.alpha(kit.TONE.error, .35)}`, background: kit.alpha(kit.TONE.error, .08), fontSize: 12 } }, notice) : null,
				h(LoginBlock, { key: "login", provider, data: providerData, t, kit, busy, oauth, onRescan: () => runAction("rescan"), onLogin: () => runAction("login", undefined, 360000), onOAuth, onLogout }),
				h(QuotaBlock, { key: "quota", provider, entry, data: providerData, t, getLocale, usageStore, kit, onError: setNotice, busy, onCheckin: () => runAction("checkin") }),
				h(ModelsBlock, { key: "models", provider, data: providerData, t, kit, busy, draftIds, ctxMaxIds, testResults, chatReady: providerData?.chatReady, testing, onToggle: toggle, onToggleCtx: toggleCtx, onSync: () => runAction("sync-models"), onTest, onTestOne }));
		}

		exports.ConnectSection = ConnectSection;
		return module.exports;
	}
});
