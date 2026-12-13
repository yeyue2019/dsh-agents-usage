// tests/helpers.mjs —— 测试公共设施：
// host/client 模块都在闭包里 import 了 DSH 核心包，测试时用 stub 替换后载入，
// 只验证「本插件自身的逻辑」（归一化/级联/wire/设置与服务编排）。
// 归一化模块与 wire-json 是零依赖纯模块，测试可直接 import，无需打桩。
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
const LIB = join(ROOT, "lib");

/** Host 源文件：lib/ 下除客户端入口与分块（client.js / client.<name>.js）之外的全部 .js。 */
export function hostSourceFiles() {
	return sourceFiles().filter(file => !/^client(\.[A-Za-z0-9][A-Za-z0-9._-]*)?\.js$/.test(file));
}
/** 客户端源文件：入口在前，分块按文件名排序。 */
export function clientSourceFiles() {
	return sourceFiles().filter(file => /^client(\.[A-Za-z0-9][A-Za-z0-9._-]*)?\.js$/.test(file))
		.sort((a, b) => (a === "client.js" ? -1 : b === "client.js" ? 1 : a.localeCompare(b)));
}
function sourceFiles() {
	const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
		const full = join(dir, entry.name);
		return entry.isDirectory() ? walk(full) : entry.name.endsWith(".js") ? [relative(LIB, full).split("\\").join("/")] : [];
	});
	return walk(LIB);
}

const HOST_STUBS = {
	"@deepseek-ai/dsh-typert-protocol": `
// RemoteError 必须全镜像共享同一个类（kernel 从这里导入后重导，service/fetch 等处 instanceof
// 判定不能出现第二个类），所以挂到 globalThis 做单例。
globalThis.__TestRemoteError ??= class RemoteError extends Error { constructor(code, message, details) { super(message); this.code = code; this.details = details; } };
const RemoteError = globalThis.__TestRemoteError;
class TypertRemoteService { constructor(ctx, key) { if (typeof key !== 'string' || !key) throw new Error('bad serviceKey'); this.ctx = ctx; } }`,
	// credentialRef 桩：凭据引用名就是 env 变量名。
	"@deepseek-ai/dsh-credentials": `
const credentialRef = (name) => ({ kind: 'env', name });`,
	// LaunchEnvironmentSnapshot.get 的真实契约是返回 { value, source }；桩只返裸字符串会让
	// 「启动环境」这一档静默失效，测出来的永远是没有环境变量的世界。
	"@deepseek-ai/dsh-launch-environment": `
const launchEnvironmentOf = (ctx) => ({ get: (k) => { const value = ctx.__env?.[k]; return typeof value === 'string' ? { value, source: 'process' } : value; } });`,
	// 连接器上游（lib/providers/trae/upstream/）用到的官方包桩：真实现由 DSH 宿主提供，测试里
	// 文件锁退化为直跑、原子写退化为普通写、家目录退化为临时目录；llm 两包只被 adapter.js 引用
	// （连接器链路不经过它，桩只为镜像完整）。桩体整段替换 import 语句，因此可以带顶层 import。
	"@deepseek-ai/dsh-atomic-write": `
import { writeFileSync as stubWrite, renameSync as stubRename, mkdirSync as stubMkdir } from 'node:fs';
const writeFileAtomic = (path, data, options = {}) => {
	stubMkdir(String(path).split(/[\\\\/]/).slice(0, -1).join("/") || ".", { recursive: true });
	const tmp = path + ".tmp";
	stubWrite(tmp, data, options);
	stubRename(tmp, path);
};
const withFileLock = (path, fn) => fn();`,
	"@deepseek-ai/dsh-home-paths": `
import { tmpdir as stubTmpdir } from 'node:os';
const resolveDshHome = () => process.env.DSH_TEST_HOME ?? stubTmpdir();`,
	"@deepseek-ai/dsh-llm": `
const ReasoningEffortId = { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };
const resolveRetryPolicy = () => ({ attempts: 0 });`,
	"@deepseek-ai/dsh-llm-pi-ai": `
class PiAiAdapter { constructor(options) { Object.assign(this, options ?? {}); } }`,
	// pi-ai 桩：createProvider 透传（adapter 只消费 id/models/auth/api）；lazy 子路径返回空 api 对象。
	"@earendil-works/pi-ai": `
const createProvider = (options) => ({ ...options, models: options.models ?? [] });
const isContextOverflow = () => false;
const createAssistantMessageEventStream = () => ({ });
`,
	"@earendil-works/pi-ai/api/openai-completions.lazy": `
const openAICompletionsApi = () => ({ kind: 'openai-completions' });
`
};

