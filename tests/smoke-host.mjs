// tests/smoke-host.mjs —— Host 模块装配冒烟：导出形状、RPC 描述符、provider 表。
import { loadHostModule, makeAssert } from "./helpers.mjs";

const assert = makeAssert();
const mod = await loadHostModule();

assert.equal(typeof mod.default?.apply, "function", "default export.apply 是函数");
assert.equal(mod.default?.name, "dsh-agents-usage", "插件名");
assert.equal(Array.isArray(mod.default?.inject) && mod.default.inject.includes("llm"), true, "inject 声明 llm");
assert.equal(Array.isArray(mod.IDS) && mod.IDS.length === 8, true, "provider 表 8 家（5 直连 + 豆包/WB/Trae 联动）");
assert.equal(typeof mod.wireJson, "function", "导出 wireJson");
assert.equal(typeof mod.AgentsUsageService, "function", "导出 AgentsUsageService");
assert.equal(typeof mod.parseSettings, "function", "导出 parseSettings");
assert.equal(typeof mod.CONFIG_PATH === "string" && mod.CONFIG_PATH.includes("dsh-agents-usage.json"), true, "CONFIG_PATH 指向插件设置文件");

const methods = mod.agentsUsageRemote?.descriptors?.map(d => d.method) ?? [];
assert.equal(methods.join(","), "read,refresh,save,connectRead,connectAction", "RPC 方法表 read/refresh/save + connectRead/connectAction");
for (const d of mod.agentsUsageRemote.descriptors) {
	assert.equal(d.service, "agentsUsage", `descriptor ${d.method} service 名`);
	assert.equal(typeof d.result?.schema?.parse, "function", `descriptor ${d.method} result codec`);
}

assert.summary();
