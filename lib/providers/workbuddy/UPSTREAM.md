# WorkBuddy 连接器 —— 上游基线与本地改动

- 基准：[dingminhua/dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy) **5.38.17**（MIT，Copyright (c) 2026 LaoDing）。
- 同步方式：`node tools/sync-upstream.mjs /path/to/dsh-connect-workbuddy lib/providers/workbuddy/upstream --drop "<见下>"`（Node 自带类型擦除，逐文件转换）。
- 上游目录只保留 **Host 侧且单账号国内版用得到的实现层**（24 个文件、约 1.26 万行，import 闭包完整）；客户端界面不搬。

## 保留的上游文件（lib/providers/workbuddy/upstream/）

`auth.js`（凭据解析纯函数 + 多账号 store 类，后者不调用）、`at-rest.js`（桌面端加密字段解密，密钥向已安装 App 现取）、`host-environment.js`、`oauth.js`（OAuth 发起/轮询）、`upstream.js`（上游客户端：续期 / 积分 / 签到 / 目录 / 对话）、`catalog.js`、`promo.js`、`cn-gateway.js`、`credit-timing.js`、`turn-credit-capture.js`、`version.js`，以及 `upstream.js` 的传递依赖（`busy / queue / device-* / image-gen / video-gen / native-modality / off-thinking / private-data / temp-files / host-peers / windows-acl`）——依赖文件保留是为了 import 闭包完整与上游 diff 同步，连接器不调用它们的业务路径。

**不搬**：`adapter.ts`（文件头登记了对 dsh-codex-connect（Apache-2.0）的间接参照；项目要求纯 MIT，第二步的适配器按 DSH 官方 `dsh-llm-pi-ai` 扩展点自己写）、`shim.ts`（第二步再评估）、`index.ts / web-status.ts / status-paths.ts`（路由与状态面由本插件自己的 connect RPC 取代）、账号池 4 件、`transfer / growth-* / roster-seen`、`image-tool / video-tool / web-search*`、`dsml-recovery / markup-diagnosis / body-report / tps`、`host-heartbeat / host-peers(CLI 部分) / bin`、`channel-continue / credential-recovery`、`turing-sdk / device-profile / device-token(设置面)`、`auto-checkin*`（只做手动签到）、`probe / pi-ai-runtime / context-rescue / default-effort / off-thinking(设置面) / multiplier-schedule / catalog-write / catalog-sync / benefits / daily-done-store / private-data(设置面) / temp-files / windows-acl(设置面) / loopback`。

## 本地连接器（新写，非上游文件）

- `credential.js` 单账号凭据层：桌面端 live 文件（只读；加密字段走上游 at-rest，密钥只在内存）+ **插件自有副本** `~/.dsh/workbuddy-account.json`（**封存**后落盘，见 `kernel/secret-box.js`）。取舍：同账号取最近签发者；不同 uid 以自有副本（显式 OAuth 登录）为准，「退出登录」清副本即回到桌面端账号。临期自动续期（refresh token 会轮换 → 结果必须落副本）。不复用上游 `WorkBuddyCredentialStore`（多账号 + 明文副本）。
- `connector.js` 门面：积分（`fetchCredits` → 月度包窗口 + 一次性礼包注记，无月度包即失败）、手动签到（`fetchCheckinStatus` / `claimDailyCheckin`，已签如实 `already`）、目录（`fetchModels` → 行：倍率 / 上下文 / 最大输出 / 可选与默认思考档 / 原生多模态）、OAuth（`oauth-start` → `oauth-poll`）、退出、重新检测。动作经 connect RPC；状态持久化在 `connect.workbuddy` 段。

## 与上游的已知差异

- 单账号、国内版：账号池 / 自动签到 / 生图 / 联网搜索 / CLI 桥 / 设备 SDK / 福利领取都不进调用面；国际版凭据如实拒绝。
- 凭据落盘口径：上游是明文 JSON（0600 + Windows ACL）；本连接器**先封存再落盘**（Windows DPAPI CurrentUser / 其它平台 AES-256-GCM + 0600 密钥文件）——项目红线「先恢复加密层再谈功能」。
- 对话路由**已接管**（第二步）：`chat.js` 装配上游 `WorkBuddyUpstreamClient` + `createWorkBuddyShim`（回环 OpenAI 兼容服务，store 只是一个 `resolve()` 门面指向我们的凭据层）+ **自写适配器** `adapter.js`（DSH 官方扩展点：PiAiAdapter + createProvider + openAICompletionsApi；档位口径见文件头；profile 必须带正的 `streamIdleTimeoutMs`——DSH 0.3.0 的流式看门狗要求，缺了在发请求前就抛错，真机运行时冒烟抓到的）。路由 id `workbuddy`；模型测试走 `probe.js`（上游 probeChat，按目录行默认思考强度发最小请求；渠道校验 11128 归「本次未测出」）。**已用真实 DSH 0.3.0-rc.1 核心包做运行时冒烟**：providerInfo / listModels / resolveModel（档位与默认档通告正确）/ prepareCall / 启用集合收窄 / stream 走完到网络边界全部通过。桥在场时让位，卸桥重启后接管。
- 未验证：真机上加密桌面凭据的 at-rest 取密钥（需要已安装的桌面端）；OAuth 在真机的完整往返；上游 `fetchModels` 的 CN 名册形状（本机实测前只按上游解析器口径写测试）。
