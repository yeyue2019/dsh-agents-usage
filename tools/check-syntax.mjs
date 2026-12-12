// tools/check-syntax.mjs —— 对 lib/ 与 tools/ 下的全部 .js 做语法检查（node --check）。
// 纯 JS、无构建的项目里，这是「改坏一个文件」最早被发现的时机；npm test 会先跑它。
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
	const full = join(dir, entry.name);
	return entry.isDirectory() ? walk(full) : entry.name.endsWith(".js") ? [full] : [];
});

const files = ["lib", "tools"].flatMap(name => walk(join(root, name)));
let failed = 0;
for (const file of files) {
	const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
	if (result.status !== 0) {
		failed += 1;
		console.error(`语法错误: ${relative(root, file)}\n${String(result.stderr).split("\n").slice(0, 4).join("\n")}`);
	}
}
if (failed) process.exit(1);
console.log(`语法检查通过：${files.length} 个文件`);
