// tools/sync-upstream.mjs —— 同步上游时用：把上游的 TypeScript 源文件逐个机械转换成 JavaScript。
//
// 本仓库是纯 JS、无构建：插件运行时不依赖这个脚本，安装也不需要它。只有「把某个上游的新版本
// 搬进 lib/providers/<服务商>/」时才跑一次，之后用 git diff 审阅变化。
//
// 转换用的是 Node 自带的类型擦除（module.stripTypeScriptTypes，Node ≥ 22.13）：
//   - 逐文件独立转换，不打包、不改文件名（只把扩展名 .ts 换成 .js），保留全部注释；
//   - 构造函数参数属性等非擦除语法用 transform 模式处理（其余一律 strip）；
//   - 相对导入的 .ts 后缀改写成 .js；
//   - .d.ts 与 client/ 目录不转（客户端界面由本仓库自己写）。
//
// 已知边界：只做类型擦除，不做类型推断——上游若用不带 type 关键字的「仅类型导入」，擦除后
// 该名字在运行时并不存在，要等真机首次加载时才暴露（报 does not provide an export named …），
// 届时删掉那个导入说明符即可。本地文件之间的这类泄漏本脚本会尽量标出来。
//
// 用法：
//   node tools/sync-upstream.mjs <上游仓库目录> <输出目录> [--only a.ts,b/c.ts] [--drop x.ts,y/*.ts]
// 输出目录里的文件会被覆盖（只写不删）。转换结果只做语法检查，不执行其中任何代码。

import { stripTypeScriptTypes } from "node:module";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (args.length < 2) {
	console.error("用法: node tools/sync-upstream.mjs <上游仓库目录> <输出目录> [--only a.ts,b/c.ts] [--drop x.ts,y/*.ts]");
	process.exit(2);
}
const [repo, outDir] = args;
const flag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1].split(",").map(s => s.trim()).filter(Boolean) : null; };
const only = flag("--only");
const drop = flag("--drop");

const srcRoot = path.join(repo, "src");
const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
	const full = path.join(dir, entry.name);
	return entry.isDirectory() ? walk(full) : [full];
});
const rel = file => path.relative(srcRoot, file).split(path.sep).join("/");
const globToRe = glob => new RegExp("^" + glob.split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "$");

const files = walk(srcRoot)
	.map(file => ({ file, name: rel(file) }))
	.filter(({ name, file }) => /\.ts$/.test(name) && !/\.d\.ts$/.test(name) && !name.startsWith("client/") && fs.statSync(file).isFile())
	.filter(({ name }) => (only === null || only.includes(name)) && !(drop ?? []).some(glob => globToRe(glob).test(name)));

let converted = 0, transformed = 0, syntaxFailures = 0;
const outputs = new Map();
const exportNames = text => {
	const names = new Set();
	for (const m of text.matchAll(/^export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
	for (const m of text.matchAll(/^export\s+(?:async\s+)?(?:function\*?|class|const|let|var)\s+\{([^}]*)\}/gm)) for (const n of m[1].split(",")) { const id = n.trim().split(/[:\s]/)[0]; if (id) names.add(id); }
	for (const m of text.matchAll(/^export\s*\{([^}]*)\}/gm)) for (const n of m[1].split(",")) { const parts = n.trim().split(/\s+as\s+/); const id = (parts[1] || parts[0] || "").trim(); if (id) names.add(id); }
	return names;
};

for (const { file, name } of files) {
	const code = fs.readFileSync(file, "utf8");
	let js;
	try { js = stripTypeScriptTypes(code, { mode: "strip" }); }
	catch { js = stripTypeScriptTypes(code, { mode: "transform" }); transformed += 1; }
	// 相对导入的 .ts 后缀改 .js（静态 from、动态 import()、export … from 三种写法）。
	js = js.replace(/((?:\bfrom|\bimport)\s*\(?\s*['"])(\.{1,2}\/[^'"]+?)\.ts(['"])/g, "$1$2.js$3");
	const target = path.join(outDir, name.replace(/\.ts$/, ".js"));
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, js, "utf8");
	converted += 1;
	outputs.set(name.replace(/\.ts$/, ".js"), { text: js, target });
	const check = spawnSync(process.execPath, ["--check", target], { encoding: "utf8" });
	if (check.status !== 0) { syntaxFailures += 1; console.error(`语法检查失败: ${name}\n${String(check.stderr).split("\n").slice(0, 3).join("\n")}`); }
}

// 本地文件之间残留的「仅类型导入」：被导入的名字在目标文件里没有对应的导出。
const leaks = [];
for (const [name, output] of outputs) {
	const dir = path.posix.dirname(name);
	for (const m of output.text.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/^import\s*\{([^}]*)\}\s*from\s*['"](\.{1,2}\/[^'"]+\.js)['"]/gm)) {
		const target = path.posix.normalize(path.posix.join(dir, m[2]));
		const imported = outputs.get(target);
		if (!imported || /^\s*export\s*\*\s*from/m.test(imported.text)) continue;
		const names = exportNames(imported.text);
		for (const spec of m[1].split(",")) {
			const orig = spec.trim().split(/\s+as\s+/)[0].trim();
			if (orig && !names.has(orig)) leaks.push(`${name} 导入的 ${orig} 在 ${target} 里没有导出`);
		}
	}
}

console.log(`转换 ${converted} 个文件（其中 ${transformed} 个用了 transform 模式）→ ${outDir}`);
if (syntaxFailures) console.error(`${syntaxFailures} 个文件语法检查失败`);
if (leaks.length) console.warn(`可能的仅类型导入泄漏 ${leaks.length} 处（运行时会报 does not provide an export named）：\n  ${leaks.slice(0, 20).join("\n  ")}`);
process.exit(syntaxFailures ? 1 : 0);
