# Trae 连接器 —— 上游基线与本地改动

- 基准：[dingminhua/dsh-connect-trae](https://github.com/dingminhua/dsh-connect-trae) **v4.19.19**（MIT，Copyright (c) 2026 LaoDing）。
- 同步方式：`node tools/sync-upstream.mjs /path/to/dsh-connect-trae lib/providers/trae/upstream --drop "client/*,index.ts,web-status.ts,status-paths.ts"`（Node 自带类型擦除，逐文件转换，保留注释与文件名）。
- 上游目录里**只保留 Host 侧**；客户端界面（卡片 / 输入框读数 / 模型标签）不搬，本插件自己写。

## 保留的上游文件（lib/providers/trae/upstream/，59 个）

凭据链 `paths / decrypt / auth / identity / refresh / region / trae-process`；积分与签到 `usage / failure / fetch-error`；模型目录 `solo / solo-bridge / solo-remote / official-roster / catalog / model-metadata / model-order / model-detail / model-badge / model-config / model-extra-config / model-cache / context-budget / context-window / reasoning / default-effort / promo / usage-cache / reset-time / protocol / raw-chat（仅 normalizeTraeToolSchema 被 solo.js 引用）`；其余为对话/适配器层文件（adapter / shim / pi-ai-runtime / sse / upstream 等，第二步接管对话时启用）。

## 本地连接器（新写，非上游文件）

- `credential.js` 单账号国内版登录态读取：扫描桌面端 + CLI 候选 → `parseTraeStorageDocument` → 区域锁 cn（美国/国际凭据如实拒绝）→ `readTraeIdentity` 取设备 id 与续期密钥对。**不复用上游 TraeCredentialStore**（多账号 + 自有副本落盘）。
- `usage.js` 积分快照 → 订阅用量窗口（账号积分恒画、积分包带 creditsLimit 才画、无可读窗口即失败）；失败翻译（401/403 → auth 不可重试；429/5xx/网络 → 可重试）。
- `catalog.js` 三源目录合并（远端骨架 + wire + 官方名册可选修正）→ 展示行（倍率 / 上下文 / 档位）。
- `connector.js` 门面：登录态 60s TTL 缓存、临期续期（**结果只放内存，不落盘**——与现役桥同款取舍；refresh token 由上游协议决定是否轮换，实测现役桥内存续期可用）、签到、目录落盘（connect.trae 段）、RPC 动作。

## 与上游的已知差异

- 单账号：账号池 / 导入导出 / 企业与国际版 / 自动签到批量 / perAccountCheckinDevice 派生设备号全部不接。
- 不落盘：上游把刷新后的令牌写 `~/.dsh/.trae-auth.<region>.json`，本连接器不写。
- 路由 id：接管对话后仍用 `connect-trae-models`（现役桥的 id，保住默认模型与已有会话）。**第二步已接**：`chat.js` 装配 solo 上游客户端 → solo-bridge（SSE→OpenAI 块）→ 回环 shim（bearer/回环守卫）→ `createTraeAdapter`，全部来自上游 MIT 组件；`registerTraeRoute` 做让位判定（`listProviders` 已有该 id 或异常 → 跳过注册，卸桥重启后自动接管）。目录同步的完整行经 `applyModels` 灌回适配器（catalog + wire 表 + profiles 失效重建）。不调 `registerConfigurableProviders` / `registerModelDiscovery`——模型进会话选择器、不进 DSH「设置 → 模型」页。**真机验证点**：卸载 Trae 桥并重启后，会话模型选择器应出现 Trae 模型且可对话。
- 未验证：新续期契约（设备证明）在真机上的实际触发；CLI 兜底路径（本机只有桌面端登录）。
