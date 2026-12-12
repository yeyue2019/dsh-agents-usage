// tests/run-all.mjs —— 每个测试文件独立进程跑，互不污染；失败计文件数并整体退出非零。
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = fileURLToPath(new URL(".", import.meta.url));
const files = readdirSync(root).filter(f => /^(test|smoke)-.*\.mjs$/.test(f)).sort();
let failed = 0;
for (const file of files) {
	const result = spawnSync(process.execPath, [join(root, file)], { stdio: "inherit" });
	if (result.status !== 0) failed += 1;
}
if (failed > 0) {
	console.error(`\n${failed} 个测试文件失败`);
	process.exit(1);
}
console.log(`\n${files.length} 个测试文件全部通过`);
