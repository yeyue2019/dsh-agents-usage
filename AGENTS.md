# dsh-agents-usage 维护约定

## 目的与边界

在 DSH 对话输入区显示当前模型提供商的订阅额度或余额，并提供设置页状态卡片。插件不注册模型路由；凭据只读环境变量，不提供手动输入，不落盘任何秘密。架构参考 dsh-subusage（QuotaEntry / 窗口归一化 / 连坐 / wire lossless / retainPrevious），按最小骨架裁剪。

## 结构与设计

- `lib/index.js` 只是装配入口；Host 按功能拆文件（一个功能一个文件，出问题只改一处）：`identity.js` / `version.js` 身份与版本、`kernel/failure.js` 失败语义、`usage/registry.js` PROVIDERS 注册表、`usage/settings.js` 设置形状与落盘、`usage/fetch.js` 取数（env-only 凭据解析：凭据服务 → 启动环境两级）、`usage/linked-entry.js` 页面代取型条目、`usage/normalize/*.js` 归一化纯函数、`usage/codec.js` RPC 契约、`usage/service.js` 服务（60s TTL 内存缓存、read/refresh/save）。**不缓存失败行**：失败行只在当次响应返回，下一轮轮询自然重试；可重试失败且上次成功过时回放旧数据并标 `freshness:"stale"`（retainPrevious），认证失败不回落。
- **凭据永不落盘**：`~/.dsh/dsh-agents-usage.json` 只存 `{ revision, visibility }`。没有手动 Key、没有 Cookie、没有续期材料——不需要 secret-box。新增任何会写秘密的功能前，先恢复加密层再谈功能。
- **双源 provider 的判定顺序**：DeepSeek 先看本机 `deepseekAccount` 服务（`getState()?.status === "credential-stored"` 才算就绪；getState 抛错按未就绪），就绪走 `getBalance()`、返回 null（登录失效）如实报 auth **不静默换源**；未就绪才走 Key 解析。MiMo 按 Key 类型自动选端点：先试套餐端点（token_plan），**仅认证失败**回落余额端点（balance），非认证失败（网络/5xx/形状）不回落。no-key 文案要覆盖双源（账号 + Key）两种途径。
- **页面代取（桥接联动）**：豆包/WB/Trae 桥的额度路由由 Client `gatherSources()` 先 fetch、随 `refresh` 的 `sources` 交回宿主 `readLinkedProvider()` 归一化（`usage/linked-entry.js`，按 `PROVIDERS[id].linkedKind` 分发）。选页面代取是因为它不依赖 `webServer` 服务、在远程/网关部署下同样成立——**不是因为宿主够不着**：桌面版（DSH 0.2.2-rc.5）实测宿主进程直接 `fetch(ctx.webServer.getOrigin() + route)` 三家路由都是 200（`@deepseek-ai/dsh-host-webserver` 自身无鉴权层，桥的回环守卫只校验 Host 与 Origin；端口每次启动会变，须运行时取），早先「宿主 403」的记录是错的。宿主直连是可选优化（须保留页面代取作回退），尚未实现。**named 判定必须用 `query.providerIds.includes(id)`**（Client 全量轮询总是显式带 `providerIds: []`，defaultQuery 恒为 false，不能用 !defaultQuery 当点名）。缺席语义对齐联动惯例：404 桥未装 → 默认查询静默缺席、点名给安装指引；其它失败 → 上次成功数据 stale 回放；带 sources 的行只接受 `CLIENT_FETCH_IDS`。`CLIENT_FETCH_ROUTES`（Client）与 Host `PROVIDERS[id].route` 由 test-contract 比对，路径漂移会让页面 fetch 到别家路由（404 静默缺席，极难排查）。路由与形状按桥源码核实：WB=dsh-connect-workbuddy `/usage?region=cn`（workBuddyWebStatus 文档，region 参数名 `region`、值 cn|global、缺省 cn）；Trae=dsh-connect-trae-models `/status?region=cn`（池状态**逐账号探测上游**，Client 对它限频 `ROUTE_MIN_INTERVAL_MS`=5 分钟、force 不受限；**只读国内池**——桥按 `pool.list(region)` 过滤账号，国际池路由 `connect-trae-models-global` 不别名）；限频**按路径匹配**（`routeMinInterval` 去查询串；查表键与带 `?region=` 的整串对不上会静默失效）、**窗口从上次成功代取起算**（404/网络错误不占窗口，否则刚装好桥要干等一个窗口）；限频窗口内 Client 不带 sources 行，宿主**原样回放**上次读数且不标 stale（stale 只表示刷新失败）；多账号桥显示「当前服务/选中账号」+ 池大小说明，不做跨账号合计（账号边界不猜）。**桥接三家只显示窗口、不显示余额行**（用户 2026-12-13 决定）：豆包 = 月度 + 激励窗口；WB = 月度积分包；Trae =「账号积分」窗口（`total`/`consumed` 恒画——积分包不带 `creditsLimit` 时它是唯一的进度读数）+ 带 `creditsLimit` 的积分包窗口；**没有可读窗口即失败**（余额不再算读数，没有读数不画 OK）。连接器接管后这条改了（用户 2026-12-13 反馈「WorkBuddy 里有 980 积分没显示」）：WorkBuddy 直读 = 月度包一根窗口 + 一次性礼包**按包名聚合**一根窗口（如「运营裂变包 ×10」；注记写剩余与最近到期——到期不写 `resetsAt`，不把到期说成重置）；真实积分必须看得见，没有可读窗口即失败。**不画余额行**（用户同日晚决定：上游 `total` 不单独显示）。linked 归一化统一走 `windowExtrasResult`（排序 + 连坐出口），窗口可读名经 `windowRow` 第 6 参透传，弹层横幅摘要优先用可读名。
- **`ctx.effect(fn)` 的契约**：fn 在插件启动时立即执行，**返回值才是卸载回调**——注册清理必须写 `ctx.effect(() => () => dispose())`（双箭头）；写成单箭头会在启动瞬间自毁（2026-12-12 实际踩过：服务每条 RPC 回「服务已卸载」）。
- **对话路由注册状态（诊断）**：`~/.dsh/dsh-agents-usage.chat.json`（不含任何秘密）记 `inject`（回调是否跑、`llm` 有哪些方法、当时已注册的路由）与三条路由各自的 `pending|ready|yielded|failed`（原因、报出的模型数）；`connectRead` / `connectAction` 的返回带 `chat`，「服务商」页签在未就绪时显示一行原因。注册后必须走运行时核对才记 `ready`：`listProviders` 里有该路由、`listModels` 能报出模型、**逐个** `resolveModelInfo` 不抛错——DSH 0.3.0 的会话选择器就是 `@deepseek-ai/dsh-api-settings-controller` 的 `buildModelCatalog`（`listProviders` + 每家 `listModels` + 每个模型 `resolveModelInfo`）投影出来的，任一模型解析抛错这家在选择器里整家消失；运行时在每次 `registerAdapter` 发 `llm/adapters-updated`，选择器据此重读。每家各自兜底，一家装配抛错不连累另外两家。WorkBuddy 对话路由启动即用设置里存下的目录行（`initialRows`），不等后台同步（否则注册后到同步完成之间、以及同步失败时，选择器里一个模型都没有）。连接器给的是凭据层**对象**（`connector.credentialStore`），不是工厂函数——真机上当成函数调用过一次（`is not a function`），回归测试用真实连接器 + 真实 shim 钉住。
- **provider 模块化**：归一化纯函数在 `lib/usage/normalize/{shared,subscriptions,balances,linked}.js`，只经 `windowApi`（`normalize/api.js` 里 `createWindowApi({ failure })` 的唯一实例）与宿主通信（windowRow / windowKindFromSeconds / cascadeRateLimited / windowExtrasResult / numeric），不直引 DSH 核心包、不取数。`now`/`fetch`/`io` 全部可注入（Service 构造 options），测试零网络零落盘。
- **新增一家 provider**：`usage/registry.js` 的 `PROVIDERS` 加一行（envName + usageUrl）→ `lib/usage/normalize/*` 写归一化纯函数 → `usage/fetch.js` 的 `fetchProvider` 加一个分支 → Client `PROVIDER_META`/`PROVIDER_ORDER`（+ 必要的 `ROUTE_PROVIDER_ALIAS` 别名）→ `tests/test-contract.mjs` 双端比对自动把关 → 计数断言（smoke 的 "5 家"）与 README 表同步。
- `lib/client.js` 是 Client 实现：不引 Node 模块，只 require 宿主注入的 `react`；装配经 `inject: ["slots", "locale", "remote"]` + `ctx.inject(["modelDirectories"])`。设置页只有显示开关与状态卡片（无凭据输入框）。**药丸外层是 block 容器右对齐**：多个插件注册同一槽时药丸一上一下堆叠（内联元素会被挤成一行两列）；槽容器是 flex 行布局时该写法宽度自动、不劣于 inline。**设置菜单栏图标**走独立槽 `settings.section.icon`：注册 id 必须等于 section id（`agents-usage`），内容是图标视觉本身（SVG + currentColor 跟随主题），id 不匹配永不渲染；壳在无注册时保留默认图形。弹层视觉（340px 实底 surface token / 灰卡片窗口行 / 30px 状态横幅 / 蓝底刷新钮 / 药丸 34px track+fill 余量条）对齐 dsh-subusage，改尺寸先抄它的实现。**弹层根节点显式 `text-align:left`**：药丸外层 block 容器是右对齐，弹层是它的绝对定位后代，不覆盖就继承右对齐（说明行、窗口卡片的「已用/重置于」贴右边缘）。**同档位可有多根窗口**（积分包、激励额度），弹层/卡片/药丸迷你条的列表 key 必须带序号——只用 kind 或 label 会撞 key。渲染代码改动后跑 `tests/test-client-render.mjs`（离线渲染药丸 + 弹层，渲染异常在真机上是药丸整颗消失）。
- **两个设置菜单**：`agents-usage`（订阅用量，order 22）与 `agents-connect`（服务商接入，order 23）。图标槽 `settings.section.icon` 的注册 id 必须等于各自 section id，菜单图标在入口里同步注册（菜单项不该先空着）。
- **客户端分块**：DSH 允许一个插件带多个客户端文件。入口 `lib/client.js` 之外，同目录下命名为 `client.<name>.js` 的文件是分块，文件体是 `window.__ModuleLoader__.load({ id, chunk: "client.<name>.js", factory })`；入口用 `require.async("./client.<name>.js")` 按需取回（宿主按 `/plugins/<id>/client.<name>.js` 提供）。**分块只能异步加载**（同步 `require` 只认已注册的工厂），所以入口保持很薄，只放同步必需的部分（词典、契约、RPC、共享 store、视图套件），较重的界面放分块并用 `lazyChunk()` 包装（首帧为空、取回后再渲染；加载失败只损失该组件）。**分块不能 import 入口**：共享口径由入口在槽位 `inject` 里以 `kit: viewKit` 传入，数字口径仍只定义一处；词典必须在入口同步注册，分块只经 `t` 取词。现有用量界面（药丸/弹层/卡片）暂留入口——分块机制在真机验证可用后再迁，避免每天在用的药丸因加载失败消失。
- **双端同步表**：Client `PROVIDER_META`/`PROVIDER_ORDER`/`ROUTE_PROVIDER_ALIAS` 与 Host `PROVIDERS`/`IDS` 同源，RPC descriptors 逐字段镜像——由 `tests/test-contract.mjs` 比对，改一处必须同步另一端并跑 `npm test`。
- `lib/wire-json.js` 是 wire 边界唯一净化点：所有 RPC 返回过 `wireJson()`。字段缺席就不要写属性（条件展开），净化只是兜底不是借口。

