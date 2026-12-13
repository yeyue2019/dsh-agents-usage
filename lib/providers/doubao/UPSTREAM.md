# 豆包连接器 —— 上游基线与本地改动

- 基准：[Chsw-CC/dsh-connect-doubao-plus](https://github.com/Chsw-CC/dsh-connect-doubao-plus) **1.3.2**（MIT，Wahwayhale/dsh-connect-doubao 的 fork）。
- 同步方式：`node tools/sync-upstream.mjs /path/to/dsh-connect-doubao-plus lib/providers/doubao/upstream --drop "client/*,index.ts,cli-doctor.ts,cli-probe.ts,bin.ts,doubao-status.ts,doubao-store.ts,doubao-config.ts,doubao-image-tool.ts"`。
- 上游目录保留 **全部宿主侧文件**（28 个）：单账号用不到的模块（账号池 / 轮换 / 中继 / 生图 / 统计 / 活动）文件保留——它们被运行时链路 import（quota→accounts、shim→relay 等），删掉会断链；连接器层不调用那些路径。上游 UI / CLI / 自带设置存储不搬。

## 本地连接器（新写）

- `connector.js` 门面：`loadDoubaoCredentials`（DPAPI 密封凭据，TTL 缓存）+ `browserLogin`（扫码，最长约 5 分钟）+ `fetchQuota`（月度/激励窗口 → 订阅用量条目，无可读额度即失败）+ `readDoubaoCheckin` / `claimDoubaoCheckin`（面板 HTTP 读状态；**领取走无头浏览器点真实按钮**，直接调接口恒报 710010702）+ `refreshDiscovery` / `discoverModels` / `doubaoCatalogEntries`（远端 brief_list 目录 + 静态兜底；倍率来自 tag_list，思考档位来自 reasoning_effort_config.option_list，图片输入 = `supportsImageInput`（VISION_MODEL_IDS 白名单，键是槽位 id 而非模型名））。动作：login / rescan / checkin / sync-models / save-models。设置持久化在 `connect.doubao` 段（白名单、双 parse 幂等）。
- 测试接缝：`__setDoubaoCredentialProviderForTests`（注入内存凭据，绝不触碰真实 DPAPI）；豆包上游的 `homeDir()` 读 `USERPROFILE`——测试里重定向到临时目录（tests/test-host-service.mjs 顶部做了同样的事，防止 host 全量查询读到真实凭据/打真实网络）。

## 与上游的已知差异

- 单账号：账号池 / 轮换 / 中继 / 生图 / 统计 / 活动日志不进调用面。
- 会话路由（`doubao` provider、shim、三行帧协议、工具提示词模拟）**尚未接管**——第二步做；届时豆包桥才能卸载。第一步豆包页签的真实功能：扫码登录、积分、签到（浏览器领取）、同步模型、勾选。
- 上游钉死的版本串（`SamanthaDoubao/<ver>`、runtime 版本）随豆包发版要动——错误码 710022004 出现时先查版本。
- 未验证：DPAPI 密封在真实 `~/.dsh` 下的读写（测试走沙箱+注入）；无头浏览器签到在真机的成功率（上游近版活跃改动区）。
