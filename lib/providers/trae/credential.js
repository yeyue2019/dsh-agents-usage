// providers/trae/credential.js —— Trae 单账号国内版登录态读取（只读，不落盘）。
//
// 登录态只来自本机 Trae CN 桌面端（storage.json）或 CLI 的裸 JWT；没有扫码/浏览器登录，
// 未登录的指引是「登录 Trae 桌面端后点重新检测」。刷新后的令牌只放内存（与现役桥一致的取舍），
// 进程重启重新读桌面端文件——绝不写 Trae 自己的 storage.json，也不落自有副本。
// 这里不复用上游的 TraeCredentialStore（多账号 + 自有副本落盘），单账号只需要薄薄一层。

import { readFile } from "node:fs/promises";
import { traeStorageCandidates, traeCliCandidates, TRAE_CLI_TOKEN_FILENAME } from "./upstream/paths.js";
import { parseTraeStorageDocument, parseTraeCliToken } from "./upstream/decrypt.js";
import { normalizeTraeCredential } from "./upstream/auth.js";
import { readTraeIdentity, readTraeCliIdentity } from "./upstream/identity.js";
import { regionOfCredential } from "./upstream/region.js";

/**
 * 读一次本机 Trae CN 登录态。
 * 返回 { state, ... }：signed-in（带 credential/identity，供其它模块用）、signed-out、error。
 * io 可注入（测试）；region 锁定国内版——新加坡/美国凭据按「不支持」如实报告，不发请求。
 */
export async function readTraeCnLogin(options = {}) {
	const platform = options.platform ?? process.platform;
	const home = options.home ?? (await import("node:os")).homedir();
	const env = options.env ?? process.env;
	const readFileImpl = options.readFile ?? readFile;
	const searched = [];
	// 桌面端候选在前（storage.json），CLI 候选兜底（trae-jwt-token）；只认国内版 edition。
	const candidates = [
		...traeStorageCandidates(platform, home, env),
		...traeCliCandidates(platform, home, env)
	].filter(candidate => candidate.edition === "cn");
	for (const candidate of candidates) {
		let text;
		try {
			text = await readFileImpl(candidate.path, "utf8");
		} catch (error) {
			if (!(error && typeof error === "object" && error.code === "ENOENT")) searched.push({ path: candidate.path, source: candidate.source, outcome: "unreadable" });
			continue;
		}
		try {
			const credential = candidate.source === "cli"
				? cliCredentialOf(text)
				: normalizeTraeCredential(parseTraeStorageDocument(text), candidate.edition, "desktop");
			if (credential === undefined) {
				searched.push({ path: candidate.path, source: candidate.source, outcome: "malformed" });
				continue;
			}
			const region = regionOfCredential(credential);
			if (region !== "cn") {
				return { state: "error", reason: `Trae 凭据属于 ${region === "us" ? "美国" : "国际"}区，本插件只接入国内版；请用 Trae CN 登录`, searched };
			}
			const identity = candidate.source === "cli"
				? await readTraeCliIdentity("cn", { platform, home, env })
				: await readTraeIdentity(candidate, { platform, home, env });
			return {
				state: "signed-in", credential, identity,
				source: candidate.source, path: candidate.path, region, searched
			};
		} catch (error) {
			searched.push({ path: candidate.path, source: candidate.source, outcome: error instanceof Error ? error.message.slice(0, 200) : "parse-failed" });
		}
	}
	return { state: "signed-out", searched };
}

/** CLI 裸 JWT → 凭据（edition 固定 cn；identity 单独读）。 */
function cliCredentialOf(text) {
	const parsed = parseTraeCliToken(text);
	return normalizeTraeCredential({
		token: parsed.accessToken,
		userId: parsed.userId,
		...(parsed.expiresAtMs === undefined ? {} : { expiredAt: parsed.expiresAtMs })
	}, "cn", "cli");
}

/** 登录态摘要（wire 安全，给 UI / RPC 用；不含 token 本体）。 */
export function loginSummary(login, nowMs) {
	if (login.state === "signed-in") {
		const expiresAt = typeof login.credential.expiresAtMs === "number" && login.credential.expiresAtMs > 0
			? new Date(login.credential.expiresAtMs).toISOString()
			: undefined;
		return {
			state: "signed-in",
			source: login.source,
			accountName: login.credential.accountName ?? "",
			edition: login.credential.edition,
			region: login.region,
			...(expiresAt === undefined ? {} : { expiresAt }),
			...(typeof login.identity?.deviceId === "string" && login.identity.deviceId ? {} : {}),
			expired: typeof login.credential.expiresAtMs === "number" && login.credential.expiresAtMs > 0 && login.credential.expiresAtMs < nowMs
		};
	}
	if (login.state === "error") return { state: "error", reason: login.reason };
	return { state: "signed-out" };
}