## 设计不变量（改代码前先读）

- **不猜**：字段缺失不补 0、未知单位/档位保留原文或退安全值、百分比一律「已用」口径、余额不足是行动项徽标不是 0 元余额。
- **显示不编造**：缺数字不画耗尽；连坐（cascade）不改写读数——受连累窗口保留自己的真实百分比。
- **数字口径只定义一处**：windowRow 截断、档位划分、排序、连坐都在 `lib/usage/normalize/shared.js`；不要在任何地方复刻第二份。
- **失败带语义**：`failure(code, message, retryable)`；retryable 蕴含 retainPrevious。401/403 归 `subusage/auth` 不可重试，429/5xx 归 rate-limit/http 可重试。
- **配置 codec 双 parse 幂等**：typert 网关入站先用 codec parse 一次，`persist` 前可能再 parse 一次——`parseSettings` 里任何改名/展开都必须认得自己展开后的形状（当前白名单透传天然幂等）。
- **revision 冲突**：save 带可选 `expectedRevision`，对不上报 `subusage/config-changed`，防多窗口互相覆盖。
- **设置页视觉**：中性色由 `currentColor` 的 `color-mix` 派生，告警色用固定 TONE 表（ok/warn/error），不写死深浅主题背景；inline style 为主，暂不引入注入 CSS。

