// tests/helpers.mjs —— 测试公共设施：
// host/client 模块都在闭包里 import 了 DSH 核心包，测试时用 stub 替换后载入，
// 只验证「本插件自身的逻辑」（归一化/级联/wire/设置与服务编排）。
// provider 模块与 wire-json 是零依赖纯模块，测试可直接 import，无需打桩。
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));

const HOST_STUBS = [
	[/import \{ RemoteError, TypertRemoteService \} from "@deepseek-ai\/dsh-typert-protocol";/,
		"class RemoteError extends Error { constructor(code, message, details) { super(message); this.code = code; this.details = details; } }\nclass TypertRemoteService { constructor(ctx, key) { if (typeof key !== 'string' || !key) throw new Error('bad serviceKey'); this.ctx = ctx; } }"],
	// credentialRef 桩：凭据引用名就是 env 变量名。
	[/import \{ credentialRef \} from "@deepseek-ai\/dsh-credentials";/,
		"const credentialRef = (name) => ({ kind: 'env', name });"],
	// LaunchEnvironmentSnapshot.get 的真实契约是返回 { value, source }；桩只返裸字符串会让
	// 「启动环境」这一档静默失效，测出来的永远是没有环境变量的世界。
	[/import \{ launchEnvironmentOf \} from "@deepseek-ai\/dsh-launch-environment";/,
		"const launchEnvironmentOf = (ctx) => ({ get: (k) => { const value = ctx.__env?.[k]; return typeof value === 'string' ? { value, source: 'process' } : value; } });"]
];

/** 载入 host 模块（核心包 import 打桩；相对导入重写为工作区绝对路径）。 */
export async function loadHostModule() {
	let code = readFileSync(join(ROOT, "lib", "index.js"), "utf8");
	for (const [pattern, stub] of HOST_STUBS) code = code.replace(pattern, stub);
	code = code.replace(/from "\.\/([^"]+)"/g, (_, mod) => `from ${JSON.stringify(pathToFileURL(join(ROOT, "lib", mod)).href)}`);
	const file = join(tmpdir(), `dsh-agents-usage-host-${process.pid}.mjs`);
	writeFileSync(file, code, "utf8");
	return import(pathToFileURL(file).href);
}

/** 载入 client 模块并物化工厂（window/document/react 全部打桩）。 */
export async function loadClientFactory() {
	let captured = null;
	globalThis.window = { __ModuleLoader__: { load(spec) { captured = spec; } } };
	globalThis.document = {
		createElement: () => ({ style: {}, setAttribute() {}, append() {}, addEventListener() {} }),
		body: { appendChild() {} },
		addEventListener() {},
		removeEventListener() {},
		visibilityState: "visible",
		documentElement: { hasAttribute: () => false }
	};
	const code = readFileSync(join(ROOT, "lib", "client.js"), "utf8");
	const file = join(tmpdir(), `dsh-agents-usage-client-${process.pid}.mjs`);
	writeFileSync(file, code, "utf8");
	await import(pathToFileURL(file).href);
	if (!captured) throw new Error("__ModuleLoader__.load 未被调用");
	const reactStub = {
		createElement: () => null,
		Fragment: Symbol("Fragment"),
		useState: (v) => [typeof v === "function" ? v() : v, () => {}],
		useRef: (v) => ({ current: v }),
		useEffect: () => {},
		useCallback: (f) => f,
		useMemo: (f) => f(),
		useSyncExternalStore: () => null
	};
	const fakeRequire = (spec) => {
		if (spec === "react") return reactStub;
		throw new Error("unexpected require: " + spec);
	};
	const exportsObj = captured.factory(fakeRequire);
	return { id: captured.id, exportsObj };
}

/** 断言小工具：计数失败并在结尾以非零码退出。 */
export function makeAssert() {
	let failed = 0;
	const assert = (cond, label) => {
		console.log((cond ? "PASS " : "FAIL ") + label);
		if (!cond) failed += 1;
	};
	assert.equal = (actual, expected, label) => {
		const ok = actual === expected;
		console.log(`${ok ? "PASS" : "FAIL"} ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`}`);
		if (!ok) failed += 1;
	};
	assert.throws = (fn, label) => {
		try { fn(); console.log(`FAIL ${label} — did not throw`); failed += 1; }
		catch { console.log(`PASS ${label}`); }
	};
	assert.deepEqual = (actual, expected, label) => {
		const ok = JSON.stringify(actual) === JSON.stringify(expected);
		console.log(`${ok ? "PASS" : "FAIL"} ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`}`);
		if (!ok) failed += 1;
	};
	/** 断言 fn 抛出带指定 code 的错误（RemoteError 测试替身同形）。 */
	assert.expectFailure = (fn, code, label) => {
		try { fn(); console.log(`FAIL ${label} — did not throw`); failed += 1; }
		catch (e) {
			const ok = e?.code === code;
			console.log(`${ok ? "PASS" : "FAIL"} ${label}${ok ? "" : ` — got code ${e?.code} (${e?.message})`}`);
			if (!ok) failed += 1;
		}
	};
	assert.summary = () => {
		if (failed > 0) {
			console.error(`${failed} 项断言失败`);
			process.exit(1);
		}
		console.log("ALL PASS");
	};
	return assert;
}
