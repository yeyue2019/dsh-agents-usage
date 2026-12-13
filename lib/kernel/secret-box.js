// kernel/secret-box.js —— 凭据落盘前的封存（Windows DPAPI / 其它平台 AES-256-GCM）。
//
// 项目红线：新增任何会写秘密的功能前，先恢复加密层。本模块就是那一层——连接器把
// 刷新后的令牌、扫码登录得到的会话写进 `~/.dsh` 之前，一律先过这里。
//
//   Windows：DPAPI（CurrentUser）——密文只能被同一用户在同一台机器上解开；
//   其它平台：AES-256-GCM，密钥是 `~/.dsh/dsh-agents-usage.key`（0600，首次生成）。
//
// DPAPI 的调用形态（系统绝对路径的 powershell.exe、-EncodedCommand、载荷走 stdin、
// 白名单环境变量）参考 Chsw-CC/dsh-connect-doubao-plus（MIT）的 doubao-auth.ts；
// 这里改为**异步** spawn（不阻塞宿主事件循环）、单主路径（失败即抛，不做 P/Invoke 兜底）。
// 封存体带魔数前缀：格式不符/被篡改一律抛错，绝不「解不开就当没有」。

import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const DPAPI_MAGIC = Buffer.from("DSHP1:", "latin1");
const AES_MAGIC = Buffer.from("DSHA1:", "latin1");
const IV_BYTES = 12;
const TAG_BYTES = 16;
const DPAPI_OK_PREFIX = "DSH_DPAPI_OK:";
const BASE64_OUTPUT = /^[A-Za-z0-9+/]+={0,2}$/;

/** 系统自带的 powershell（绝对路径）：走 PATH 会让被劫持的同名程序拿到 stdin 里的秘密。 */
function powershellPath() {
	const root = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
	const direct = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	return existsSync(direct) ? direct : "powershell.exe";
}