## 已知简化（升级路径，不是缺陷）

- 无暂存层（snapshot-store）与后台 sweep：重启后第一轮轮询重新拉取；要补时从 dsh-subusage 移植 `snapshot-store.js` 并让 read 支持 `cachedOnly`。
- 无退避调度（retryAt 指数退避）：失败 provider 每轮轮询重试，5 家规模可接受；要补时移植 `scheduleRetry`。
- wire 契约是 v0.1.0 式 `{windows, extras}`（dsh-subusage 的 QuotaEntry 双轨 `quotas` 契约留到需要多账户/分池/聚合时再引入）。
- store 的全量合并可能覆盖并发点名刷新的在途结果（dsh-subusage 用 metadataSequence 解决）；出现实际症状时再移植。
- MiMo 官方 API 双端点已实机接线（套餐端点订阅 Key 实测通过；字段形状来自社区实测 magpie#8464 / cc-switch#2488）：`object:"token_plan"` → 套餐余量窗口（period 为 UTC 空格分隔格式，转 ISO）；`object:"balance"` → `balance_infos[].total_available` 官方三项合计。官方字段变更时改 `lib/usage/normalize/balances.js` 并补两个形状的回归。

## 服务商接入改造（进行中，方向已定）

把 WorkBuddy / Trae / 豆包国内版直接接入本插件（每家一个账号），逐家替换三个桥接插件。下面是已定的约束，新增代码必须遵守；「凭据永不落盘」「不注册模型路由」两条现状会随连接器落地而改写，改写前先取得用户确认。

