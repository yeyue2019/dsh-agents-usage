// providers/workbuddy/credential.js —— WorkBuddy 单账号国内版登录态（桌面端文件 + 插件自有副本）。
//
// 两条来源，只服务一个账号：
//   1. 桌面端 live auth 文件（只读；≥5.6.0 的令牌字段是 AES-256-GCM 信封，密钥要向已安装的
//      App 现取——上游 at-rest.js，密钥只在进程内存）。
//   2. 插件自有副本 `~/.dsh/workbuddy-account.json`：**封存**（kernel/secret-box：Windows DPAPI /
//      其它平台 AES-256-GCM）后落盘。刷新令牌会轮换，不落盘的话重启即丢、还会和桌面端互相作废，
//      所以 WorkBuddy 必须落盘——但落的是密文（项目红线：先恢复加密层再谈功能）。
//
// 取舍规则：同账号取「最近一次签发」的那份（lastRefreshAtMs，回退 expiresAtMs）；账号不同（uid）
// 以自有副本为准（那是用户在本插件里显式做的登录），「退出登录」清掉副本即回到桌面端账号。
// 不复用上游 WorkBuddyCredentialStore：它是多账号（目录扫描 + 每账号 vault + 明文副本），
// 与单账号口径冲突；这里只用它的纯解析函数。

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { defaultDesktopAuthCandidates, parseWorkBuddyAuth, hasEncryptedCredentialFields, WORKBUDDY_AUTH_FILE_ENV, ENCRYPTED_CREDENTIAL_CODE } from "./upstream/auth.js";
import { readAtRestKey } from "./upstream/at-rest.js";
import { regionOf } from "./upstream/upstream.js";
import { resolveDshHome } from "./upstream/host-peers.js";
import { createSecretBox } from "../../kernel/secret-box.js";
import { failure } from "../../kernel/failure.js";

export const OWN_COPY_BASENAME = "workbuddy-account.json";
/** 距过期不足 5 分钟就先续期（上游同款余量）。 */
const REFRESH_MARGIN_MS = 5 * 60_000;

const DEFAULT_IO = { mkdir, readFile, rename, rm, writeFile };

const freshness = credential => credential.lastRefreshAtMs ?? credential.expiresAtMs ?? 0;
const displayNameOf = credential => credential.displayName ?? credential.enterpriseUserName ?? credential.nickname ?? "";
const isoOf = ms => (typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : undefined);

/** 两份凭据里挑要服务的那份（见文件头的取舍规则）。 */
export function pickCredential(desktop, own) {
	if (desktop === undefined) return own;
	if (own === undefined) return desktop;
	const du = desktop.uid ?? "", ou = own.uid ?? "";
	if (du !== "" && ou !== "" && du !== ou) return own; // 不同账号：自有副本是显式登录
	return freshness(own) >= freshness(desktop) ? own : desktop;
}