/**
 * 把 lib/ 下的 Host 源文件整体镜像到临时目录（目录结构与相对 import 原样保留），
 * 仅把 @deepseek-ai/* 的 import 换成桩体（桩体整段替换 import 语句，可带顶层 import）。
 * filter 可选：只镜像命中的相对路径。
 * @returns 镜像根目录（镜像里保留 lib/ 一层，import 时指向 <root>/lib/<file>）。
 */
export function mirrorLib(filter = () => true) {
	const mirror = mkdtempSync(join(tmpdir(), "dsh-agents-usage-host-"));
	for (const file of hostSourceFiles()) {
		if (!filter(file)) continue;
		let code = readFileSync(join(LIB, file), "utf8");
		// 上游转换件（单引号）与自研件（双引号）都要打桩。
		code = code.replace(/import \{([^}]+)\} from (["'])(@deepseek-ai\/[^"']+|@earendil-works\/pi-ai(?:\/api\/openai-completions\.lazy)?)\2;?/g, (_, names, _quote, pkg) => {
			const stub = HOST_STUBS[pkg];
			if (stub === undefined) throw new Error(`host 源文件 ${file} 引入了未打桩的核心包：${pkg}`);
			return stub;
		});
		const target = join(mirror, "lib", file);
		mkdirSync(join(target, ".."), { recursive: true });
		writeFileSync(target, code, "utf8");
	}
	return mirror;
}

// 同一进程共享一个镜像：两次载入同一模块必须得到同一个类实例（instanceof 判定依赖它）。
let sharedMirror;
function mirrorOnce() {
	sharedMirror ??= mirrorLib();
	return sharedMirror;
}

/** 载入 host：镜像整棵 lib/ 后 import index.js。 */
export async function loadHostModule() {
	return import(pathToFileURL(join(mirrorOnce(), "lib", "index.js")).href);
}

/** 载入 host 树里的任意模块（走同一套镜像打桩；rel 相对 lib/）。 */
export async function loadLibModule(rel) {
	return import(pathToFileURL(join(mirrorOnce(), "lib", rel)).href);
}

const DEFAULT_REACT = {
	createElement: () => null,
	Fragment: Symbol("Fragment"),
	useState: (v) => [typeof v === "function" ? v() : v, () => {}],
	useRef: (v) => ({ current: v }),
	useEffect: () => {},
	useCallback: (f) => f,
	useMemo: (f) => f(),
	useSyncExternalStore: () => null
};

/**
 * 载入 client：入口与分块都是 `window.__ModuleLoader__.load({...})` 的注册脚本，这里按真实加载器的
 * 语义物化——入口工厂同步执行；分块经 require.async("./client.<name>.js") 按需物化并记忆。
 * @param react 离线 react 桩（渲染测试传自己的），缺省是不可渲染的最小桩。
 */