/** 交给 DPAPI 助手的环境：白名单（宿主环境里是本机所有 API Key，一个都不该进这个子进程）。 */
function dpapiChildEnv() {
	const env = {};
	for (const name of ["SystemRoot", "windir", "SystemDrive", "ComSpec", "PATH", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH", "OS", "PROCESSOR_ARCHITECTURE"]) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	if (env.SystemRoot === undefined && env.windir !== undefined) env.SystemRoot = env.windir;
	return env;
}

/** 跑一次 DPAPI（protect / unprotect）；异步，stdin 进 base64、stdout 出带前缀的 base64。 */
export function dpapiRun(mode, base64Input, timeoutMs = 30_000) {
	const op = mode === "protect" ? "Protect" : "Unprotect";
	const script = [
		"$ErrorActionPreference = 'Stop'",
		"$ProgressPreference = 'SilentlyContinue'",
		"Add-Type -AssemblyName System.Security",
		"$in = [Console]::In.ReadToEnd()",
		"$bytes = [System.Convert]::FromBase64String($in.Trim())",
		"$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser",
		"try {",
		`  $out = [System.Security.Cryptography.ProtectedData]::${op}($bytes, $null, $scope)`,
		"} catch [System.Security.Cryptography.CryptographicException] {",
		"  [Console]::Out.Write('DPAPI_CALL_FAILED')",
		"  exit 3",
		"}",
		`[Console]::Out.Write('${DPAPI_OK_PREFIX}' + [System.Convert]::ToBase64String($out))`
	].join("\r\n");
	const encoded = Buffer.from(script, "utf16le").toString("base64");
	return new Promise((resolve, reject) => {
		const child = spawn(powershellPath(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { windowsHide: true, env: dpapiChildEnv(), stdio: ["pipe", "pipe", "pipe"] });
		let out = "", err = "";
		const timer = setTimeout(() => { child.kill(); reject(new Error("secret-box: DPAPI helper timed out")); }, timeoutMs);
		child.stdout.setEncoding("utf8"); child.stdout.on("data", chunk => { out += chunk; });
		child.stderr.setEncoding("utf8"); child.stderr.on("data", chunk => { err += chunk; });
		child.on("error", error => { clearTimeout(timer); reject(error); });
		child.on("close", code => {
			clearTimeout(timer);
			const at = out.indexOf(DPAPI_OK_PREFIX);
			if (at >= 0) {
				const payload = out.slice(at + DPAPI_OK_PREFIX.length).trim();
				if (BASE64_OUTPUT.test(payload)) return resolve(Buffer.from(payload, "base64"));
				return reject(new Error("secret-box: malformed DPAPI helper output"));
			}
			if (out.includes("DPAPI_CALL_FAILED")) return reject(new Error("secret-box: DPAPI refused the blob (another user or machine?)"));
			reject(new Error(`secret-box: DPAPI helper exited ${code}${err ? `: ${err.slice(0, 200)}` : ""}`));
		});
		child.stdin.end(base64Input);
	});
}

/**
 * @param options { platform?, io?, run?, keyPath?, home? } —— 全部可注入，测试零外部依赖。
 * @returns {{ seal(text: string): Promise<Buffer>, unseal(blob: Buffer): Promise<string> }}
 */
export function createSecretBox(options = {}) {
	const platform = options.platform ?? process.platform;
	const io = options.io ?? { existsSync, mkdirSync, readFileSync, writeFileSync };
	const run = options.run ?? dpapiRun;
	const keyPath = options.keyPath ?? join(options.home ?? homedir(), ".dsh", "dsh-agents-usage.key");

	let cachedKey;
	function aesKey() {
		// 进程内只取一次：密钥文件写不进去时，seal 与 unseal 也不会各用一把新钥匙（那会互相解不开）。
		if (cachedKey !== undefined) return cachedKey;
		try {
			const existing = io.readFileSync(keyPath);
			if (existing.length === 32) { cachedKey = existing; return cachedKey; }
		} catch { /* 缺失/读不懂/长度不对：下面新建 */ }
		const key = randomBytes(32);
		try {
			io.mkdirSync(dirname(keyPath), { recursive: true });
			io.writeFileSync(keyPath, key, { mode: 0o600 });
		} catch { /* 写不进去也继续用内存里的这把（本进程内自洽；重启后旧密文解不开，如实报未登录） */ }
		cachedKey = key;
		return cachedKey;
	}

	async function seal(text) {
		const plaintext = Buffer.from(String(text), "utf8");
		if (platform === "win32") return Buffer.concat([DPAPI_MAGIC, await run("protect", plaintext.toString("base64"))]);
		const key = aesKey();
		const iv = randomBytes(IV_BYTES);
		const cipher = createCipheriv("aes-256-gcm", key, iv);
		const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
		return Buffer.concat([AES_MAGIC, iv, cipher.getAuthTag(), body]);
	}

	async function unseal(blob) {
		if (!Buffer.isBuffer(blob)) throw new Error("secret-box: sealed blob must be a Buffer");
		if (blob.subarray(0, DPAPI_MAGIC.length).equals(DPAPI_MAGIC)) {
			if (platform !== "win32") throw new Error("secret-box: DPAPI blob cannot be opened on this platform");
			return (await run("unprotect", blob.subarray(DPAPI_MAGIC.length).toString("base64"))).toString("utf8");
		}
		if (!blob.subarray(0, AES_MAGIC.length).equals(AES_MAGIC)) throw new Error("secret-box: unknown sealed format");
		const header = AES_MAGIC.length + IV_BYTES + TAG_BYTES;
		if (blob.length < header) throw new Error("secret-box: sealed blob is truncated");
		let at = AES_MAGIC.length;
		const iv = blob.subarray(at, at + IV_BYTES); at += IV_BYTES;
		const tag = blob.subarray(at, at + TAG_BYTES); at += TAG_BYTES;
		const decipher = createDecipheriv("aes-256-gcm", aesKey(), iv);
		decipher.setAuthTag(tag);
		return Buffer.concat([decipher.update(blob.subarray(at)), decipher.final()]).toString("utf8");
	}

	return { seal, unseal };
}