export function createWorkBuddyCredentialStore(options = {}) {
	const io = options.io ?? DEFAULT_IO;
	const box = options.box ?? createSecretBox();
	const now = options.now ?? (() => Date.now());
	const ownPath = options.ownPath ?? join(resolveDshHome(), OWN_COPY_BASENAME);
	const candidates = options.candidates ?? defaultDesktopAuthCandidates;
	const readKey = options.readAtRestKey ?? readAtRestKey;
	const env = options.env ?? process.env;
	let cached = undefined, inflight = undefined;

	async function readDesktop() {
		const paths = [env[WORKBUDDY_AUTH_FILE_ENV], ...candidates()].filter(path => typeof path === "string" && path !== "");
		const searched = [];
		for (const path of [...new Set(paths)]) {
			let text;
			try { text = await io.readFile(path, "utf8"); }
			catch (error) { if (error?.code !== "ENOENT") searched.push({ path, outcome: "unreadable" }); continue; }
			let key;
			if (hasEncryptedCredentialFields(text)) {
				try { key = await readKey(); } catch { key = undefined; }
				if (key === undefined) { searched.push({ path, outcome: ENCRYPTED_CREDENTIAL_CODE }); continue; }
			}
			const credential = parseWorkBuddyAuth(text, path, key);
			if (credential === undefined) { searched.push({ path, outcome: "malformed" }); continue; }
			return { state: "signed-in", credential, searched };
		}
		return { state: searched.some(row => row.outcome === ENCRYPTED_CREDENTIAL_CODE) ? "encrypted" : "signed-out", searched };
	}

	async function readOwn() {
		let raw;
		try { raw = await io.readFile(ownPath, "utf8"); } catch { return undefined; }
		try {
			const document = JSON.parse(raw);
			const plaintext = await box.unseal(Buffer.from(String(document?.sealed ?? ""), "base64"));
			const credential = JSON.parse(plaintext);
			if (typeof credential?.accessToken !== "string" || credential.accessToken === "") return undefined;
			return { ...credential, source: "dsh", filePath: ownPath };
		} catch {
			return undefined; // 解不开（换机器/换用户/被篡改）= 没有副本，如实回落到桌面端
		}
	}

	async function writeOwn(credential) {
		const sealed = await box.seal(JSON.stringify({ ...credential, source: "dsh", filePath: ownPath }));
		await io.mkdir(dirname(ownPath), { recursive: true });
		const tmp = `${ownPath}.tmp`;
		await io.writeFile(tmp, JSON.stringify({ version: 1, sealed: sealed.toString("base64") }), { mode: 0o600 });
		await io.rename(tmp, ownPath);
	}

	/** 写入显式登录（OAuth）得到的账号，并成为当前服务的凭据。 */
	async function saveOwn(credential) {
		const next = { ...credential, source: "dsh", filePath: ownPath };
		await writeOwn(next);
		cached = next;
		return next;
	}

	/** 退出：清掉插件自有副本（桌面端登录不受影响）。 */
	async function clearOwn() {
		try { await io.rm(ownPath, { force: true }); } catch { /* 不存在也算成功 */ }
		cached = undefined;
	}

	async function current({ force = false } = {}) {
		// 内存命中：不再读盘（返回形状与读盘分支一致，调用方按 credential 是否存在分支）。
		if (!force && cached !== undefined) return { credential: cached, desktop: { state: "signed-in" } };
		const [desktop, own] = await Promise.all([readDesktop(), readOwn()]);
		const credential = pickCredential(desktop.state === "signed-in" ? desktop.credential : undefined, own);
		return { credential, desktop };
	}

	/**
	 * 取一份可用凭据；临期自动续期（refresh 由调用方给：上游客户端的 refreshToken）。
	 * 续期成功必须落自有副本（refresh token 会轮换）；落盘失败不连累本次请求（内存凭据继续用）。
	 */
	async function resolve({ refresh, force = false } = {}) {
		const { credential, desktop } = await current({ force });
		if (credential === undefined) {
			throw desktop.state === "encrypted"
				? failure("subusage/auth", "WorkBuddy 桌面端的登录文件是加密的，但没取到解密密钥：请确认已安装并登录 WorkBuddy 桌面端（可用 WORKBUDDY_APP_EXECUTABLE 指定路径）")
				: failure("subusage/no-key", "未检测到 WorkBuddy 登录：登录 WorkBuddy 桌面端后点「重新检测」，或在「服务商」里用 OAuth 登录");
		}
		if (regionOf(credential.domain) === "global") throw failure("subusage/auth", "WorkBuddy 凭据属于国际版，本插件只接入国内版：请用国内版桌面端登录或用国内版 OAuth 登录");
		if (credential.expiresAtMs - now() > REFRESH_MARGIN_MS || typeof refresh !== "function" || credential.refreshToken === "") {
			cached = credential;
			return credential;
		}
		if (inflight === undefined) {
			inflight = (async () => {
				const outcome = await refresh(credential);
				const at = now();
				const refreshed = {
					...credential,
					accessToken: outcome.accessToken,
					...(outcome.refreshToken ? { refreshToken: outcome.refreshToken } : {}),
					expiresAtMs: outcome.expiresInSec !== undefined ? at + outcome.expiresInSec * 1000 : credential.expiresAtMs,
					...(outcome.refreshExpiresInSec === undefined ? {} : { refreshExpiresAtMs: at + outcome.refreshExpiresInSec * 1000 }),
					...(outcome.domain ? { domain: outcome.domain } : {}),
					lastRefreshAtMs: at,
					source: "dsh"
				};
				try { await writeOwn(refreshed); }
				catch (error) { console.error("[dsh-agents-usage] workbuddy 凭据副本写入失败（内存凭据继续可用）:", error); }
				return refreshed;
			})().finally(() => { inflight = undefined; });
		}
		try {
			cached = await inflight;
			return cached;
		} catch (error) {
			// 旧令牌还没过期时续期失败不报错，继续用旧令牌；已过期才如实报 auth。
			if (credential.expiresAtMs > now() + 30_000) { cached = credential; return credential; }
			throw failure("subusage/auth", `WorkBuddy 登录已过期且续期失败：${error instanceof Error ? error.message.slice(0, 160) : "续期异常"}`);
		}
	}

	/** 登录态摘要（wire 安全，给 UI / RPC 用；不含令牌）。 */
	async function status({ force = false } = {}) {
		const { credential, desktop } = await current({ force });
		if (credential === undefined) return { state: desktop.state === "encrypted" ? "encrypted" : "signed-out" };
		if (regionOf(credential.domain) === "global") return { state: "wrong-region" };
		return {
			state: "signed-in",
			source: credential.source === "dsh" ? "plugin" : "desktop",
			accountName: displayNameOf(credential),
			...(isoOf(credential.expiresAtMs) === undefined ? {} : { expiresAt: isoOf(credential.expiresAtMs) }),
			...(isoOf(credential.refreshExpiresAtMs) === undefined ? {} : { refreshExpiresAt: isoOf(credential.refreshExpiresAtMs) })
		};
	}

	return { resolve, status, saveOwn, clearOwn, current, ownPath };
}