export async function loadClientModules(react = DEFAULT_REACT) {
	const registrations = new Map(); // "client.js" | "client.<name>.js" → 注册对象
	globalThis.window = { __ModuleLoader__: { load(spec) { registrations.set(spec.chunk ?? "client.js", spec); } } };
	globalThis.document ??= {
		createElement: () => ({ style: {}, setAttribute() {}, append() {}, addEventListener() {} }),
		body: { appendChild() {} },
		addEventListener() {},
		removeEventListener() {},
		visibilityState: "visible",
		documentElement: { hasAttribute: () => false }
	};
	for (const file of clientSourceFiles()) {
		const copy = join(tmpdir(), `dsh-agents-usage-${file.replace(/[.]/g, "-")}-${process.pid}.mjs`);
		writeFileSync(copy, readFileSync(join(LIB, file), "utf8"), "utf8");
		await import(pathToFileURL(copy).href);
	}
	const entry = registrations.get("client.js");
	if (!entry) throw new Error("__ModuleLoader__.load 未注册 client.js 入口");
	const materialized = new Map();
	const materialize = spec => {
		if (!materialized.has(spec)) materialized.set(spec, spec.factory(require));
		return materialized.get(spec);
	};
	const require = spec => {
		if (spec === "react") return react;
		throw new Error("unexpected require: " + spec);
	};
	require.async = async spec => {
		const name = String(spec).replace(/^\.\//, "");
		const chunk = registrations.get(name);
		if (!chunk) throw new Error(`require.async(${spec})：分块未注册（文件需命名为 client.<name>.js）`);
		return materialize(chunk);
	};
	return {
		/** 入口注册对象（id / factory）。 */
		entry,
		/** 按文件名取分块注册对象（未注册返回 undefined）。 */
		chunk: name => registrations.get(name),
		/** 物化入口并返回其 exports。 */
		exports: () => materialize(entry),
		require
	};
}

/** 兼容旧测试：载入 client 入口并物化工厂（不涉及分块）。 */
export async function loadClientFactory() {
	const modules = await loadClientModules();
	return { id: modules.entry.id, exportsObj: modules.exports(), modules };
}

/**
 * 离线渲染设施（零 DOM）：createElement 造纯树；hooks 用「按组件类型记忆的 cell」模拟，
 * 够驱动一次点击（setState 改 cell，再渲染一次看到新状态）。函数组件直接调用，宿主元素递归成可断言的树。
 */
export function createRenderHarness() {
	const h = (type, props, ...children) => ({ type, props: { ...(props ?? {}), ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}) } });
	const cellsByType = new Map();
	let active = null, cursor = 0;
	const react = {
		createElement: h,
		useState(init) {
			const i = cursor++, cells = active;
			if (!(i in cells)) cells[i] = typeof init === "function" ? init() : init;
			return [cells[i], next => { cells[i] = typeof next === "function" ? next(cells[i]) : next; }];
		},
		useRef(init) {
			const i = cursor++;
			if (!(i in active)) active[i] = { current: init };
			return active[i];
		},
		// 离线渲染也执行 effect（挂载即跑一次回调）：分块的数据加载、store 的 activate 都在
		// effect 里，不跑就测不到「加载后」的状态。清理函数被忽略；常驻定时器由测试自行打桩。
		useEffect(fn) { try { fn?.(); } catch (error) { console.error("[render-harness] effect failed:", error); } },
		useSyncExternalStore(subscribe, getSnapshot) { return getSnapshot(); }
	};
	function render(node) {
		if (node === null || node === undefined || typeof node === "boolean") return null;
		if (typeof node !== "object") return String(node);
		if (Array.isArray(node)) return node.map(render);
		if (typeof node.type === "function") {
			let cells = cellsByType.get(node.type);
			if (!cells) { cells = []; cellsByType.set(node.type, cells); }
			active = cells; cursor = 0;
			return render(node.type(node.props));
		}
		return { type: node.type, key: node.props.key, props: node.props, children: render(node.props.children ?? null) };
	}
	const textOf = node => typeof node === "string" ? node
		: Array.isArray(node) ? node.map(textOf).join("")
			: node && typeof node === "object" ? textOf(node.children) : "";
	const findAll = (node, pred, out = []) => {
		if (!node || typeof node !== "object") return out;
		if (Array.isArray(node)) { for (const item of node) findAll(item, pred, out); return out; }
		if (pred(node)) out.push(node);
		findAll(node.children, pred, out);
		return out;
	};
	const keysUnique = (tree, assert, label) => {
		const keys = findAll(tree, node => node.key !== undefined).map(node => node.key);
		assert.equal(new Set(keys).size, keys.length, `${label}：节点 key 不重复`);
	};
	return { react, h, render, textOf, findAll, keysUnique, reset: () => cellsByType.clear() };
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
