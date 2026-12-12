// tests/smoke-client.mjs —— Client 模块装配冒烟：工厂物化、导出形状、槽注入声明。
import { loadClientFactory, makeAssert } from "./helpers.mjs";

const assert = makeAssert();
const { id, exportsObj } = await loadClientFactory();

assert.equal(id, "dsh-agents-usage", "ModuleLoader id");
assert.equal(typeof exportsObj?.apply, "function", "apply 是函数");
assert.equal(exportsObj?.name, "dsh-agents-usage", "插件名");
assert.deepEqual(exportsObj?.inject, ["slots", "locale", "remote"], "inject 服务清单");
assert.equal(exportsObj?.agentsUsageRemote?.descriptors?.length === 5, true, "client 侧 5 个 RPC 描述符（read/refresh/save + connectRead/connectAction）");
assert.equal(Array.isArray(exportsObj?.PROVIDER_ORDER) && exportsObj.PROVIDER_ORDER.length === 8, true, "client provider 表 8 家");
assert.equal(typeof exportsObj?.PROVIDER_META?.["zai-coding-cn"]?.envName === "string", true, "PROVIDER_META 带 envName");
assert.equal(typeof exportsObj?.ROUTE_PROVIDER_ALIAS?.["kimi"] === "string", true, "路由别名表可用");

assert.summary();