- **分层**：每个服务商一个独立包 `lib/providers/<服务商>/`，包内一个功能一个文件（登录、续期、积分、签到、目录、对话各自成文），对上层只暴露包的 `index.js`。出问题只改一个文件。
- **两个菜单**：原「订阅用量」不动；新「服务商接入」是独立栏目——tab 切换服务商，每个 tab 纵向三块：登录 → 积分和签到 → 模型配置。
- **模型不进 DSH 的「设置 → 模型」页**：连接器只调 `ctx.llm.registerAdapter`，不调 `registerConfigurableProviders` / `registerModelDiscovery`。DSH 的会话模型选择器读 `listProviders()` + `listModels()`，照常能选；「设置 → 模型」页只渲染声明为可配置或已有配置的行，所以不会出现。模型的启用、档位、上下文预算都在新栏目里管理。
- **纯 JS、无构建**：仓库里只有 `.js`，不引入 TS、打包器或构建步骤。上游是 TS，同步时用 `node tools/sync-upstream.mjs <上游目录> <输出目录> [--only …] [--drop …]` 逐文件机械转换（Node 自带类型擦除，保留注释与文件名），再 diff 审阅；该工具只在同步时用，安装与运行不依赖它。
- **纯 MIT**：只搬 MIT 上游的代码并保留其版权声明；适配器按 DSH 官方 `dsh-llm-pi-ai` 扩展点自己写，不搬带 Apache-2.0 转引说明的文件（如 dsh-connect-workbuddy 的 `src/adapter.ts`）。
- 路由 id 保持 `workbuddy` / `connect-trae-models` / `doubao`，现有会话与默认模型不断；同一个路由 id 不能与桥同时注册，所以逐家替换、完成一家卸一家的桥。
- **Trae 连接器（已接）+ 豆包连接器（第一步已接）**：基准与改动清单见各自 `lib/providers/<服务商>/UPSTREAM.md`。registry 给两家标 `connector`，service 按 provider 分发；`CONNECT_PROVIDERS = ["trae", "doubao"]`（双端）。豆包 = 扫码登录 / 积分 / 签到（领取必须走上游无头浏览器）/ 同步模型 + **会话路由已接管**（`chat.js`：shim + adapter，路由 id `doubao`；测试走 shim 的 OpenAI 兼容端点；勾选经 `setEnabledModelIds` 实时生效）。让位判定与 Trae 共用 `kernel/chat-route.js`。**豆包测试红线**：上游凭据/缓存路径经 `homeDir() = USERPROFILE`，测试必须重定向（test-host-service 顶部、test-doubao-connector 沙箱），否则会读真实凭据并打真实网络。
- **WorkBuddy 连接器（第一步已接）**：`lib/providers/workbuddy/`，基线与改动见其 `UPSTREAM.md`。单账号凭据层 `credential.js`：桌面端 live 文件（只读，加密字段走上游 at-rest）+ 插件自有副本 `~/.dsh/workbuddy-account.json`——**先封存再落盘**（`kernel/secret-box.js`：Windows DPAPI CurrentUser / 其它平台 AES-256-GCM + 0600 密钥文件），不搬上游明文副本、不复用其多账号 store。refresh token 会轮换，所以续期结果必须落副本；同账号取最近签发者，不同 uid 以自有副本（显式 OAuth）为准。动作：oauth-start / oauth-poll / logout / rescan / checkin / sync-models / save-models。对话路由**已接管**：`chat.js`（上游 shim + **自写适配器** `adapter.js`，不搬上游带 Apache-2.0 转引说明的 `adapter.ts`；profile 必须带正的 `streamIdleTimeoutMs`，DSH 0.3.0 看门狗要求）+ `probe.js`（上游 probeChat，按目录行默认思考强度）。
- **测试沙箱红线（WorkBuddy 踩过）**：桌面端凭据候选里有 `%LOCALAPPDATA%CodeBuddyExtension…`，只重定向 `USERPROFILE` 拦不住——test-host-service 顶部把 `USERPROFILE / HOME / APPDATA / LOCALAPPDATA / DSH_HOME` **全部**指向临时目录；连接器测试注入 `store`（内存 io + 内存封存）与假 `client`，OAuth 用全局 fetch 桩。`loadLibModule` 同一进程共享一个镜像（两次载入同一模块必须是同一个类，`instanceof` 判定依赖它）。
- **Trae 连接器（已接，第一步）**：`lib/providers/trae/`，基准与改动清单见其 [UPSTREAM.md](lib/providers/trae/UPSTREAM.md)。Host 侧 registry 给 `trae` 标 `connector: "trae"`，service 把这家的条目交给连接器（不再页面代取；`CLIENT_FETCH_ROUTES` 只剩豆包/WB）。connect RPC：`connectRead`（登录/签到/目录聚合；未接入的服务商回 `{unsupported:true}`）+ `connectAction`（rescan/checkin/sync-models/save-models）。连接器持久化走设置文件的 `connect.trae` 段（目录快照白名单重建，双 parse 幂等；`save()` 必须原样保留 connect）。**登录态文件访问必须走 io**（`readTraeCnLogin` 的 readFile 由连接器从 io 派生）——漏了会回落真实文件系统，测试会读到用户真实登录。错误语义：未登录归 `subusage/no-key`（可行动），凭据被拒归 `subusage/auth` 不可重试。

## 验收

- 修改后运行 `npm test`（全量语法检查 + 隔离回归 + 契约比对）；隔离测试不替代真实账号验收。
- 语法检查已并入 `npm test`（`tools/check-syntax.mjs` 扫 `lib/` 与 `tools/` 全部 `.js`）；单个文件可 `node --check <文件>`。
- 改客户端代码后确认 `tests/test-client-render.mjs`（药丸 + 弹层）与 `tests/test-client-connect.mjs`（服务商接入栏目 + 分块加载）都在通过状态。
- 安装：从 GitHub 装——`dsh plugin --profile <目标> add github:yeyue2019/dsh-agents-usage`，或插件 → 添加插件填同款 spec；重载需 Host 与 Client 一起生效。**GitHub 源不看工作区**：改动要先 push 再重装才生效；开发调试改用本地目录安装（`dsh plugin --profile <目标> add <仓库目录>`）保持热更新。
