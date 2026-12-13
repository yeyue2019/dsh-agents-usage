# dsh-agents-usage

**订阅用量显示** —— DSH（DeepSeek Harness）插件：在对话输入区模型选择器旁显示当前模型商的订阅额度或余额，点开看窗口明细、重置时间与余额；设置里有两个菜单——「订阅用量」是状态卡片列表，「服务商接入」按服务商集中管理登录、积分与签到、模型配置。

设计参考 [dsh-subusage](https://github.com/KouzakiUmi/dsh-subusage) 的架构（窗口归一化、连坐口径、wire lossless、retainPrevious 失败语义），按「最小骨架」裁剪：只做 API Key → 服务商列表 → 剩余额度一条主线。

## 支持的提供商（5 家，凭据只读环境变量）

| provider id | 提供商 | 环境变量 | 形态 |
|---|---|---|---|
| `zai-coding-cn` | GLM Coding Plan（Z.ai） | `ZAI_CODING_CN_API_KEY` | 5h / 周窗口 |
| `kimi-coding` | Kimi Code Plan | `KIMI_CODING_API_KEY` | 5h / 7 天 / 月窗口 |
| `minimax-cn` | MiniMax M Plan | `MINIMAX_CN_API_KEY` | 5h / 周窗口 |
| `deepseek` | DeepSeek（双源自动：本机账号已登录 → 账号余额；否则回落 API Key） | `DEEPSEEK_API_KEY`（仅 API 路径需要） | 账户余额 |
| `xiaomi-token-plan-cn` | Xiaomi MIMO Token Plan（官方 API，按 Key 类型自动选端点） | `XIAOMI_TOKEN_PLAN_CN_API_KEY`（即路由 apiKeyEnv） | 订阅 Key → 套餐余量窗口；按量 Key → 余额 |
| `doubao` | 豆包（桥接联动，需安装 dsh-connect-doubao-plus 桥接插件） | 无需凭据（桥自有登录态） | 月度窗口 + 激励额度窗口（页面代取，不显示余额） |
| `workbuddy` | WorkBuddy（桥接联动，需安装 dsh-connect-workbuddy 桥接插件） | 无需凭据（桥自有登录态） | 月度积分包窗口（页面代取，region=cn，不显示余额） |
| `trae` | Trae 账号池（桥接联动，需安装 dsh-connect-trae-models 桥接插件） | 无需凭据（桥读桌面端登录态） | 当前服务账号的积分进度（账号积分 + 积分包）（页面代取，只读国内池 region=cn，限频 5 分钟，不显示余额） |

**页面代取机制**：豆包/WorkBuddy/Trae 的额度路由挂在兄弟插件的 `/plugins/*` 路由上（由 DSH 本机 web 服务提供；走页面代取是为了不依赖 `webServer` 服务、对远程/网关部署同样成立——桌面版宿主进程其实也能直连），由 Client 页面 fetch 响应体后随 `refresh` 的 `sources` 交回宿主归一化。桥未安装时探测式缺席（404 → 默认查询不显示，点名查询给安装指引）。Trae 池状态路由会逐账号探测上游，客户端对它限频 5 分钟（限频窗口内宿主回放上次读数、不标 stale；强制刷新不受限；读取失败不占窗口，下一轮照常重试）。

> WorkBuddy 旧版桥 `dsh-workbuddy-bridge` 不暴露余额（只有按会话消耗记账），已确认不可接入；本集成针对 `dsh-connect-workbuddy`（subusage 生态，npm 5.38.16+）。

**凭据不手动输入、不落盘**：解析顺序为 DSH 凭据服务（provider 配置保存的 Key）→ 启动环境变量。插件配置文件只存显示开关（`~/.dsh/dsh-agents-usage.json`），无任何秘密。

## 安装（GitHub 源）

```console
# 按目标 Profile 安装（web 是示例名，替换为实际 Profile）
dsh plugin --profile web add github:yeyue2019/dsh-agents-usage
```

或在 DSH 里走 **插件 → 添加插件**，安装来源填 `github:yeyue2019/dsh-agents-usage`（以 `dsh plugin --help` 实际支持的形态为准）。安装后按部署方式重载 DSH，让 Host 与 Client 一起生效。

GitHub 源拉取的是远端最新提交，不是本地工作区：**改动要先 push 再重装才生效**。开发调试想让改动实时生效时，改用本地目录安装（`dsh plugin --profile web add <仓库目录>`）。

1. **确认凭据**：对应提供商的环境变量（或 DSH 提供商配置里保存的 Key）存在。
2. **回到对话**：选择该提供商的模型，输入区出现用量药丸；点开看明细。
3. **设置页**：系统设置 → 订阅用量。每家一张状态卡：开关、读取状态、窗口余量、余额、刷新按钮。没有 Key 的行会提示该设置哪个环境变量。
4. **服务商接入**（改造中）：系统设置 → 服务商接入。顶部 tab 切换 WorkBuddy / TRAE CN / 豆包，每个 tab 自上而下三块：登录、积分和签到、模型配置。**三家都已直接接入**（不依赖桥接插件）：登录态、积分、手动签到、模型目录同步都在各自页签里完成。Trae 与豆包的对道路由已接管（路由 id `connect-trae-models` / `doubao`，现有会话与默认模型不断；模型测试可用）；WorkBuddy 的对话路由也已接管（上游 shim + 自写适配器，路由 id `workbuddy`），三家模型测试均可用。桥在场时自动让位，卸载桥并重启后接管。WorkBuddy 的登录方式：读本机桌面端登录态，或在页签里走 OAuth；刷新后的令牌**封存**后落盘（Windows DPAPI / 其它平台 AES-256-GCM）。

## 开发

```console
npm test    # 全量语法检查 + 隔离回归：桩网络、隔离文件系统、双端契约比对
```

- 纯 JS、零 npm 依赖、无构建步骤：仓库里只有 `.js`，安装即用。
- 测试用桩替换 `@deepseek-ai/*` 核心包 import，每文件独立进程；客户端界面离线渲染成纯树断言。
- 模块地图与设计约定见 [AGENTS.md](AGENTS.md)：Host 按功能拆文件（一个功能一个文件），客户端较重的界面放分块 `client.<name>.js`。
- 双端同步表（provider 表 / RPC descriptors / 路由别名）由 `tests/test-contract.mjs` 逐键比对，改一处必须同步另一端。
- 服务商直接接入的上游是 TypeScript，同步时用 `npm run sync-upstream -- <上游目录> <输出目录>` 逐文件机械转成 JS（只在同步时用）。

## 当前边界（有意为之）

- 只显示用量，不注册模型路由（服务商直接接入改造进行中，模型路由会随连接器逐家接入，方向与约束见 [AGENTS.md](AGENTS.md)）；数字仅供参考，不是计费依据。
- 读取失败显示原因或回放上次成功数据（标 stale），不把未知当充足；缺数字不补 0。
- 无暂存层 / 后台扫描 / 退避调度（重启后第一轮轮询重新拉取）；无自定义连接、联动、ingest、Go 面板。
- DeepSeek 双源自动判断：`deepseekAccount` 服务就绪（`credential-stored`）→ 本机账号余额；否则回落 `DEEPSEEK_API_KEY`。账号返回 null（登录失效）如实报 auth，不静默换源。
- MiMo 官方 API 按 Key 类型分端点：订阅 Key → `token-plan-cn.xiaomimimo.com/v1/platform/token_plan`（套餐余量窗口），按量 Key → `api.xiaomimimo.com/v1/platform/balance`（余额）。先试套餐端点、认证失败自动回落；字段形状依据社区实测（magpie#8464 / cc-switch#2488），实测字段变更时按 `object` 形状修正 `lib/usage/normalize/balances.js`。
