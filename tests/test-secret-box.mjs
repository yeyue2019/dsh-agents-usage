// tests/test-secret-box.mjs —— 内核封存层回归（零外部依赖：io / DPAPI 助手全部注入）。
// 覆盖：AES-256-GCM 往返、随机 IV、篡改/未知格式/换密钥一律拒绝；DPAPI 路径的协议（前缀、base64 载荷、
// protect/unprotect 方向）；非 Windows 不解 DPAPI 密文；Windows 上再跑一次真实 PowerShell 往返。
import { loadLibModule, makeAssert } from "./helpers.mjs";

const assert = makeAssert();
const { createSecretBox } = await loadLibModule("kernel/secret-box.js");

function memoryIo() {
	const files = new Map();
	return {
		files,
		existsSync: path => files.has(path),
		mkdirSync() { },
		readFileSync(path) { const value = files.get(path); if (value === undefined) { const error = new Error("ENOENT"); error.code = "ENOENT"; throw error; } return value; },
		writeFileSync(path, content) { files.set(path, content); }
	};
}

// ── AES-256-GCM（非 Windows 路径）───────────────────────────────────────────
const KEY_PATH = "/virtual/.dsh/dsh-agents-usage.key";
const io = memoryIo();
const box = createSecretBox({ platform: "linux", io, keyPath: KEY_PATH });
const sealed = await box.seal("token-秘密-123");
assert.equal(sealed.subarray(0, 6).toString("latin1"), "DSHA1:", "AES 封存带格式魔数");
assert.equal(await box.unseal(sealed), "token-秘密-123", "AES 往返一致（UTF-8）");
assert.equal(io.files.get(KEY_PATH).length, 32, "首次封存生成 32 字节密钥文件");
assert.equal((await box.seal("token-秘密-123")).equals(sealed), false, "同一明文两次封存密文不同（随机 IV）");

const tampered = Buffer.from(sealed);
tampered[tampered.length - 1] ^= 0xff;
let threw = false;
try { await box.unseal(tampered); } catch { threw = true; }
assert.equal(threw, true, "篡改的密文解不开（认证标签校验）");

threw = false;
try { await box.unseal(Buffer.from("plain text")); } catch { threw = true; }
assert.equal(threw, true, "未知格式拒绝（不「解不开就当没有」）");

const other = createSecretBox({ platform: "linux", io: memoryIo(), keyPath: "/other/key" });
threw = false;
try { await other.unseal(sealed); } catch { threw = true; }
assert.equal(threw, true, "换一把密钥解不开");

// ── DPAPI 路径（注入 run，验证协议）──────────────────────────────────────────
const calls = [];
const dpapi = createSecretBox({
	platform: "win32",
	run: async (mode, base64Input) => {
		calls.push({ mode, base64Input });
		const text = Buffer.from(base64Input, "base64").toString("utf8");
		return mode === "protect" ? Buffer.from(`enc(${text})`) : Buffer.from(text.replace(/^enc\((.*)\)$/, "$1"));
	}
});
const dpapiSealed = await dpapi.seal("wb-token");
assert.equal(dpapiSealed.subarray(0, 6).toString("latin1"), "DSHP1:", "DPAPI 封存带格式魔数");
assert.equal(await dpapi.unseal(dpapiSealed), "wb-token", "DPAPI 往返一致");
assert.equal(calls[0].mode, "protect", "封存走 protect");
assert.equal(calls[0].base64Input, Buffer.from("wb-token").toString("base64"), "protect 收到明文的 base64（走 stdin，不进命令行）");
assert.equal(calls[1].mode, "unprotect", "解封走 unprotect");
assert.equal(calls[1].base64Input, Buffer.from("enc(wb-token)").toString("base64"), "unprotect 收到密文的 base64（不含魔数前缀）");

threw = false;
try { await box.unseal(dpapiSealed); } catch { threw = true; }
assert.equal(threw, true, "非 Windows 平台不解 DPAPI 密文");

// ── 真实 PowerShell 往返（仅 Windows）────────────────────────────────────────
if (process.platform === "win32") {
	const real = createSecretBox({ platform: "win32" });
	const blob = await real.seal("dpapi-roundtrip-测试");
	assert.equal(await real.unseal(blob), "dpapi-roundtrip-测试", "真实 DPAPI（CurrentUser）往返一致");
}

assert.summary();
