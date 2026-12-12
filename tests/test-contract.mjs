// tests/test-contract.mjs —— 双端契约比对：漏改一端必须硬失败。
// 1) Host/Client RPC descriptors 逐字段镜像（id/service/namespace/method/参数形状/codec typeSymbol）；
// 2) Client PROVIDER_ORDER/PROVIDER_META 与 Host PROVIDERS/IDS 同源；
// 3) ROUTE_PROVIDER_ALIAS 的目标必须都在 provider 表内。
import { loadHostModule, loadClientFactory, makeAssert } from "./helpers.mjs";

const assert = makeAssert();
const host = await loadHostModule();
const { exportsObj: client } = await loadClientFactory();

// descriptors → 可序列化形状（codec 只比 typeSymbol 与 parse 存在性）。
const shape = remote => remote.descriptors.map(d => ({
	id: d.id, service: d.service, namespace: d.namespace, method: d.method,
	invocation: d.invocation,
	parameters: (d.parameters ?? []).map(p => ({ name: p.name, wire: p.wire, source: p.source, acceptsUndefined: p.acceptsUndefined === true, typeSymbol: p.codec?.typeSymbol })),
	resultTypeSymbol: d.result?.typeSymbol
}));
assert.deepEqual(shape(client.agentsUsageRemote), shape(host.agentsUsageRemote), "双端 descriptors 镜像一致");

// provider 表同源：Host IDS 是单一真源。
assert.deepEqual(client.PROVIDER_ORDER, host.IDS, "Client PROVIDER_ORDER ≡ Host IDS");
for (const id of host.IDS) {
	assert.equal(client.PROVIDER_META[id]?.envName, host.PROVIDERS[id].envName, `envName 同步：${id}`);
}
// 别名目标合法性：归并结果必须落在 provider 表内，否则药丸永远找不到条目。
for (const [route, target] of Object.entries(client.ROUTE_PROVIDER_ALIAS)) {
	assert.equal(host.IDS.includes(target), true, `别名目标在表内：${route} → ${target}`);
}
// Host 侧路由别名（detectConfigured 用）必须与 Client 别名表同映射，漏一端就会出现
// 「设置页显示未接入 / 药丸不出现」的分裂。
for (const [route, target] of Object.entries(host.ROUTE_ALIASES)) {
	assert.equal(client.ROUTE_PROVIDER_ALIAS[route], target, `路由别名双端同映射：${route} → ${target}`);
}
// 页面代取路由双端同步：Client CLIENT_FETCH_ROUTES 的路径必须与 Host clientFetch provider 一致，
// 路径漂移会让页面 fetch 到别家的路由（404 → 静默缺席，极难排查）。
const clientRoutes = client.CLIENT_FETCH_ROUTES ?? {};
const hostFetchIds = host.IDS.filter(id => host.PROVIDERS[id].clientFetch === true);
assert.deepEqual(Object.keys(clientRoutes).sort(), [...hostFetchIds].sort(), "页面代取 provider 集合一致");
for (const id of hostFetchIds) {
	assert.equal(clientRoutes[id], host.PROVIDERS[id].route, `页面代取路由路径一致：${id}`);
}
// 代取限频按路径（不含查询串）匹配：查表键若与带 ?region= 的整串对不上会落空、限频静默失效，
// Trae 池状态路由（逐账号探测上游）就会每轮轮询都打一遍。
assert.equal(typeof client.routeMinInterval, "function", "client 导出 routeMinInterval");
assert.equal(client.routeMinInterval(clientRoutes.trae), 300000, "Trae 池状态路由限频 5 分钟");
for (const id of hostFetchIds.filter(id => id !== "trae")) {
	assert.equal(client.routeMinInterval(clientRoutes[id]), 0, `非探测型代取路由不限频：${id}`);
}

assert.summary();
