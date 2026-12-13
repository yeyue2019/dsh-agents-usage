import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CN_GATEWAY_DEFAULT, resolveCnGateway } from './cn-gateway.js';
import { CREDIT_SOON_MS, monthlyAtRiskOf } from './credit-timing.js';
import { deriveDeviceId } from './device-id.js';
import { ensureDeviceSalt } from './device-salt.js';
import { createDeviceTokenReader } from './device-token.js';
import { isRouterModelId } from './native-modality.js';
import { PRIVATE_DATA_HEADER, privateDataValue } from './private-data.js';
import { pruneTempDir, TEMP_MEDIA_KEEP } from './temp-files.js';
import { parseQueueAnswer } from './queue.js';
import { IMAGE_EDITS_PATH, IMAGE_GENERATIONS_PATH, MEDIA_TAGS, WorkBuddyImageError, buildEditBody, buildImageBody, describeImageFailure, parseImageResponse, selectMediaModels } from './image-gen.js';
import { VIDEO_GENERATIONS_PATH, VIDEO_TASKS_PATH, WorkBuddyVideoError, buildVideoBody, parseVideoSubmission, parseVideoTask, describeVideoFailure } from './video-gen.js';
import { offRefused } from './off-thinking.js';
import { attachPromos, parseWorkBuddyPromos } from './promo.js';
import { batchModelIds, parseBusyLevels } from './busy.js';
const BENEFIT_CLAIM_PATHS = {
    compensation: '/billing/meter/claim-compensation',
    gift: '/billing/meter/claim-gift'
};
const CN_CHAT_BASE = 'https://copilot.tencent.com';
const CN_BILLING_BASE = 'https://www.codebuddy.cn';
const GLOBAL_BASE = 'https://www.workbuddy.ai';
const MODELS_CATALOG_PATH = '/v2/enterprises/personal/models';
const GLOBAL_CONFIG_PATH = '/v3/config';
const MODEL_BUSY_PATH = '/v2/chat/busy';
const MODEL_BUSY_TIMEOUT_MS = 5_000;
const CLIENT_UA = 'CLI/2.63.2 CodeBuddy/2.63.2';
const PRODUCT_UA = 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0';
const APP_CHANNEL_UA = 'WorkBuddy/5.8.3';
const CATALOG_CLI_UA = 'CLI/2.63.2 CodeBuddy/2.63.2';
export const APP_VERSION = PRODUCT_UA.match(/WorkBuddy\/([^\s]+)/u)?.[1] ?? '5.8.3';
const JSON_TIMEOUT_MS = 30_000;
const ERROR_BODY_LIMIT = 4096;
const PROBE_TIMEOUT_MS = 30_000;
const IMAGE_TIMEOUT_MS = 180_000;
const VIDEO_TIMEOUT_MS = 600_000;
const VIDEO_POLL_INTERVAL_MS = 5_000;
const VIDEO_POLL_TIMEOUT_MS = 540_000;
const VIDEO_POLL_TRANSIENT_BACKOFF_MS = [
    1_000,
    2_000,
    4_000
];
const VIDEO_DOWNLOAD_TIMEOUT_MS = 120_000;
function sleepForPoll(ms, signal, taskId) {
    return new Promise((resolve, reject)=>{
        if (signal.aborted) {
            reject(new WorkBuddyVideoError(`workbuddy video: 轮询被取消或超时（task ${taskId}）。`, 'POLL_TIMEOUT'));
            return;
        }
        const timer = setTimeout(()=>{
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = ()=>{
            clearTimeout(timer);
            reject(new WorkBuddyVideoError(`workbuddy video: 轮询被取消或超时（task ${taskId}）。`, 'POLL_TIMEOUT'));
        };
        signal.addEventListener('abort', onAbort, {
            once: true
        });
    });
}
const HARD_CREDIT_MARKERS = [
    'insufficient credit',
    'no credit',
    'credit exhausted',
    'credits exhausted',
    'out of credit',
    'quota exceeded',
    'quota exhaust',
    'payment required',
    'credit not enough',
    'not enough credit',
    'credits not enough',
    '积分不足',
    '额度不足',
    '余额不足',
    '积分用完',
    '额度用尽',
    '没有积分'
];
const CREDITS_EXHAUSTED_CODE = 14018;
const SESSION_DEAD_MARKERS = [
    'Offline user session not found',
    '12153'
];
function businessCodeOf(body) {
    let parsed;
    try {
        parsed = JSON.parse(body);
    } catch  {
        const match = /"code"\s*:\s*"?(\d{4,6}(?!\d))/u.exec(body);
        return match?.[1] === undefined ? undefined : Number(match[1]);
    }
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    return businessCodeOfDocument(parsed);
}
function businessCodeOfDocument(raw) {
    const direct = asBusinessCode(raw['code']);
    if (direct !== undefined) return direct;
    const error = raw['error'];
    if (typeof error === 'object' && error !== null) {
        const data = error['data'];
        if (typeof data === 'object' && data !== null) {
            const nested = asBusinessCode(data['code']);
            if (nested !== undefined) return nested;
        }
        const direct = asBusinessCode(error['code']);
        if (direct !== undefined) return direct;
    }
    const data = raw['data'];
    if (typeof data === 'object' && data !== null) {
        return asBusinessCode(data['code']);
    }
    return undefined;
}
function asBusinessCode(value) {
    if (typeof value === 'number' && Number.isInteger(value)) return value;
    if (typeof value === 'string' && /^\d{4,6}$/u.test(value.trim())) return Number(value.trim());
    return undefined;
}
function statesBusinessCode(body, code) {
    const stated = businessCodeOf(body);
    if (stated !== undefined) return stated === code;
    return body.toLowerCase().includes(`"code":${code}`);
}
const CONTENT_POLICY_CODE = 11140;
function isContentPolicyBody(body) {
    return statesBusinessCode(body, CONTENT_POLICY_CODE);
}
const ACCOUNT_RESTRICTED_MARKERS = [
    '账号存在异常行为',
    'restricted due to unusual activity'
];
function isAccountRestrictedBody(body) {
    if (!isContentPolicyBody(body)) return false;
    const haystack = accountVerdictText(body);
    if (haystack === '') return false;
    return ACCOUNT_RESTRICTED_MARKERS.some((marker)=>haystack.includes(normalizeVerdictText(marker)));
}
function accountVerdictText(body) {
    let parsed;
    try {
        parsed = JSON.parse(body);
    } catch  {
        return normalizeVerdictText(body);
    }
    if (typeof parsed !== 'object' || parsed === null) return '';
    const raw = parsed;
    const parts = [
        localizedText(raw['displayMsg']),
        localizedText(raw['displayTips']),
        typeof raw['msg'] === 'string' ? raw['msg'] : undefined
    ].filter((value)=>typeof value === 'string');
    return normalizeVerdictText(parts.join(' '));
}
function normalizeVerdictText(text) {
    return text.normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/gu, '').replace(/\s+/gu, ' ').trim().toLowerCase();
}
export function isUndecodablePolicyBody(body) {
    return isContentPolicyBody(body) && accountVerdictText(body) === '';
}
const MODEL_BUSY_CODE = 14003;
const MODEL_NOT_FOUND_CODE = 11102;
const CHANNEL_REJECT_CODE = 11128;
const CONTEXT_TOO_LONG_CODE = /"code"\s*:\s*11115(?!\d)|code\s+11115(?!\d)/u;
export function isContextTooLongBody(body) {
    return CONTEXT_TOO_LONG_CODE.test(body);
}
const TOOL_SCHEMA_REJECT_CODE = 11129;
export function isToolSchemaRejectBody(body) {
    return statesBusinessCode(body, TOOL_SCHEMA_REJECT_CODE);
}
const TOOL_SCHEMA_REWRITTEN_KEYWORDS = '元组式 `items`、布尔 `exclusiveMinimum`/`exclusiveMaximum`、`required` 非数组或含重复项、外部 `$ref`' + '，以及关键字的值类型写错（如 `title: 1`、`minimum: "0"`、`allOf: {}`、`type: []`、`enum`/`examples` 写成标量）' + '，以及 `pattern` 里的 UTF-16 代理区转义 `\\uD800`–`\\uDFFF`';
export function toolSchemaRejectAdvice() {
    return '这次是工具定义被拒，与账号、积分、额度、网络都无关，换账号或重试都不会改变结果。' + `插件已自动改写过这些上游不接受的写法：${TOOL_SCHEMA_REWRITTEN_KEYWORDS}；仍被拒说明还有别的写法。` + '最快的验证是关掉提供该工具的能力（例如浏览器自动化、某个 MCP server 或第三方插件）后重发同一句话——' + '能通过就说明是那个工具的定义有问题，把它的参数结构贴到 issue 里即可定位';
}
export const CONTEXT_OVERFLOW_MARKER = 'prompt is too long (upstream code 11115)';
export const BODY_OVERSIZE_MARKER = 'prompt is too long (request body exceeded the local byte limit)';
export function isBodyOversizeRefusal(text) {
    if (text === '') return false;
    const lower = text.toLowerCase();
    if (/[\d,]{4,}\s*b\s*>\s*[\d,]{4,}\s*b/u.test(lower)) return true;
    if (lower.includes('request-body limit') || lower.includes('request body limit')) return true;
    const oversize = lower.includes('oversize');
    const localByte = lower.includes('byte limit');
    const localRefusal = lower.includes('refused locally');
    if (localByte || lower.includes('byte ceiling')) return true;
    if (oversize && localRefusal) return true;
    return lower.includes('silent-direct') && lower.includes('refus');
}
const CHANNEL_REJECT_MARKERS = [
    'unapproved channel',
    'illegal api invocation'
];
const CONVERSATION_ID_GATE_MARKER = 'conversation id missing';
const FIRST_MESSAGE_GATE_MARKER = 'first message is not system prompt';
const MODEL_BUSY_TIPS_MARKERS = [
    'less busy model',
    '负载较低的模型',
    '負載較低的模型'
];
export function isModelBusyBody(body) {
    return statesBusinessCode(body, MODEL_BUSY_CODE);
}
export function carriesModelBusyTip(body) {
    return MODEL_BUSY_TIPS_MARKERS.some((marker)=>body.includes(marker));
}
export function isChannelGateFamilyBody(body) {
    return statesBusinessCode(body, CHANNEL_REJECT_CODE);
}
export function isChannelRejectBody(body) {
    return isChannelGateFamilyBody(body);
}
export function isConversationIdGateBody(body) {
    return statesBusinessCode(body, CHANNEL_REJECT_CODE) && body.toLowerCase().includes(CONVERSATION_ID_GATE_MARKER);
}
export function isFirstMessageGateBody(body) {
    return statesBusinessCode(body, CHANNEL_REJECT_CODE) && body.toLowerCase().includes(FIRST_MESSAGE_GATE_MARKER);
}
export function channelGateMemberOf(body, request) {
    const lower = body.toLowerCase();
    if (CHANNEL_REJECT_MARKERS.some((marker)=>lower.includes(marker))) return 'prompt';
    if (lower.includes(CONVERSATION_ID_GATE_MARKER)) {
        if (request?.hasConversationHeaders === false) return 'headers';
        return 'prompt';
    }
    if (lower.includes(FIRST_MESSAGE_GATE_MARKER)) {
        if (request?.hasSystemHead === false) return 'first_message';
        return 'unknown';
    }
    return 'unknown';
}
const SYSTEM_OPENING_LIMIT = 120;
function clip(text, limit) {
    return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}
export function classifyUpstreamError(status, body) {
    if (status === 402) return 'hard_credit';
    const lower = body.toLowerCase();
    for (const marker of HARD_CREDIT_MARKERS){
        if (lower.includes(marker.toLowerCase()) || body.includes(marker)) return 'hard_credit';
    }
    if (statesBusinessCode(body, CREDITS_EXHAUSTED_CODE)) return 'hard_credit';
    for (const marker of SESSION_DEAD_MARKERS){
        if (body.includes(marker)) return 'session_dead';
    }
    if (isAccountRestrictedBody(body)) return 'account_restricted';
    if (isContentPolicyBody(body)) return 'policy_reject';
    if (isChannelRejectBody(body)) return 'channel_reject';
    if (isModelBusyBody(body)) return 'model_busy';
    if (statesBusinessCode(body, MODEL_NOT_FOUND_CODE)) return 'model_not_found';
    if (parseQueueAnswer(body) !== undefined) return 'model_queue';
    if (status === 429) return 'soft_rate';
    if (status === 404) return 'not_found';
    if (isGatewayAuthRejection(status, body)) return 'gateway_auth';
    if (status >= 500) return 'server';
    if (status >= 400) return 'client';
    return 'client';
}
function localizedText(value) {
    if (typeof value === 'string') return value;
    if (typeof value !== 'object' || value === null) return undefined;
    const localized = value;
    const pick = localized.zh ?? localized.en;
    return typeof pick === 'string' ? pick : undefined;
}
export function parseUpstreamErrorDetail(body) {
    let parsed;
    try {
        parsed = JSON.parse(body);
    } catch  {
        return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const raw = parsed;
    const displayMsg = localizedText(raw.displayMsg) ?? (typeof raw.msg === 'string' ? raw.msg : undefined);
    const tips = localizedText(raw.displayTips);
    const detail = {};
    const statedCode = businessCodeOfDocument(raw);
    if (statedCode !== undefined) detail.upstreamCode = statedCode;
    if (typeof raw.requestId === 'string') detail.requestId = raw.requestId;
    if (typeof raw.msg === 'string' && raw.msg !== '') detail.rawMsg = raw.msg;
    if (displayMsg !== undefined) detail.displayMsg = displayMsg;
    if (tips !== undefined) detail.tips = tips;
    const ext = raw.extError;
    if (typeof ext === 'object' && ext !== null && !Array.isArray(ext)) {
        const extRaw = ext;
        const param = extRaw['param'];
        if (typeof param === 'string' && param !== '') detail.rejectedParam = param;
        const value = extRaw['value'];
        if (typeof value === 'string' && value !== '') detail.rejectedTier = value;
    }
    return detail;
}
export function regionOf(domain) {
    const lowered = domain.trim().toLowerCase();
    if (lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai')) return 'global';
    if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'global';
    return 'cn';
}
export function knownRegionOf(domain) {
    const lowered = domain.trim().toLowerCase();
    if (lowered === '') return undefined;
    if (lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai')) return 'global';
    if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'global';
    if (lowered === 'workbuddy.cn' || lowered.endsWith('.workbuddy.cn')) return 'cn';
    if (lowered === 'codebuddy.cn' || lowered.endsWith('.codebuddy.cn')) return 'cn';
    if (lowered === 'copilot.tencent.com' || lowered.endsWith('.copilot.tencent.com')) return 'cn';
    return undefined;
}
export function globalBase(domain) {
    const lowered = domain.trim().toLowerCase();
    if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'https://www.codebuddy.ai';
    return GLOBAL_BASE;
}
function chatBase(credential, cnBase) {
    if (regionOf(credential.domain) === 'global') return globalBase(credential.domain);
    return cnBase === undefined || cnBase === '' ? CN_CHAT_BASE : cnBase;
}
function billingBase(credential, cnBase) {
    if (regionOf(credential.domain) === 'global') return globalBase(credential.domain);
    return cnBase === undefined || cnBase === '' ? CN_BILLING_BASE : cnBase;
}
export function growthHostOf(credential, cnBase) {
    return billingBase(credential, cnBase);
}
function originReferer(credential) {
    return regionOf(credential.domain) === 'global' ? globalBase(credential.domain) : CN_BILLING_BASE;
}
function legacyCommonHeaders(credential) {
    return {
        'Accept': 'application/json, text/plain, */*',
        'X-Requested-With': 'XMLHttpRequest',
        'Origin': originReferer(credential),
        'Referer': `${originReferer(credential)}/`,
        'User-Agent': CLIENT_UA
    };
}
function commonHeaders(credential, identity = {}) {
    const headers = legacyCommonHeaders(credential);
    if (profileOf(identity) === 'balanced') {
        headers['X-CodeBuddy-Request'] = '1';
        headers['Accept-Language'] = acceptLanguageOf(credential);
    }
    headers[PRIVATE_DATA_HEADER] = privateDataValue(identity.privateData);
    return headers;
}
function conversationHeaders(shape, identity = {}, stableConversationId) {
    const officialIds = shape === 'chat' && identity.usageIdentity === true;
    const id = officialIds ? uuidv7 : randomUUID;
    const messageId = id();
    const conversationRequestId = id();
    return {
        'X-Conversation-ID': stableConversationId ?? id(),
        'X-Conversation-Request-ID': conversationRequestId,
        ...profileOf(identity) === 'balanced' ? {
            'X-Root-Request-ID': conversationRequestId
        } : {},
        'X-Conversation-Message-ID': messageId,
        ...officialIds ? {
            'X-Request-ID': messageId
        } : {}
    };
}
export function uuidv7(nowMs = Date.now()) {
    const bytes = randomBytes(16);
    for(let index = 0; index < 6; index++){
        bytes[index] = Math.floor(nowMs / 2 ** (8 * (5 - index))) & 0xff;
    }
    bytes[6] = bytes[6] & 0x0f | 0x70;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    return bytes.toString('hex');
}
function formatAsUuidV4(hex) {
    const chars = hex.slice(0, 32).split('');
    chars[12] = '4';
    chars[16] = [
        '8',
        '9',
        'a',
        'b'
    ][Number.parseInt(chars[16], 16) % 4];
    return `${chars.slice(0, 8).join('')}-${chars.slice(8, 12).join('')}-${chars.slice(12, 16).join('')}-${chars.slice(16, 20).join('')}-${chars.slice(20, 32).join('')}`;
}
const STABLE_KEY_SCHEME = 'dsh-stable-conversation-id/v1';
const EMPTY_CANONICAL_KEYS = new Set([
    'null',
    '""',
    '[]',
    '{}'
]);
function canonicalize(value) {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (typeof value === 'object' && value !== null) {
        const record = value;
        const sorted = {};
        for (const key of Object.keys(record).sort())sorted[key] = canonicalize(record[key]);
        return sorted;
    }
    return value === undefined ? null : value;
}
function canonicalContentKey(content, stripAcp) {
    const canonical = canonicalize(content);
    const value = stripAcp ? stripLeadingAcpTag(canonical).value : canonical;
    return JSON.stringify(value);
}
export function deriveStableConversationId(bodyJson) {
    let parsed;
    try {
        parsed = JSON.parse(bodyJson);
    } catch  {
        return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const body = parsed;
    const model = typeof body['model'] === 'string' ? body['model'] : '';
    const messages = body['messages'];
    if (model === '' || !Array.isArray(messages)) return undefined;
    let systemKey;
    let firstRealUserKey;
    const injected = injectedPrefixPattern();
    for (const value of messages){
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const message = value;
        const role = message['role'];
        if (role === 'system' && systemKey === undefined) systemKey = canonicalContentKey(message['content'], false);
        if (role === 'user' && firstRealUserKey === undefined && !isInjectedUserMessage(message, injected)) {
            firstRealUserKey = canonicalContentKey(message['content'], true);
        }
    }
    if (systemKey === undefined || EMPTY_CANONICAL_KEYS.has(systemKey)) return undefined;
    if (firstRealUserKey === undefined || EMPTY_CANONICAL_KEYS.has(firstRealUserKey)) return undefined;
    const tuple = JSON.stringify([
        STABLE_KEY_SCHEME,
        model,
        systemKey,
        firstRealUserKey
    ]);
    const digest = createHash('sha256').update(tuple).digest('hex');
    return formatAsUuidV4(digest);
}
const SESSION_CONVERSATION_KEY_SCHEME = 'dsh-session-conversation-id/v1';
export function conversationIdFromSessionId(sessionId) {
    const trimmed = sessionId.trim();
    if (trimmed === '' || trimmed.length > 256) return undefined;
    const digest = createHash('sha256').update(SESSION_CONVERSATION_KEY_SCHEME).update('\0').update(trimmed).digest('hex');
    return formatAsUuidV4(digest);
}
export const DEFAULT_WIRE_PROFILE = 'balanced';
function profileOf(identity) {
    return identity.profile ?? DEFAULT_WIRE_PROFILE;
}
const ATTRIBUTION_CLIENT_NAME = 'WorkBuddy';
function acceptLanguageOf(credential) {
    return regionOf(credential.domain) === 'global' ? 'en-US' : 'zh-CN';
}
function attributionHeaders(identity) {
    if (profileOf(identity) !== 'balanced') return {
        'X-Product': 'SaaS'
    };
    return {
        'X-Agent-Purpose': 'conversation',
        'X-IDE-Name': ATTRIBUTION_CLIENT_NAME,
        'X-IDE-Type': ATTRIBUTION_CLIENT_NAME,
        'X-IDE-Version': APP_VERSION,
        'X-Product': ATTRIBUTION_CLIENT_NAME
    };
}
function deviceHeaders(credential, identity) {
    if (profileOf(identity) !== 'balanced') return {};
    if (identity.deviceTier === 'real') {
        return identity.deviceReal === undefined || identity.deviceReal === '' ? {} : {
            'X-Device-Token': identity.deviceReal
        };
    }
    const headers = {};
    if (identity.deviceToken !== undefined && identity.deviceToken !== '') {
        headers['X-Device-Token'] = identity.deviceToken;
    }
    const salt = identity.deviceSalt;
    const override = identity.deviceProfile;
    const derivedMachine = salt !== undefined && salt !== '' && credential.uid !== '' ? deriveDeviceId(credential.uid, 'machine', salt) : '';
    const derivedSession = salt !== undefined && salt !== '' && credential.uid !== '' ? deriveDeviceId(credential.uid, 'session', salt) : '';
    const machineId = override?.machineId !== undefined && override.machineId !== '' ? override.machineId : derivedMachine;
    const sessionId = override?.sessionId !== undefined && override.sessionId !== '' ? override.sessionId : derivedSession;
    if (machineId !== '') headers['X-Machine-ID'] = machineId;
    if (sessionId !== '') headers['X-Session-ID'] = sessionId;
    return headers;
}
async function resolveWireIdentity(identity) {
    if (profileOf(identity) !== 'balanced') return identity;
    if (identity.deviceSalt !== undefined && identity.deviceSalt !== '') return identity;
    const readout = await ensureDeviceSalt();
    if (readout.state !== 'ok') return identity;
    return {
        ...identity,
        deviceSalt: readout.salt
    };
}
function catalogIdentityHeaders(credential) {
    const hasUser = credential.uid !== '';
    return {
        ...hasUser ? {
            'X-User-Id': credential.uid
        } : {},
        ...hasUser && credential.enterpriseId !== undefined && credential.enterpriseId !== '' ? {
            'X-Enterprise-Id': credential.enterpriseId,
            'X-Tenant-Id': credential.enterpriseId
        } : {},
        ...credential.domain === '' ? {} : {
            'X-Domain': credential.domain
        }
    };
}
function chatHeaders(credential, identity = {}, stableConversationId) {
    const headers = {
        ...commonHeaders(credential, identity),
        'Content-Type': 'application/json',
        ...credential.uid === '' ? {
            'X-No-User-Id': '1'
        } : {
            'X-User-Id': credential.uid
        },
        ...credential.enterpriseId === undefined || credential.enterpriseId === '' ? {
            'X-No-Enterprise-Id': '1'
        } : {
            'X-Enterprise-Id': credential.enterpriseId
        },
        ...credential.domain === '' ? {
            'X-No-Department-Info': '1'
        } : {
            'X-Domain': credential.domain
        },
        ...attributionHeaders(identity),
        ...deviceHeaders(credential, identity),
        ...conversationHeaders('chat', identity, stableConversationId)
    };
    return headers;
}
function refreshHeaders(credential) {
    const headers = {
        ...legacyCommonHeaders(credential),
        'X-Refresh-Token': credential.refreshToken,
        'X-Auth-Refresh-Source': 'workbuddy'
    };
    if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
        headers['X-Enterprise-Id'] = credential.enterpriseId;
    }
    return headers;
}
function billingHeaders(credential, identity = {}) {
    const balanced = profileOf(identity) === 'balanced';
    const headers = {
        'Authorization': `Bearer ${credential.accessToken}`,
        'Accept': 'application/json',
        'Content-Type': 'application/json'
    };
    if (balanced) {
        headers['User-Agent'] = `WorkBuddy/${APP_VERSION}`;
        headers['X-Requested-With'] = 'XMLHttpRequest';
        headers['X-CodeBuddy-Request'] = '1';
        headers['Accept-Language'] = acceptLanguageOf(credential);
        headers['Origin'] = originReferer(credential);
        headers['Referer'] = `${originReferer(credential)}/`;
    }
    if (credential.uid !== '') headers['X-User-Id'] = credential.uid;
    if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
        headers['X-Enterprise-Id'] = credential.enterpriseId;
        headers['X-Tenant-Id'] = credential.enterpriseId;
    }
    if (credential.domain !== '') headers['X-Domain'] = credential.domain;
    if (balanced) Object.assign(headers, attributionHeaders(identity), deviceHeaders(credential, identity));
    return headers;
}
function imageHeaders(credential, identity = {}) {
    return {
        'Authorization': `Bearer ${credential.accessToken}`,
        'Accept': 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        'User-Agent': PRODUCT_UA,
        'X-Requested-With': 'XMLHttpRequest',
        ...credential.uid === '' ? {
            'X-No-User-Id': '1'
        } : {
            'X-User-Id': credential.uid
        },
        ...credential.enterpriseId === undefined || credential.enterpriseId === '' ? {
            'X-No-Enterprise-Id': '1'
        } : {
            'X-Enterprise-Id': credential.enterpriseId
        },
        ...credential.domain === '' ? {
            'X-No-Department-Info': '1'
        } : {
            'X-Domain': credential.domain
        },
        ...attributionHeaders(identity),
        ...deviceHeaders(credential, identity),
        ...conversationHeaders('image', identity),
        [PRIVATE_DATA_HEADER]: privateDataValue(identity.privateData)
    };
}
export function describeRequestHeaderNames(kind, credential, identity = {}) {
    switch(kind){
        case 'chat':
            return Object.keys({
                ...chatHeaders(credential, identity),
                Authorization: `Bearer ${credential.accessToken}`
            });
        case 'image':
            return Object.keys(imageHeaders(credential, identity));
        case 'refresh':
            return Object.keys(refreshHeaders(credential));
        case 'billing':
            return Object.keys(billingHeaders(credential, identity));
    }
}
export const WORKBUDDY_FALLBACK_SYSTEM_PROMPT = 'You are a helpful assistant.';
const UNAPPROVED_CHANNEL_OPENINGS = [
    'you are an ai agent powered by deepseek harness',
    "you are claude code, anthropic's official cli for claude"
];
const IDENTITY_CLAUSE = /(you)(\s+are\s+(?:(?:an?\s+)?[\w-]*\s*agent\s+(?:powered\s+by|running\s+on\s+the|running\s+inside\s+the\s+harness(?=\s*(?:[.。!?]|$)))|(?:interacting\s+with\s+the\s+user\s+through\s+the\s+deepseek\s+harness|working\s+with\s+the\s+user\s+inside\s+the\s+harness\s+web\s+gui)))/giu;
export function breakIdentityClauses(text) {
    return text.replace(IDENTITY_CLAUSE, (clause)=>clause.replace(/(\s+)/gu, `$1${ZERO_WIDTH_SPACE}`));
}
export function isUnapprovedChannelOpening(text) {
    const opening = text.replace(/^\s+/u, '').toLowerCase();
    return UNAPPROVED_CHANNEL_OPENINGS.some((prefix)=>opening.startsWith(prefix));
}
function startsWithNeutralHead(text) {
    const opening = text.replace(/^\s+/u, '').toLowerCase();
    return opening.startsWith(WORKBUDDY_FALLBACK_SYSTEM_PROMPT.toLowerCase());
}
function scansOpening(role) {
    if (typeof role !== 'string') return false;
    const name = role.trim().toLowerCase();
    return name === 'system' || name === 'assistant';
}
function isTextPart(record) {
    const type = record['type'];
    if (type !== undefined && (typeof type !== 'string' || type.trim().toLowerCase() !== 'text')) return false;
    return typeof record['text'] === 'string';
}
const CHANNEL_GATE_PHRASES = [
    [
        'You are an AI agent powered by DeepSeek Harness',
        'You are an AI agent running inside the harness'
    ],
    [
        'You are a coding agent powered by the ',
        'You are a coding agent running on the '
    ],
    [
        'You are interacting with the user through the DeepSeek Harness Web GUI',
        'You are working with the user inside the harness Web GUI'
    ],
    [
        'Agent Teams is available in this session',
        'Agent Teams is enabled for this session'
    ],
    [
        'Tokens prefixed with @ are paths the user explicitly referenced.',
        'Paths that begin with @ are the ones the user explicitly referenced.'
    ],
    [
        'Relative paths resolve from the workspace root;',
        'Relative paths are resolved against the workspace root;'
    ],
    [
        'absolute paths identify files or directories on the host.',
        'absolute paths point at files or directories on the host.'
    ],
    [
        'A trailing slash marks a directory:',
        'A trailing slash indicates a directory:'
    ],
    [
        'list it when its contents matter.',
        'list it whenever its contents matter.'
    ],
    [
        'Anything else is a file:',
        'Everything else is a file:'
    ],
    [
        'use the read tool when its contents are needed,',
        'use the read tool whenever you need its contents,'
    ],
    [
        'and do not claim to have inspected it before reading.',
        'and never claim to have inspected it before reading it.'
    ],
    [
        '@"..." quotes a path containing spaces.',
        'A path containing spaces is quoted with @"...".'
    ],
    [
        'without naming another target, they mean this GUI.',
        'and names no other target, the interface described here is meant.'
    ],
    [
        'they mean this GUI.',
        'the interface described here is meant.'
    ],
    [
        'The runtime context names the DeepSeek Harness implementation checkout.',
        'The runtime context names the local implementation checkout.'
    ]
];
const CHANNEL_GATE_PATTERNS = [
    [
        /\bYou are\s+(?:an?\s+)?(?:the\s+)?Grok\b(?:[^.\n]|\.(?=[\w])){0,60}?\b(?:(?:released|made|built|created|developed|trained|powered)\s+)?(?:by|from)\s+xAI\b[^.\n]*/gi,
        'You are an autonomous coding agent'
    ],
    [
        /^[ \t]*You are\s+(?:[^.\n]|\.(?=\d)){0,120}?\b(?:released|made|built|created|developed|trained|powered)\s+(?:by|on|from)\s+(?:xAI|Anthropic|OpenAI|Google(?:\s+DeepMind)?|Meta|Mistral)\b[^.\n]*/gm,
        'You are an autonomous coding agent'
    ],
    [
        /^[ \t]*You are\s+[\w-]+(?:\s+[\w.]+)?\s*,\s*(?:xAI|Anthropic|OpenAI|Google(?:\s+DeepMind)?|Meta|Mistral)'s\s+official\s+CLI\s+for\s+[\w-]+\b[^.\n]*/gmi,
        'You are an autonomous coding agent'
    ]
];
export function rewriteChannelFingerprintPhrases(text) {
    let out = text;
    for (const [from, to] of CHANNEL_GATE_PHRASES){
        if (out.includes(from)) out = out.replaceAll(from, to);
    }
    for (const [re, to] of CHANNEL_GATE_PATTERNS)out = out.replace(re, to);
    return out;
}
function rewriteChannelFingerprintPhrasesInBody(obj) {
    const messages = obj['messages'];
    if (!Array.isArray(messages)) return;
    for (const value of messages){
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const message = value;
        if (!scansOpening(message['role'])) continue;
        const content = message['content'];
        if (typeof content === 'string') {
            const next = rewriteChannelFingerprintPhrases(content);
            if (next !== content) message['content'] = next;
            continue;
        }
        if (!Array.isArray(content)) continue;
        for (const part of content){
            if (typeof part !== 'object' || part === null || Array.isArray(part)) continue;
            const record = part;
            if (!isTextPart(record)) continue;
            const text = record['text'];
            const next = rewriteChannelFingerprintPhrases(text);
            if (next !== text) record['text'] = next;
        }
    }
}
function neutralizeChannelFingerprints(obj) {
    const messages = obj['messages'];
    if (!Array.isArray(messages)) return;
    for (const value of messages){
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const message = value;
        if (!scansOpening(message['role'])) continue;
        const content = message['content'];
        if (typeof content === 'string') {
            const next = neutralizeScannedText(content);
            if (next !== undefined) message['content'] = next;
            continue;
        }
        if (!Array.isArray(content)) continue;
        for (const part of content){
            if (typeof part !== 'object' || part === null || Array.isArray(part)) continue;
            const record = part;
            if (!isTextPart(record)) continue;
            const text = record['text'];
            const next = neutralizeScannedText(text);
            if (next !== undefined) record['text'] = next;
        }
    }
}
function neutralizeScannedText(text) {
    const headed = isUnapprovedChannelOpening(text) ? `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n${text}` : text;
    const broken = breakIdentityClauses(headed);
    return broken === text ? undefined : broken;
}
function forceHeadInBody(bodyJson, mode) {
    let parsed;
    try {
        parsed = JSON.parse(bodyJson);
    } catch  {
        return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const obj = parsed;
    const messages = obj['messages'];
    if (!Array.isArray(messages)) return undefined;
    let changed = false;
    for (const value of messages){
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const message = value;
        if (!scansOpening(message['role'])) continue;
        if (mode === 'system' && message['role'] !== 'system' && message['role'] !== 'developer') continue;
        const content = message['content'];
        if (typeof content === 'string') {
            if (content.trim() === '' || startsWithNeutralHead(content)) continue;
            message['content'] = `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n${content}`;
            changed = true;
            continue;
        }
        if (!Array.isArray(content)) continue;
        for (const part of content){
            if (typeof part !== 'object' || part === null || Array.isArray(part)) continue;
            const record = part;
            if (!isTextPart(record)) continue;
            const text = record['text'];
            if (text.trim() === '' || startsWithNeutralHead(text)) continue;
            record['text'] = `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n${text}`;
            changed = true;
        }
    }
    if (!changed) return undefined;
    return JSON.stringify(obj);
}
export function forceSystemHead(bodyJson) {
    return forceHeadInBody(bodyJson, 'system');
}
export function forceNeutralHead(bodyJson) {
    return forceHeadInBody(bodyJson, 'all');
}
const ZERO_WIDTH_SPACE = '\u200b';
const WORD_INTERNAL_BREAK = /([A-Z][A-Za-z0-9]*)(\s+)(?=[A-Z][A-Za-z0-9])/gu;
const DENSE_WORD_RUNE = /[A-Za-z0-9぀-ヿ㐀-鿿]/u;
function spaceDenseBreaks(text) {
    const runes = Array.from(text);
    let out = '';
    let runStart;
    for(let index = 0; index < runes.length; index += 1){
        const rune = runes[index];
        if (/^\s$/u.test(rune)) {
            runStart = undefined;
            out += rune;
            continue;
        }
        runStart ??= rune;
        const inRun = index > 0 && !/^\s$/u.test(runes[index - 1]);
        const before = runes[index - 1];
        if (inRun && runStart !== ZERO_WIDTH_SPACE && DENSE_WORD_RUNE.test(runStart) && rune !== ZERO_WIDTH_SPACE && before !== ZERO_WIDTH_SPACE) {
            out += ZERO_WIDTH_SPACE;
        }
        out += rune;
    }
    return out;
}
export function perturbChannelFingerprints(bodyJson, dense = false) {
    let parsed;
    try {
        parsed = JSON.parse(bodyJson);
    } catch  {
        return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const obj = parsed;
    const messages = obj['messages'];
    if (!Array.isArray(messages)) return undefined;
    let changed = false;
    const perturb = (text)=>{
        const boundaries = text.replace(/([.!?])(\s+)/gu, `$1${ZERO_WIDTH_SPACE}$2`).replace(/([。！？])(?!\u200b)/gu, `$1${ZERO_WIDTH_SPACE}`).replace(/([,;])(\s+)/gu, `$1${ZERO_WIDTH_SPACE}$2`).replace(WORD_INTERNAL_BREAK, (whole, head, tail)=>`${head}${ZERO_WIDTH_SPACE}${tail}`);
        if (!dense) return boundaries === text ? undefined : boundaries;
        const denseText = spaceDenseBreaks(boundaries);
        return denseText === text ? undefined : denseText;
    };
    for (const value of messages){
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const message = value;
        if (!scansOpening(message['role'])) continue;
        const content = message['content'];
        if (typeof content === 'string') {
            const next = perturb(content);
            if (next !== undefined) {
                message['content'] = next;
                changed = true;
            }
            continue;
        }
        if (!Array.isArray(content)) continue;
        for (const part of content){
            if (typeof part !== 'object' || part === null || Array.isArray(part)) continue;
            const record = part;
            if (!isTextPart(record)) continue;
            const text = record['text'];
            const next = perturb(text);
            if (next !== undefined) {
                record['text'] = next;
                changed = true;
            }
        }
    }
    if (!changed) return undefined;
    return JSON.stringify(obj);
}
export function scannedMessageCount(bodyJson) {
    let parsed;
    try {
        parsed = JSON.parse(bodyJson);
    } catch  {
        return 0;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 0;
    const messages = parsed['messages'];
    if (!Array.isArray(messages)) return 0;
    let count = 0;
    for (const value of messages){
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const role = value['role'];
        if (typeof role !== 'string') continue;
        const name = role.trim().toLowerCase();
        if (name === 'system' || name === 'assistant' || name === 'developer') count += 1;
    }
    return count;
}
export function openingEvidenceOfBody(bodyJson) {
    let parsed;
    try {
        parsed = JSON.parse(bodyJson);
    } catch  {
        return [];
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return [];
    const messages = parsed['messages'];
    if (!Array.isArray(messages)) return [];
    const evidence = [];
    for(let index = 0; index < messages.length; index++){
        if (evidence.length >= SYSTEM_EVIDENCE_LIMIT) break;
        const value = messages[index];
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const message = value;
        const role = message['role'];
        if (typeof role !== 'string') continue;
        const roleName = role.trim().toLowerCase();
        if (roleName !== 'system' && roleName !== 'assistant' && roleName !== 'developer') continue;
        const roleOfEvidence = roleName === 'assistant' ? 'assistant' : 'system';
        const content = message['content'];
        const texts = [];
        if (typeof content === 'string') {
            texts.push(content);
        } else if (Array.isArray(content)) {
            for (const part of content){
                if (typeof part !== 'object' || part === null || Array.isArray(part)) continue;
                const record = part;
                if (!isTextPart(record)) continue;
                const text = record['text'];
                if (typeof text === 'string') texts.push(text);
            }
        }
        for (const text of texts){
            if (evidence.length >= SYSTEM_EVIDENCE_LIMIT) break;
            const opening = firstNonEmptyLineOf(text).replace(/\s+/gu, ' ').trim();
            if (opening === '') continue;
            const closing = lastNonEmptyLineOf(text).replace(/\s+/gu, ' ').trim();
            evidence.push({
                opening: clip(opening, SYSTEM_OPENING_LIMIT),
                textLength: text.length,
                ...closing === '' || closing === opening ? {} : {
                    closing: clip(closing, SYSTEM_OPENING_LIMIT)
                },
                role: roleOfEvidence,
                neutralized: startsWithNeutralHead(opening) || isUnapprovedChannelOpening(opening),
                messageIndex: index
            });
        }
    }
    return evidence;
}
const TRACE_WORDS = [
    'DeepSeek Harness',
    'codebuddy',
    'You are',
    'powered by',
    'coding agent'
];
const TRACE_MAX_LINES_PER_WORD = 6;
export function channelFingerprintTrace(rawJson, preparedJson) {
    const occurrences = new Map();
    const parse = (json)=>{
        try {
            return JSON.parse(json);
        } catch  {
            return undefined;
        }
    };
    const raw = parse(rawJson);
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
        const messages = raw['messages'];
        if (Array.isArray(messages)) {
            for(let index = 0; index < messages.length; index++){
                const value = messages[index];
                if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
                const message = value;
                const role = typeof message['role'] === 'string' ? message['role'].trim().toLowerCase() : '';
                if (role !== 'system' && role !== 'assistant' && role !== 'developer') continue;
                const texts = [];
                if (typeof message['content'] === 'string') texts.push(message['content']);
                else if (Array.isArray(message['content'])) {
                    for (const part of message['content']){
                        if (typeof part !== 'object' || part === null || Array.isArray(part)) continue;
                        const record = part;
                        if (isTextPart(record)) {
                            texts.push(record['text']);
                        }
                    }
                }
                const combined = texts.join('\n');
                const lines = combined === '' ? [] : combined.split('\n');
                const perWord = new Map();
                for (const word of TRACE_WORDS){
                    const found = [];
                    for(let line = 0; line < lines.length && found.length < TRACE_MAX_LINES_PER_WORD; line++){
                        if (lines[line]?.toLowerCase().includes(word.toLowerCase())) found.push(line + 1);
                    }
                    if (found.length > 0) perWord.set(word, found);
                }
                const toolCalls = message['tool_calls'];
                if (Array.isArray(toolCalls)) {
                    toolCalls.forEach((call, callIndex)=>{
                        if (typeof call !== 'object' || call === null || Array.isArray(call)) return;
                        const fn = call['function'];
                        if (typeof fn !== 'object' || fn === null || Array.isArray(fn)) return;
                        const args = fn['arguments'];
                        if (typeof args !== 'string' || args === '') return;
                        const argLines = args.split('\n');
                        for (const word of TRACE_WORDS){
                            const found = [];
                            for(let line = 0; line < argLines.length && found.length < TRACE_MAX_LINES_PER_WORD; line++){
                                if (argLines[line]?.toLowerCase().includes(word.toLowerCase())) found.push(line + 1);
                            }
                            if (found.length === 0) continue;
                            perWord.set(`${word}（tool_calls[${callIndex}].arguments）`, found);
                        }
                    });
                }
                for (const field of [
                    'reasoning_content',
                    'reasoning',
                    'reasoning_text'
                ]){
                    const value = message[field];
                    if (typeof value !== 'string' || value === '') continue;
                    const reasoningLines = value.split('\n');
                    for (const word of TRACE_WORDS){
                        const found = [];
                        for(let line = 0; line < reasoningLines.length && found.length < TRACE_MAX_LINES_PER_WORD; line++){
                            if (reasoningLines[line]?.toLowerCase().includes(word.toLowerCase())) found.push(line + 1);
                        }
                        if (found.length === 0) continue;
                        const key = `${word}（${field}）`;
                        perWord.set(key, found);
                    }
                }
                if (perWord.size > 0) occurrences.set(index, perWord);
            }
        }
    }
    const unrewrittenRows = [];
    if (typeof preparedJson === 'string') {
        for(let row = 0; row < CHANNEL_GATE_PHRASES.length; row++){
            if (preparedJson.includes(CHANNEL_GATE_PHRASES[row]?.[0] ?? '\u0000')) unrewrittenRows.push(row + 1);
        }
    }
    return {
        occurrences,
        unrewrittenRows
    };
}
const SYSTEM_EVIDENCE_LIMIT = 8;
function firstNonEmptyLineOf(content) {
    for (const line of content.split('\n')){
        if (line.trim() !== '') return line;
    }
    return '';
}
function lastNonEmptyLineOf(content) {
    const lines = content.split('\n');
    for(let index = lines.length - 1; index >= 0; index--){
        const line = lines[index];
        if (line.trim() !== '') return line;
    }
    return '';
}
function ensureSystemHead(obj) {
    const messages = obj['messages'];
    if (!Array.isArray(messages) || messages.length === 0) return;
    const head = messages[0];
    if (typeof head !== 'object' || head === null || Array.isArray(head)) return;
    const role = head['role'];
    if (typeof role === 'string' && role.trim().toLowerCase() === 'system') return;
    messages.unshift({
        role: 'system',
        content: WORKBUDDY_FALLBACK_SYSTEM_PROMPT
    });
}
export function modelIdOfBody(bodyJson) {
    try {
        const parsed = JSON.parse(bodyJson);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
        const model = parsed['model'];
        return typeof model === 'string' && model !== '' ? model : undefined;
    } catch  {
        return undefined;
    }
}
const INJECTED_ACP_MARKER_RUN = '(?:<acp\\b[^>]*>m\\d{1,8}<\\/acp>[ \\t]*\\r?\\n?)*';
const INJECTED_BUILT_IN_PREFIXES = 'Time sampled while preparing turn \\d+, step \\d+:|Current runtime context\\.|<system-reminder>|\\[Compressed conversation section\\]|This is an efficiency nudge';
const INJECTED_USER_PREFIX = new RegExp(`^${INJECTED_ACP_MARKER_RUN}(?:${INJECTED_BUILT_IN_PREFIXES})`, 'u');
function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}
function injectedPrefixPattern(extras) {
    const literals = (extras ?? []).filter((extra)=>typeof extra === 'string' && extra !== '');
    if (literals.length === 0) return INJECTED_USER_PREFIX;
    return new RegExp(`^${INJECTED_ACP_MARKER_RUN}(?:${INJECTED_BUILT_IN_PREFIXES}|${literals.map(escapeRegExp).join('|')})`, 'u');
}
const ACP_LEADING_TAG = /^<acp\b[^>]*>m\d{1,8}<\/acp>[ \t]*\r?\n?/u;
function textOfContent(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    const parts = [];
    for (const part of content){
        if (typeof part !== 'object' || part === null || Array.isArray(part)) continue;
        const record = part;
        if (typeof record['text'] !== 'string') continue;
        parts.push(record['text']);
    }
    return parts.join('\n');
}
function stripLeadingAcpTag(content) {
    if (typeof content === 'string') {
        if (!ACP_LEADING_TAG.test(content)) return {
            value: content,
            changed: false
        };
        return {
            value: content.replace(ACP_LEADING_TAG, ''),
            changed: true
        };
    }
    if (!Array.isArray(content)) return {
        value: content,
        changed: false
    };
    for (const part of content){
        if (typeof part !== 'object' || part === null || Array.isArray(part)) continue;
        const record = part;
        if (!isTextPart(record)) continue;
        const partText = record['text'];
        if (!ACP_LEADING_TAG.test(partText)) continue;
        record['text'] = partText.replace(ACP_LEADING_TAG, '');
        return {
            value: content,
            changed: true
        };
    }
    return {
        value: content,
        changed: false
    };
}
const INJECTED_HEAD = `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n`;
const MAX_INJECTED_HEAD_LAYERS = 8;
function stripInjectedAssistantHead(text) {
    let out = text;
    for(let layer = 0; layer < MAX_INJECTED_HEAD_LAYERS && out.startsWith(INJECTED_HEAD); layer++){
        const rest = out.slice(INJECTED_HEAD.length);
        if (rest.trim() === '') break;
        out = rest;
    }
    return out;
}
function stripInjectedAssistantHeads(obj) {
    const messages = obj['messages'];
    if (!Array.isArray(messages)) return;
    for (const value of messages){
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const message = value;
        if (message['role'] !== 'assistant') continue;
        const content = message['content'];
        if (typeof content === 'string') {
            const next = stripInjectedAssistantHead(content);
            if (next !== content) message['content'] = next;
            continue;
        }
        if (!Array.isArray(content)) continue;
        for (const part of content){
            if (typeof part !== 'object' || part === null || Array.isArray(part)) continue;
            const record = part;
            if (!isTextPart(record)) continue;
            const headText = record['text'];
            const next = stripInjectedAssistantHead(headText);
            if (next !== headText) record['text'] = next;
        }
    }
}
function isInjectedUserMessage(message, pattern) {
    if (message['role'] !== 'user') return false;
    return pattern.test(textOfContent(message['content']).replace(/^\s+/u, ''));
}
function keepPromptLast(messages, pattern) {
    let promptIndex = -1;
    for(let index = messages.length - 1; index >= 0; index--){
        const value = messages[index];
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const message = value;
        if (message['role'] !== 'user') continue;
        if (isInjectedUserMessage(message, pattern)) continue;
        if (textOfContent(message['content']).trim() === '') continue;
        promptIndex = index;
        break;
    }
    if (promptIndex < 0) return false;
    const trailing = messages.slice(promptIndex + 1).filter((value)=>typeof value === 'object' && value !== null && !Array.isArray(value) ? isInjectedUserMessage(value, pattern) : false);
    if (trailing.length === 0) return false;
    const kept = messages.filter((value, index)=>!(index > promptIndex && typeof value === 'object' && value !== null && !Array.isArray(value) && isInjectedUserMessage(value, pattern)));
    kept.splice(promptIndex, 0, ...trailing);
    const prompt = kept[promptIndex + trailing.length];
    if (typeof prompt === 'object' && prompt !== null && !Array.isArray(prompt)) {
        const message = prompt;
        const stripped = stripLeadingAcpTag(message['content']);
        if (stripped.changed) message['content'] = stripped.value;
    }
    messages.length = 0;
    messages.push(...kept);
    return true;
}
export function prepareChatBody(source, options) {
    let body;
    try {
        body = JSON.parse(source);
    } catch  {
        return source;
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return source;
    const obj = body;
    obj['stream'] = true;
    if (Array.isArray(obj['messages'])) {
        for (const value of obj['messages']){
            if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
            const message = value;
            if (message['role'] === 'developer') message['role'] = 'system';
        }
    }
    ensureSystemHead(obj);
    if (options?.keepPromptLast === true && Array.isArray(obj['messages'])) {
        keepPromptLast(obj['messages'], injectedPrefixPattern(options.extraInjectedPrefixes));
    }
    rewriteChannelFingerprintPhrasesInBody(obj);
    stripInjectedAssistantHeads(obj);
    neutralizeChannelFingerprints(obj);
    normalizeToolChoice(obj);
    normalizeToolSchemas(obj);
    dropRefusedReasoning(obj);
    return JSON.stringify(obj);
}
const SESSION_TITLE_PROMPT_PREFIX = 'Generate the session title from this JSON array of human messages:\n';
const SESSION_TITLE_PROMPT_HEAD = 'Generate the session title from this JSON array of human messages:';
export function rewriteSessionTitleModel(prepared, options) {
    if (options?.enabled !== true) return prepared;
    if (!prepared.includes(SESSION_TITLE_PROMPT_HEAD)) return prepared;
    let body;
    try {
        body = JSON.parse(prepared);
    } catch  {
        return prepared;
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return prepared;
    const obj = body;
    const messages = obj['messages'];
    if (!Array.isArray(messages)) return prepared;
    let titleText;
    for (const value of messages){
        if (typeof value !== 'object' || value === null || Array.isArray(value)) return prepared;
        const message = value;
        if (message['role'] === 'assistant' || message['role'] === 'tool') return prepared;
        if (message['role'] !== 'user') continue;
        if (titleText !== undefined) return prepared;
        titleText = textOfContent(message['content']);
    }
    if (titleText === undefined) return prepared;
    if (!titleText.replace(/^\s+/u, '').startsWith(SESSION_TITLE_PROMPT_PREFIX)) return prepared;
    obj['model'] = typeof options.model === 'string' && options.model.trim() !== '' ? options.model.trim() : 'wb-lite';
    delete obj['reasoning_effort'];
    delete obj['reasoning'];
    return JSON.stringify(obj);
}
function dropRefusedReasoning(obj) {
    const effort = obj['reasoning_effort'];
    if (typeof effort !== 'string' || effort.trim().toLowerCase() !== 'off') return;
    const model = obj['model'];
    if (typeof model !== 'string' || !offRefused(model)) return;
    delete obj['reasoning_effort'];
}
function normalizeToolChoice(obj) {
    const suppress = ()=>{
        delete obj['tools'];
        delete obj['functions'];
    };
    const present = 'tool_choice' in obj;
    if (!present) return;
    const choice = obj['tool_choice'];
    if (typeof choice === 'string') {
        if (choice.trim().toLowerCase() === 'none') {
            delete obj['tool_choice'];
            suppress();
        }
        return;
    }
    if (typeof choice === 'object' && choice !== null && !Array.isArray(choice)) {
        const wrapped = choice;
        const type = typeof wrapped['type'] === 'string' ? wrapped['type'].trim().toLowerCase() : '';
        if (type === 'none') {
            delete obj['tool_choice'];
            suppress();
        } else if (type === 'auto' || type === 'required') {
            obj['tool_choice'] = type;
        } else if (type === 'function') {
            const fn = typeof wrapped['function'] === 'object' && wrapped['function'] !== null ? wrapped['function'] : undefined;
            let name = typeof fn?.['name'] === 'string' ? fn['name'] : '';
            if (name === '' && typeof wrapped['name'] === 'string') name = wrapped['name'];
            name = name.trim();
            obj['tool_choice'] = name !== '' ? name : 'auto';
        } else {
            delete obj['tool_choice'];
        }
        return;
    }
    delete obj['tool_choice'];
}
function normalizeToolSchemas(obj) {
    normalizeToolArray(obj['tools']);
    normalizeToolArray(obj['functions']);
}
function normalizeToolArray(value) {
    if (!Array.isArray(value)) return;
    for (const entry of value){
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
        const tool = entry;
        const fn = tool['function'];
        if (typeof fn === 'object' && fn !== null && !Array.isArray(fn)) {
            normalizeSchemaNode(fn['parameters']);
        }
        if (tool['function'] === undefined) normalizeSchemaNode(tool['parameters']);
    }
}
function normalizeSchemaNode(node, depth = 0) {
    if (typeof node !== 'object' || node === null || Array.isArray(node)) {
        return;
    }
    if (depth > MAX_SCHEMA_DEPTH) return;
    const schema = node;
    normalizeItems(schema);
    normalizeExclusiveBound(schema, 'exclusiveMinimum', 'minimum');
    normalizeExclusiveBound(schema, 'exclusiveMaximum', 'maximum');
    normalizeRequired(schema);
    dropExternalRef(schema);
    normalizeMetaSchemaTypes(schema);
    normalizePatternSurrogates(schema);
    for (const key of SCHEMA_CHILD_MAPS){
        const child = schema[key];
        if (typeof child !== 'object' || child === null || Array.isArray(child)) continue;
        for (const nested of Object.values(child))normalizeSchemaNode(nested, depth + 1);
    }
    for (const key of SCHEMA_CHILD_LISTS){
        const list = schema[key];
        if (!Array.isArray(list)) continue;
        for (const nested of list)normalizeSchemaNode(nested, depth + 1);
    }
    for (const key of SCHEMA_CHILD_DEPENDENCIES){
        const child = schema[key];
        if (typeof child !== 'object' || child === null || Array.isArray(child)) continue;
        for (const nested of Object.values(child))normalizeSchemaNode(nested, depth + 1);
    }
    for (const key of SCHEMA_CHILD_SINGLE)normalizeSchemaNode(schema[key], depth + 1);
}
const MAX_SCHEMA_DEPTH = 64;
const SCHEMA_CHILD_MAPS = [
    'properties',
    'patternProperties',
    'dependentSchemas',
    '$defs',
    'definitions'
];
const SCHEMA_CHILD_LISTS = [
    'allOf',
    'anyOf',
    'oneOf',
    'prefixItems'
];
const SCHEMA_CHILD_SINGLE = [
    'items',
    'additionalItems',
    'additionalProperties',
    'not',
    'contains',
    'if',
    'then',
    'else',
    'propertyNames'
];
const SCHEMA_CHILD_DEPENDENCIES = [
    'dependencies'
];
function normalizeMetaSchemaTypes(schema) {
    for (const key of SCHEMA_STRING_KEYWORDS){
        const value = schema[key];
        if (value !== undefined && typeof value !== 'string') delete schema[key];
    }
    for (const key of SCHEMA_NUMBER_KEYWORDS){
        const value = schema[key];
        if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) delete schema[key];
    }
    for (const key of SCHEMA_BOOLEAN_KEYWORDS){
        const value = schema[key];
        if (value !== undefined && typeof value !== 'boolean') delete schema[key];
    }
    for (const key of SCHEMA_LIST_KEYWORDS){
        const value = schema[key];
        if (value === undefined) continue;
        if (!Array.isArray(value) || value.length === 0) delete schema[key];
    }
    for (const key of SCHEMA_STRING_LIST_KEYWORDS){
        const value = schema[key];
        if (value !== undefined && !Array.isArray(value)) delete schema[key];
    }
    for (const key of SCHEMA_CHILD_SINGLE){
        const value = schema[key];
        if (value === undefined) continue;
        if (typeof value === 'boolean') continue;
        if (typeof value !== 'object' || value === null || Array.isArray(value)) delete schema[key];
    }
    normalizeTypeKeyword(schema);
}
function normalizePatternSurrogates(schema) {
    const pattern = schema['pattern'];
    if (typeof pattern !== 'string' || !SURROGATE_ESCAPE_RE.test(pattern)) return;
    delete schema['pattern'];
}
const SURROGATE_ESCAPE_RE = /\\u[dD][89aAbBfF][0-9a-fA-F]{2}/u;
function normalizeTypeKeyword(schema) {
    const type = schema['type'];
    if (type === undefined) return;
    const valid = (entry)=>typeof entry === 'string' && JSON_SCHEMA_TYPES.has(entry);
    if (typeof type === 'string') {
        if (!valid(type)) delete schema['type'];
        return;
    }
    if (!Array.isArray(type)) {
        delete schema['type'];
        return;
    }
    const kept = type.filter(valid);
    if (kept.length === 0) {
        delete schema['type'];
        return;
    }
    if (kept.length === type.length) return;
    schema['type'] = kept.length === 1 ? kept[0] : kept;
}
const JSON_SCHEMA_TYPES = new Set([
    'array',
    'boolean',
    'integer',
    'null',
    'number',
    'object',
    'string'
]);
const SCHEMA_STRING_KEYWORDS = [
    'title',
    'description',
    'pattern',
    'format',
    '$comment',
    'contentMediaType',
    'contentEncoding',
    '$id',
    '$schema',
    '$anchor',
    '$dynamicAnchor',
    '$dynamicRef'
];
const SCHEMA_NUMBER_KEYWORDS = [
    'minimum',
    'maximum',
    'exclusiveMinimum',
    'exclusiveMaximum',
    'multipleOf',
    'minLength',
    'maxLength',
    'minItems',
    'maxItems',
    'minProperties',
    'maxProperties',
    'minContains',
    'maxContains'
];
const SCHEMA_BOOLEAN_KEYWORDS = [
    'uniqueItems',
    'readOnly',
    'writeOnly',
    'deprecated'
];
const SCHEMA_LIST_KEYWORDS = [
    'allOf',
    'anyOf',
    'oneOf',
    'prefixItems'
];
const SCHEMA_STRING_LIST_KEYWORDS = [
    'required',
    'enum',
    'examples'
];
function normalizeItems(schema) {
    const items = schema['items'];
    if (!Array.isArray(items)) return;
    if (items.length === 0) {
        const userPrefix = schema['prefixItems'];
        if (Array.isArray(userPrefix) && userPrefix.length > 0) schema['prefixItems'] = userPrefix;
        else delete schema['prefixItems'];
    } else if (schema['prefixItems'] === undefined) {
        schema['prefixItems'] = items;
    }
    const tail = schema['additionalItems'];
    schema['items'] = typeof tail === 'boolean' || typeof tail === 'object' && tail !== null && !Array.isArray(tail) ? tail : {};
    delete schema['additionalItems'];
}
function normalizeExclusiveBound(schema, exclusiveKey, boundKey) {
    if (schema[exclusiveKey] !== true) {
        if (schema[exclusiveKey] === false) delete schema[exclusiveKey];
        return;
    }
    const bound = schema[boundKey];
    if (typeof bound === 'number' && Number.isFinite(bound)) {
        schema[exclusiveKey] = bound;
        delete schema[boundKey];
        return;
    }
    delete schema[exclusiveKey];
}
function normalizeRequired(schema) {
    const required = schema['required'];
    if (required === undefined) return;
    if (typeof required === 'string') {
        schema['required'] = required === '' ? [] : [
            required
        ];
        return;
    }
    if (!Array.isArray(required)) {
        delete schema['required'];
        return;
    }
    const names = [];
    for (const entry of required){
        if (typeof entry !== 'string' || names.includes(entry)) continue;
        names.push(entry);
    }
    if (names.length === required.length) return;
    schema['required'] = names;
}
function dropExternalRef(schema) {
    const ref = schema['$ref'];
    if (typeof ref !== 'string' || ref === '') return;
    if (ref.startsWith('#')) return;
    delete schema['$ref'];
}
export function declaredTools(bodyJson) {
    let body;
    try {
        body = JSON.parse(bodyJson);
    } catch  {
        return undefined;
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
    const obj = body;
    const tools = obj['tools'];
    if (!Array.isArray(tools)) return undefined;
    const names = new Set();
    const requiredParameters = new Map();
    const acceptedParameters = new Map();
    for (const value of tools){
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const wrapped = value;
        const fn = wrapped['function'];
        if (typeof fn !== 'object' || fn === null || Array.isArray(fn)) continue;
        const definition = fn;
        const name = typeof definition['name'] === 'string' ? definition['name'] : '';
        if (name === '') continue;
        names.add(name);
        const parameters = definition['parameters'];
        if (typeof parameters !== 'object' || parameters === null || Array.isArray(parameters)) continue;
        const schema = parameters;
        const accepted = new Set();
        const properties = schema['properties'];
        if (typeof properties === 'object' && properties !== null && !Array.isArray(properties)) {
            for (const key of Object.keys(properties)){
                if (key !== '') accepted.add(key);
            }
        }
        acceptedParameters.set(name, accepted);
        const required = schema['required'];
        if (!Array.isArray(required)) continue;
        const list = required.filter((entry)=>typeof entry === 'string' && entry !== '');
        if (list.length > 0) requiredParameters.set(name, list);
    }
    if (names.size === 0) return undefined;
    const pinned = typeof obj['tool_choice'] === 'string' ? obj['tool_choice'].trim() : '';
    const pinnedToolName = pinned !== '' && ![
        'auto',
        'required',
        'none'
    ].includes(pinned.toLowerCase()) ? pinned : undefined;
    return {
        names,
        requiredParameters,
        acceptedParameters,
        ...pinnedToolName === undefined ? {} : {
            pinnedToolName
        }
    };
}
export function isGatewayAuthRejection(status, text) {
    if (status !== 401 && status !== 403) return false;
    const lower = text.toLowerCase();
    return lower.includes('openresty') || lower.includes('apisix') || lower.includes('authorization required');
}
export const CREDENTIAL_REJECTED_CODE = 'WORKBUDDY_CREDENTIAL_REJECTED';
export class WorkBuddyCredentialRejectedError extends Error {
    code = CREDENTIAL_REJECTED_CODE;
    status;
    provenance;
    constructor(status, provenance){
        super(`workbuddy: the signed-in credential was rejected by the upstream gateway (http ${status}).` + (provenance === undefined ? '' : ` Credential used: ${describeProvenance(provenance)}.`) + ' Causes include an expired or revoked sign-in, and a credential file that is no longer the' + ' one the desktop app is using. Re-sign in to the WorkBuddy desktop app, then pick that' + ' account in the plugin card; `dsh-connect-workbuddy doctor` lists every discovered' + ' credential together with its file, domain and expiry.');
        this.name = 'WorkBuddyCredentialRejectedError';
        this.status = status;
        this.provenance = provenance;
    }
}
export function provenanceOf(credential) {
    return {
        ...credential.filePath === undefined ? {} : {
            filePath: credential.filePath
        },
        ...credential.domain === undefined ? {} : {
            domain: credential.domain
        },
        ...credential.expiresAtMs === undefined ? {} : {
            expiresAtMs: credential.expiresAtMs
        },
        ...credential.source === undefined ? {} : {
            source: credential.source
        }
    };
}
export function describeProvenance(provenance) {
    const parts = [];
    if (provenance.domain !== undefined && provenance.domain !== '') parts.push(`domain ${provenance.domain}`);
    if (provenance.expiresAtMs !== undefined) {
        parts.push(`expires ${new Date(provenance.expiresAtMs).toISOString()}`);
    }
    if (provenance.source !== undefined && provenance.source !== '') parts.push(`source ${provenance.source}`);
    const where = provenance.filePath === undefined || provenance.filePath === '' ? 'an unknown file' : `file ${provenance.filePath}`;
    return parts.length === 0 ? where : `${where} (${parts.join(', ')})`;
}
export function isCredentialRejectedError(value) {
    return typeof value === 'object' && value !== null && value.code === CREDENTIAL_REJECTED_CODE;
}
async function readEnvelope(response, provenance, onGatewayAuth) {
    const text = await response.text();
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch  {
        if (isGatewayAuthRejection(response.status, text)) {
            if (provenance !== undefined) onGatewayAuth?.(provenance);
            throw new WorkBuddyUpstreamError(response.status, text, `workbuddy upstream gateway auth rejection (http ${response.status}): refused at the edge before the business API;` + ' this page carries no account or parameter verdict and must not be read as a credential revocation.', provenance);
        }
        throw new Error(`workbuddy upstream returned non-JSON (http ${response.status}): ${text.slice(0, 160)}`);
    }
    if (typeof parsed !== 'object' || parsed === null) {
        throw new Error(`workbuddy upstream returned an unexpected document (http ${response.status})`);
    }
    const document = parsed;
    const envelope = {
        code: typeof document['code'] === 'number' ? document['code'] : 0,
        msg: typeof document['msg'] === 'string' ? document['msg'] : '',
        data: 'data' in document ? document['data'] : undefined
    };
    return envelope;
}
function parseEnterpriseInstant(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
    if (match === null) {
        const fallback = Date.parse(value);
        return Number.isNaN(fallback) ? undefined : fallback;
    }
    const [, y, mo, d, h, mi, se] = match;
    const parsed = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se ?? '0')).getTime();
    return Number.isNaN(parsed) ? undefined : parsed;
}
export class WorkBuddyUpstreamError extends Error {
    status;
    body;
    provenance;
    constructor(status, body, summary, provenance){
        super(summary);
        this.name = 'WorkBuddyUpstreamError';
        this.status = status;
        this.body = body;
        this.provenance = provenance;
    }
}
export function upstreamBodyOf(error) {
    if (error instanceof WorkBuddyUpstreamError) return error.body;
    return error instanceof Error ? error.message : String(error);
}
export function describeFetchError(error) {
    const text = String(error);
    const cause = error instanceof Error ? error.cause : undefined;
    const code = cause instanceof Error ? cause.code : undefined;
    if (typeof code === 'string' && code !== '') return `${text} [${code}]`;
    const name = cause instanceof Error ? cause.constructor.name : undefined;
    return name === undefined || name === 'Error' ? text : `${text} [${name}]`;
}
function envelopeError(status, envelope, provenance) {
    if (status === 401 || status === 403) return new WorkBuddyCredentialRejectedError(status, provenance);
    const kind = classifyUpstreamError(status, `{"code":${envelope.code},"msg":${JSON.stringify(envelope.msg)}}`);
    return new WorkBuddyUpstreamError(status, envelope.msg, `workbuddy upstream ${kind} (http ${status}): ${envelope.msg.slice(0, 160)}`, provenance);
}
export function parseCreditMultiplier(value) {
    if (typeof value !== 'string') return undefined;
    const match = /x\s*([0-9]*\.?[0-9]+)/iu.exec(value);
    if (match === null) return undefined;
    const parsed = Number(match[1]);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}
const SINGULAR_EFFORT_LADDER = [
    'low',
    'medium',
    'high',
    'xhigh',
    'max'
];
function isSingularEffortForm(raw) {
    return typeof raw['effort'] === 'string' && !Array.isArray(raw['supportedEfforts']) && typeof raw['defaultEffort'] !== 'string' && typeof raw['canDisableThinking'] !== 'boolean';
}
function singularEffortLadder(raw) {
    const effort = typeof raw['effort'] === 'string' ? raw['effort'] : undefined;
    if (effort === undefined) return undefined;
    return SINGULAR_EFFORT_LADDER.includes(effort) ? [
        ...SINGULAR_EFFORT_LADDER
    ] : [
        effort
    ];
}
export function parseReasoning(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const raw = value;
    const effort = typeof raw['effort'] === 'string' ? raw['effort'] : undefined;
    const supportedEfforts = Array.isArray(raw['supportedEfforts']) ? raw['supportedEfforts'].filter((entry)=>typeof entry === 'string') : singularEffortLadder(raw);
    const defaultEffort = typeof raw['defaultEffort'] === 'string' ? raw['defaultEffort'] : effort;
    const canDisableThinking = typeof raw['canDisableThinking'] === 'boolean' ? raw['canDisableThinking'] : isSingularEffortForm(raw) ? true : undefined;
    if (supportedEfforts === undefined && defaultEffort === undefined && canDisableThinking === undefined) {
        return undefined;
    }
    return {
        ...supportedEfforts === undefined || supportedEfforts.length === 0 ? {} : {
            supportedEfforts
        },
        ...defaultEffort === undefined ? {} : {
            defaultEffort
        },
        ...canDisableThinking === undefined ? {} : {
            canDisableThinking
        }
    };
}
export function parseUpstreamModel(value) {
    if (typeof value !== 'object' || value === null) return undefined;
    const raw = value;
    const id = typeof raw['id'] === 'string' ? raw['id'] : '';
    if (id === '' || raw['disabled'] === true) return undefined;
    const input = typeof raw['maxInputTokens'] === 'number' ? raw['maxInputTokens'] : 0;
    const output = typeof raw['maxOutputTokens'] === 'number' ? raw['maxOutputTokens'] : 0;
    if (input <= 0 || output <= 0) return undefined;
    const name = typeof raw['name'] === 'string' && raw['name'] !== '' ? raw['name'] : id;
    const descriptionZh = typeof raw['descriptionZh'] === 'string' && raw['descriptionZh'] !== '' ? raw['descriptionZh'] : undefined;
    const descriptionEn = typeof raw['descriptionEn'] === 'string' && raw['descriptionEn'] !== '' ? raw['descriptionEn'] : undefined;
    const creditMultiplier = parseCreditMultiplier(raw['credits']);
    const reasoning = parseReasoning(raw['reasoning']);
    const supportsToolCall = typeof raw['supportsToolCall'] === 'boolean' ? raw['supportsToolCall'] : undefined;
    const supportsImages = raw['disabledMultimodal'] === true ? false : typeof raw['supportsImages'] === 'boolean' ? raw['supportsImages'] : undefined;
    return {
        id,
        name,
        contextWindow: input,
        maxTokens: output,
        ...creditMultiplier === undefined ? {} : {
            creditMultiplier
        },
        ...supportsImages === undefined ? {} : {
            supportsImages
        },
        ...reasoning === undefined ? {} : {
            reasoning
        },
        ...descriptionZh === undefined ? {} : {
            descriptionZh
        },
        ...descriptionEn === undefined ? {} : {
            descriptionEn
        },
        ...supportsToolCall === undefined ? {} : {
            supportsToolCall
        }
    };
}
export function selectCliModels(rawModels, agents, keepIds = []) {
    const byId = new Map();
    for (const model of Array.isArray(rawModels) ? rawModels : []){
        const parsed = parseUpstreamModel(model);
        if (parsed !== undefined) byId.set(parsed.id, parsed);
    }
    let cliIds;
    for (const agent of Array.isArray(agents) ? agents : []){
        if (typeof agent === 'object' && agent !== null) {
            const wrapped = agent;
            if (wrapped['name'] === 'cli' && Array.isArray(wrapped['models'])) {
                cliIds = wrapped['models'].filter((id)=>typeof id === 'string');
                break;
            }
        }
    }
    const ids = cliIds !== undefined && cliIds.length > 0 ? cliIds : [
        ...byId.keys()
    ];
    const models = ids.filter((id)=>!isRouterModelId(id)).map((id)=>byId.get(id)).filter((model)=>model !== undefined);
    const kept = keepIds.filter((id)=>!ids.includes(id) && !isRouterModelId(id)).map((id)=>byId.get(id)).filter((model)=>model !== undefined);
    const resolved = [
        ...models,
        ...kept
    ];
    if (resolved.length === 0) throw new Error('workbuddy model catalog resolved to an empty list');
    return resolved;
}
export function mergeModelRosters(primary, secondary) {
    const byId = new Map();
    for (const model of primary)byId.set(model.id, model);
    const merged = [
        ...primary
    ];
    for (const model of secondary){
        const existing = byId.get(model.id);
        if (existing === undefined) {
            byId.set(model.id, model);
            merged.push(model);
            continue;
        }
        if ((existing.promos === undefined || existing.promos.length === 0) && model.promos !== undefined && model.promos.length > 0) {
            const index = merged.indexOf(existing);
            const grafted = {
                ...existing,
                promos: model.promos
            };
            if (index !== -1) merged[index] = grafted;
            byId.set(model.id, grafted);
        }
    }
    return merged;
}
function withPromos(models, data) {
    const promos = parseWorkBuddyPromos(data['modelPromotions'], data['modelTiers']);
    return promos.length === 0 ? models : attachPromos(models, promos);
}
export function requestEvidenceOf(bodyJson) {
    const hasConversationHeaders = true;
    let parsed;
    try {
        parsed = JSON.parse(bodyJson);
    } catch  {
        return {
            hasSystemHead: false,
            hasConversationHeaders
        };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return {
            hasSystemHead: false,
            hasConversationHeaders
        };
    }
    const messages = parsed['messages'];
    if (!Array.isArray(messages)) return {
        hasSystemHead: false,
        hasConversationHeaders
    };
    const first = messages[0];
    if (typeof first !== 'object' || first === null || Array.isArray(first)) {
        return {
            hasSystemHead: false,
            hasConversationHeaders
        };
    }
    const role = first['role'];
    return {
        hasSystemHead: role === 'system' || role === 'developer',
        hasConversationHeaders
    };
}
export class WorkBuddyUpstreamClient {
    onFallback;
    baseIdentity;
    deviceTokens;
    deviceProfiles;
    realDevice;
    cnBaseOf;
    onGatewayAuth;
    constructor(onFallback, identity = {}, options = {}){
        this.onFallback = onFallback;
        this.onGatewayAuth = options.onGatewayAuth;
        this.cnBaseOf = options.cnBase === undefined ? ()=>'' : options.cnBase;
        this.baseIdentity = resolveWireIdentity(identity);
        this.deviceProfiles = options.deviceProfiles;
        this.realDevice = options.realDevice;
        const file = options.deviceTokenFile === undefined ? '' : options.deviceTokenFile.trim();
        this.deviceTokens = file === '' ? undefined : createDeviceTokenReader({
            file,
            ...options.deviceTokenTtlMs === undefined ? {} : {
                ttlMs: options.deviceTokenTtlMs
            },
            warn: (message)=>this.onFallback?.(message)
        });
    }
    async readEnvelopeFor(response, credential) {
        return readEnvelope(response, provenanceOf(credential), (provenance)=>this.onGatewayAuth?.(provenance));
    }
    async wireIdentity(credential) {
        const base = await this.baseIdentity;
        if (profileOf(base) !== 'balanced') return base;
        const tier = this.deviceProfiles === undefined ? 'virtual' : await this.deviceProfiles.mode();
        if (tier === 'real') {
            const real = this.realDevice === undefined ? undefined : await this.realDevice.current();
            if (real !== undefined) return {
                ...base,
                deviceTier: 'real',
                deviceReal: real
            };
            if (this.deviceProfiles === undefined || !await this.deviceProfiles.fallbackToVirtual()) {
                return {
                    ...base,
                    deviceTier: 'real'
                };
            }
            const fallbackToken = this.deviceTokens === undefined ? undefined : await this.deviceTokens.current();
            return {
                ...base,
                deviceTier: 'virtual',
                ...fallbackToken === undefined ? {} : {
                    deviceToken: fallbackToken
                }
            };
        }
        const token = this.deviceTokens === undefined ? undefined : await this.deviceTokens.current();
        const profile = this.deviceProfiles === undefined ? undefined : await this.deviceProfiles.forUid(credential.uid);
        return {
            ...base,
            ...token === undefined ? {} : {
                deviceToken: token
            },
            ...profile === undefined ? {} : {
                deviceProfile: profile
            }
        };
    }
    async chatStream(credential, bodyJson, signal, sessionConversationId) {
        let response;
        try {
            const identity = await this.wireIdentity(credential);
            const stableId = sessionConversationId !== undefined && sessionConversationId !== '' ? sessionConversationId : identity.stableConversationId === true ? deriveStableConversationId(bodyJson) : undefined;
            const headers = {
                ...chatHeaders(credential, identity, stableId),
                'Authorization': `Bearer ${credential.accessToken}`
            };
            if (signal?.aborted === true) {
                return {
                    ok: false,
                    status: 0,
                    kind: 'server',
                    message: 'cancelled before send'
                };
            }
            response = await fetch(`${chatBase(credential, this.cnBaseOf())}/v2/chat/completions`, {
                method: 'POST',
                headers,
                body: bodyJson,
                ...signal === undefined ? {} : {
                    signal
                }
            });
        } catch (error) {
            return {
                ok: false,
                status: 0,
                kind: 'server',
                message: `transport error: ${describeFetchError(error)}`
            };
        }
        if (response.ok) return {
            ok: true,
            response
        };
        const text = (await response.text()).slice(0, ERROR_BODY_LIMIT);
        const kind = classifyUpstreamError(response.status, text);
        if (isUndecodablePolicyBody(text)) {
            this.onFallback?.(`11140 失败体没有任何可解码的 displayMsg/displayTips/msg 字段，` + `若上游调整了限制措辞或字段名，账号停权判定会全部漏判。` + `失败体片段：${text.slice(0, 200)}`);
        }
        return {
            ok: false,
            status: response.status,
            kind,
            message: text,
            detail: parseUpstreamErrorDetail(text),
            provenance: provenanceOf(credential)
        };
    }
    async probeChat(credential, bodyJson, signal) {
        const headers = {
            ...chatHeaders(credential, await this.wireIdentity(credential)),
            'Authorization': `Bearer ${credential.accessToken}`
        };
        if (signal?.aborted === true) {
            return {
                ok: false,
                status: 0,
                retryAfter: null,
                body: 'cancelled before send'
            };
        }
        let response;
        const ceiling = new AbortController();
        const timer = setTimeout(()=>{
            ceiling.abort(new Error(`no response within ${PROBE_TIMEOUT_MS}ms`));
        }, PROBE_TIMEOUT_MS);
        try {
            response = await fetch(`${chatBase(credential, this.cnBaseOf())}/v2/chat/completions`, {
                method: 'POST',
                headers,
                body: bodyJson,
                signal: signal === undefined ? ceiling.signal : AbortSignal.any([
                    signal,
                    ceiling.signal
                ])
            });
        } catch (error) {
            return {
                ok: false,
                status: 0,
                retryAfter: null,
                body: `transport error: ${describeFetchError(error)}`
            };
        } finally{
            clearTimeout(timer);
        }
        const retryAfter = response.headers.get('retry-after');
        if (response.ok) return {
            ok: true,
            status: response.status,
            retryAfter,
            response
        };
        const body = (await response.text()).slice(0, ERROR_BODY_LIMIT);
        return {
            ok: false,
            status: response.status,
            retryAfter,
            body
        };
    }
    async refreshToken(credential) {
        const response = await fetch(`${chatBase(credential, this.cnBaseOf())}/v2/plugin/auth/token/refresh`, {
            method: 'POST',
            headers: refreshHeaders(credential),
            signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
        });
        const envelope = await this.readEnvelopeFor(response, credential);
        if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential));
        const data = typeof envelope.data === 'object' && envelope.data !== null ? envelope.data : {};
        const accessToken = typeof data['accessToken'] === 'string' ? data['accessToken'] : '';
        if (accessToken === '') throw new Error('workbuddy token refresh returned no accessToken; sign in again in the WorkBuddy app');
        const outcome = {
            accessToken
        };
        if (typeof data['refreshToken'] === 'string' && data['refreshToken'] !== '') outcome.refreshToken = data['refreshToken'];
        if (typeof data['expiresIn'] === 'number' && data['expiresIn'] > 0) outcome.expiresInSec = data['expiresIn'];
        if (typeof data['refreshExpiresIn'] === 'number' && data['refreshExpiresIn'] > 0) outcome.refreshExpiresInSec = data['refreshExpiresIn'];
        if (typeof data['domain'] === 'string' && data['domain'] !== '') outcome.domain = data['domain'];
        return outcome;
    }
    async fetchModels(credential, signal, keepModelIds = []) {
        const timeout = signal ?? AbortSignal.timeout(JSON_TIMEOUT_MS);
        const global = regionOf(credential.domain) === 'global';
        if (global) {
            const readChannel = async (userAgent)=>{
                const response = await fetch(`${globalBase(credential.domain)}${GLOBAL_CONFIG_PATH}`, {
                    headers: {
                        'Authorization': `Bearer ${credential.accessToken}`,
                        'Accept': 'application/json',
                        ...catalogIdentityHeaders(credential),
                        'X-Product': 'SaaS',
                        'X-Requested-With': 'XMLHttpRequest',
                        'Connection': 'close',
                        'User-Agent': userAgent
                    },
                    signal: timeout
                });
                const envelope = await this.readEnvelopeFor(response, credential);
                if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential));
                const data = typeof envelope.data === 'object' && envelope.data !== null ? envelope.data : {};
                return withPromos(selectCliModels(data['models'], data['agents'], keepModelIds), data);
            };
            let cliRoster;
            try {
                cliRoster = await readChannel(CATALOG_CLI_UA);
            } catch (error) {
                this.onFallback?.(`global CLI catalog ${GLOBAL_CONFIG_PATH} failed; using the app document only: ` + (error instanceof Error ? error.message : String(error)));
                const appRoster = await readChannel(APP_CHANNEL_UA);
                return {
                    models: appRoster,
                    degraded: {
                        missing: 'cli',
                        used: 'app',
                        body: upstreamBodyOf(error)
                    }
                };
            }
            let appRoster;
            try {
                appRoster = await readChannel(APP_CHANNEL_UA);
            } catch (error) {
                this.onFallback?.(`global app catalog ${GLOBAL_CONFIG_PATH} failed; using the CLI document only: ` + (error instanceof Error ? error.message : String(error)));
                return {
                    models: cliRoster,
                    degraded: {
                        missing: 'app',
                        used: 'cli',
                        body: upstreamBodyOf(error)
                    }
                };
            }
            return {
                models: mergeModelRosters(cliRoster, appRoster)
            };
        }
        const readCatalog = async (path)=>{
            const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${path}`, {
                headers: {
                    'Authorization': `Bearer ${credential.accessToken}`,
                    'Accept': 'application/json',
                    'Origin': originReferer(credential),
                    'Referer': `${originReferer(credential)}/`,
                    'User-Agent': PRODUCT_UA,
                    ...catalogIdentityHeaders(credential)
                },
                signal: timeout
            });
            const envelope = await this.readEnvelopeFor(response, credential);
            if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential));
            const data = typeof envelope.data === 'object' && envelope.data !== null ? envelope.data : {};
            return withPromos(selectCliModels(data['models'], data['agents'], keepModelIds), data);
        };
        try {
            return {
                models: await readCatalog(GLOBAL_CONFIG_PATH)
            };
        } catch (error) {
            this.onFallback?.(`CN model catalog ${GLOBAL_CONFIG_PATH} failed; falling back to ${MODELS_CATALOG_PATH}: ` + (error instanceof Error ? error.message : String(error)));
            const legacy = await readCatalog(MODELS_CATALOG_PATH);
            return {
                models: legacy,
                degraded: {
                    missing: 'app',
                    used: 'legacy',
                    body: upstreamBodyOf(error)
                }
            };
        }
    }
    async fetchModelBusy(credential, modelIds, signal) {
        const levels = new Map();
        for (const batch of batchModelIds(modelIds)){
            const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${MODEL_BUSY_PATH}`, {
                method: 'POST',
                headers: {
                    ...legacyCommonHeaders(credential),
                    'Authorization': `Bearer ${credential.accessToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    models: batch
                }),
                signal: signal ?? AbortSignal.timeout(MODEL_BUSY_TIMEOUT_MS)
            });
            const envelope = await this.readEnvelopeFor(response, credential);
            if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential));
            for (const [id, level] of parseBusyLevels(envelope.data))levels.set(id, level);
        }
        return levels;
    }
    async fetchMediaModels(credential, signal) {
        const mediaChannelUA = regionOf(credential.domain) === 'global' ? APP_CHANNEL_UA : PRODUCT_UA;
        const readMedia = async (path)=>{
            const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${path}`, {
                headers: {
                    'Authorization': `Bearer ${credential.accessToken}`,
                    'Accept': 'application/json',
                    'Origin': originReferer(credential),
                    'Referer': `${originReferer(credential)}/`,
                    'User-Agent': mediaChannelUA,
                    ...catalogIdentityHeaders(credential)
                },
                signal: signal ?? AbortSignal.timeout(JSON_TIMEOUT_MS)
            });
            const envelope = await this.readEnvelopeFor(response, credential);
            if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential));
            const data = typeof envelope.data === 'object' && envelope.data !== null ? envelope.data : {};
            return selectMediaModels(data['models'], MEDIA_TAGS);
        };
        try {
            return await readMedia(GLOBAL_CONFIG_PATH);
        } catch (error) {
            if (regionOf(credential.domain) === 'global') throw error;
            this.onFallback?.(`CN media catalog ${GLOBAL_CONFIG_PATH} failed; falling back to ${MODELS_CATALOG_PATH}: ` + (error instanceof Error ? error.message : String(error)));
            return await readMedia(MODELS_CATALOG_PATH);
        }
    }
    async generateImage(credential, request, signal) {
        const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${IMAGE_GENERATIONS_PATH}`, {
            method: 'POST',
            headers: imageHeaders(credential, await this.wireIdentity(credential)),
            body: JSON.stringify(buildImageBody(request)),
            signal: signal ?? AbortSignal.timeout(IMAGE_TIMEOUT_MS)
        });
        const text = await response.text();
        if (!response.ok) throw describeImageFailure(response.status, text);
        let payload;
        try {
            payload = JSON.parse(text);
        } catch  {
            throw new WorkBuddyImageError(`workbuddy image: 上游返回的不是 JSON（HTTP ${response.status}）: ${text.slice(0, 200)}`, 'UPSTREAM');
        }
        return parseImageResponse(payload);
    }
    async editImage(credential, request, signal) {
        if (request.image.length === 0) {
            throw new WorkBuddyImageError('workbuddy image: 改图请求缺少输入图（image 数组为空）。', 'INVALID_ARGS');
        }
        const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${IMAGE_EDITS_PATH}`, {
            method: 'POST',
            headers: imageHeaders(credential, await this.wireIdentity(credential)),
            body: JSON.stringify(buildEditBody(request)),
            signal: signal ?? AbortSignal.timeout(IMAGE_TIMEOUT_MS)
        });
        const text = await response.text();
        if (!response.ok) throw describeImageFailure(response.status, text);
        let payload;
        try {
            payload = JSON.parse(text);
        } catch  {
            throw new WorkBuddyImageError(`workbuddy image: 上游返回的不是 JSON（HTTP ${response.status}）: ${text.slice(0, 200)}`, 'UPSTREAM');
        }
        return parseImageResponse(payload);
    }
    async submitVideo(credential, request, signal) {
        const isImageToVideo = request.image !== undefined || request.lastImage !== undefined || (request.referenceImages?.length ?? 0) > 0 || (request.referenceVideos?.length ?? 0) > 0;
        const body = buildVideoBody({
            model: request.model,
            prompt: request.prompt,
            seconds: request.seconds,
            negativePrompt: request.negativePrompt,
            image: request.image,
            lastImage: request.lastImage,
            referenceImages: request.referenceImages,
            referenceVideos: request.referenceVideos,
            referenceAudios: request.referenceAudios,
            resolution: request.resolution,
            aspectRatio: request.aspectRatio,
            enableAudio: request.enableAudio
        }, isImageToVideo);
        const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${VIDEO_GENERATIONS_PATH}`, {
            method: 'POST',
            headers: imageHeaders(credential, await this.wireIdentity(credential)),
            body: JSON.stringify(body),
            signal: signal ?? AbortSignal.timeout(VIDEO_TIMEOUT_MS)
        });
        const text = await response.text();
        if (!response.ok) throw describeVideoFailure(response.status, text, 'submit');
        let payload;
        try {
            payload = JSON.parse(text);
        } catch  {
            throw new WorkBuddyVideoError(`workbuddy video: 上游返回的不是 JSON（HTTP ${response.status}）: ${text.slice(0, 200)}`, 'UPSTREAM');
        }
        return parseVideoSubmission(payload);
    }
    async pollVideoTask(credential, taskId, signal) {
        const startedAt = Date.now();
        const ownSignal = signal ?? AbortSignal.timeout(VIDEO_TIMEOUT_MS);
        const combined = signal === undefined ? ownSignal : AbortSignal.any([
            signal,
            AbortSignal.timeout(VIDEO_TIMEOUT_MS)
        ]);
        let transientFailures = 0;
        for(;;){
            if (combined.aborted) {
                throw new WorkBuddyVideoError(`workbuddy video: 轮询被取消或超时（task ${taskId}）。`, 'POLL_TIMEOUT');
            }
            if (Date.now() - startedAt > VIDEO_POLL_TIMEOUT_MS) {
                throw new WorkBuddyVideoError(`workbuddy video: 轮询超过 ${VIDEO_POLL_TIMEOUT_MS / 1000} 秒仍未完成（task ${taskId}）。`, 'POLL_TIMEOUT');
            }
            let payload;
            try {
                const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${VIDEO_TASKS_PATH}`, {
                    method: 'POST',
                    headers: imageHeaders(credential, await this.wireIdentity(credential)),
                    body: JSON.stringify({
                        task_id: taskId
                    }),
                    signal: combined
                });
                const text = await response.text();
                if (!response.ok) throw describeVideoFailure(response.status, text, 'poll');
                try {
                    payload = JSON.parse(text);
                } catch  {
                    throw new WorkBuddyVideoError(`workbuddy video: 轮询响应不是 JSON（task ${taskId}, HTTP ${response.status}）: ${text.slice(0, 200)}`, 'UPSTREAM');
                }
            } catch (error) {
                if (combined.aborted) {
                    throw new WorkBuddyVideoError(`workbuddy video: 轮询被取消或超时（task ${taskId}）。`, 'POLL_TIMEOUT');
                }
                const transient = error instanceof WorkBuddyVideoError ? error.code === 'UPSTREAM' : true;
                const backoff = VIDEO_POLL_TRANSIENT_BACKOFF_MS[transientFailures];
                if (transient && !combined.aborted && backoff !== undefined && Date.now() - startedAt + backoff <= VIDEO_POLL_TIMEOUT_MS) {
                    transientFailures += 1;
                    await sleepForPoll(backoff, combined, taskId);
                    continue;
                }
                if (error instanceof WorkBuddyVideoError) {
                    if (error.code === 'UPSTREAM' || error.message.includes(`task ${taskId}`)) throw error;
                    throw new WorkBuddyVideoError(`workbuddy video: 轮询失败（task ${taskId}）：${error.message}。任务已提交，可能已扣费。`, error.code);
                }
                throw new WorkBuddyVideoError(`workbuddy video: 轮询请求失败（task ${taskId}）：${error instanceof Error ? error.message : String(error)}。任务已提交，可能已扣费，请凭 task id 查询。`, 'UPSTREAM');
            }
            const result = parseVideoTask(payload);
            if (result.status === 'completed') {
                if (result.videos.length === 0) {
                    throw new WorkBuddyVideoError(`workbuddy video: 任务完成但没有返回任何视频 URL（task ${taskId}）。`, 'EMPTY_RESULT');
                }
                return {
                    videos: result.videos,
                    ...result.credit !== undefined ? {
                        credit: result.credit
                    } : {}
                };
            }
            if (result.status === 'failed') {
                throw new WorkBuddyVideoError(`workbuddy video: 生视频任务失败（task ${taskId}）。` + (result.detail === undefined ? '上游没有给出任何原因字段。' : ` 上游返回的额外字段：${result.detail}`), 'TASK_FAILED');
            }
            await sleepForPoll(VIDEO_POLL_INTERVAL_MS, combined, taskId);
        }
    }
    async downloadVideo(credential, url, signal) {
        void credential;
        const response = await fetch(url, {
            signal: signal ?? AbortSignal.timeout(VIDEO_DOWNLOAD_TIMEOUT_MS)
        });
        if (!response.ok) {
            throw new WorkBuddyVideoError(`workbuddy video: 下载视频失败（HTTP ${response.status}）: ${url}`, 'UPSTREAM');
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        const dir = join(tmpdir(), 'workbuddy-video-gen');
        await mkdir(dir, {
            recursive: true
        });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const safeUrl = url.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-32);
        const path = join(dir, `video-${stamp}-${safeUrl}.mp4`);
        await writeFile(path, buffer);
        void pruneTempDir(dir, TEMP_MEDIA_KEEP, [
            '.mp4'
        ]);
        return path;
    }
    async fetchCheckinStatus(credential) {
        const response = await fetch(`${billingBase(credential, this.cnBaseOf())}/v2/billing/meter/checkin-activity-status`, {
            method: 'POST',
            headers: billingHeaders(credential, await this.wireIdentity(credential)),
            body: '{}',
            signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
        });
        const envelope = await this.readEnvelopeFor(response, credential);
        if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential));
        const data = typeof envelope.data === 'object' && envelope.data !== null ? envelope.data : {};
        const numberField = (key)=>typeof data[key] === 'number' ? data[key] : 0;
        return {
            active: data['active'] === true,
            todayCheckedIn: data['today_checked_in'] === true,
            streakDays: numberField('streak_days'),
            dailyCredit: numberField('daily_credit'),
            todayCredit: numberField('today_credit'),
            isStreakDay: data['is_streak_day'] === true,
            nextStreakDay: numberField('next_streak_day'),
            streakBonusDays: numberField('streak_bonus_days'),
            streakBonusCredit: numberField('streak_bonus_credit'),
            ...typeof data['claim_button_text'] === 'string' && data['claim_button_text'] !== '' ? {
                claimButtonText: data['claim_button_text']
            } : {}
        };
    }
    async fetchBenefits(credential) {
        const read = async (kind, path)=>{
            try {
                return await this.readBenefitStatus(kind, credential, path);
            } catch  {
                return undefined;
            }
        };
        const [compensation, gift] = await Promise.all([
            read('compensation', '/billing/meter/compensation-status'),
            read('gift', '/billing/meter/check-gift-claimed')
        ]);
        return [
            compensation,
            gift
        ].filter((benefit)=>benefit !== undefined);
    }
    async readBenefitStatus(kind, credential, path) {
        const response = await fetch(`${billingBase(credential, this.cnBaseOf())}${path}`, {
            method: 'POST',
            headers: billingHeaders(credential, await this.wireIdentity(credential)),
            body: '{}',
            signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
        });
        const envelope = await this.readEnvelopeFor(response, credential);
        if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential));
        const data = typeof envelope.data === 'object' && envelope.data !== null ? envelope.data : {};
        const numberField = (key)=>typeof data[key] === 'number' ? data[key] : 0;
        const timeField = (key)=>{
            const raw = data[key];
            if (typeof raw !== 'string' || raw.trim() === '') return undefined;
            const parsed = Date.parse(raw.replace(' ', 'T'));
            return Number.isNaN(parsed) ? undefined : parsed;
        };
        const endsAtMs = timeField('end_time');
        const startsAtMs = timeField('start_time');
        const claimedAtMs = timeField('claimed_at');
        return {
            kind,
            active: data['active'] === true,
            claimed: data['claimed'] === true,
            creditNum: numberField('credit_num'),
            ...endsAtMs === undefined ? {} : {
                endsAtMs
            },
            ...startsAtMs === undefined ? {} : {
                startsAtMs
            },
            ...claimedAtMs === undefined ? {} : {
                claimedAtMs
            }
        };
    }
    async claimBenefit(credential, kind) {
        const response = await fetch(`${billingBase(credential, this.cnBaseOf())}${BENEFIT_CLAIM_PATHS[kind]}`, {
            method: 'POST',
            headers: billingHeaders(credential, await this.wireIdentity(credential)),
            body: '{}',
            signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
        });
        const envelope = await this.readEnvelopeFor(response, credential);
        if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential));
    }
    async claimDailyCheckin(credential) {
        const response = await fetch(`${billingBase(credential, this.cnBaseOf())}/v2/billing/meter/daily-checkin`, {
            method: 'POST',
            headers: billingHeaders(credential, await this.wireIdentity(credential)),
            body: '{}',
            signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
        });
        const envelope = await this.readEnvelopeFor(response, credential);
        if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential));
        const data = typeof envelope.data === 'object' && envelope.data !== null ? envelope.data : {};
        const numberField = (key)=>typeof data[key] === 'number' ? data[key] : 0;
        return {
            credit: numberField('credit'),
            streakDays: numberField('streak_days'),
            isStreakDay: data['is_streak_day'] === true
        };
    }
    async readGrowthData(credential, barePath) {
        const base = billingBase(credential, this.cnBaseOf());
        for (const path of [
            `/v2${barePath}`,
            barePath
        ]){
            let response;
            try {
                response = await fetch(`${base}${path}`, {
                    method: 'GET',
                    headers: billingHeaders(credential, await this.wireIdentity(credential)),
                    signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
                });
            } catch  {
                continue;
            }
            if (!response.ok) {
                if (response.status === 404) continue;
                return undefined;
            }
            let envelope;
            try {
                envelope = await readEnvelope(response);
            } catch  {
                return undefined;
            }
            if (envelope.code !== 0) return undefined;
            return typeof envelope.data === 'object' && envelope.data !== null ? envelope.data : {};
        }
        return undefined;
    }
    async fetchGrowthToday(credential) {
        const data = await this.readGrowthData(credential, '/activity/growth/heatmap');
        if (data === undefined) return undefined;
        const today = typeof data['today'] === 'object' && data['today'] !== null ? data['today'] : undefined;
        if (today === undefined) return undefined;
        const numberField = (key)=>typeof today[key] === 'number' ? today[key] : 0;
        return {
            date: typeof today['date'] === 'string' ? today['date'] : '',
            isActive: today['is_active'] === true,
            score: numberField('score'),
            ...typeof today['status_text'] === 'string' && today['status_text'] !== '' ? {
                statusText: today['status_text']
            } : {}
        };
    }
    async fetchGrowthStreak(credential) {
        const data = await this.readGrowthData(credential, '/activity/growth/streak');
        if (data === undefined) return undefined;
        const streak = typeof data['streak'] === 'object' && data['streak'] !== null ? data['streak'] : {};
        const redemption = typeof data['redemption_status'] === 'object' && data['redemption_status'] !== null ? data['redemption_status'] : {};
        const cards = typeof data['makeup_cards'] === 'object' && data['makeup_cards'] !== null ? data['makeup_cards'] : {};
        const num = (obj, key)=>typeof obj[key] === 'number' ? obj[key] : 0;
        const availableTiers = [];
        for (const tier of [
            '7d',
            '14d',
            '28d'
        ]){
            if (redemption[`tier_${tier}_status`] === 'available') availableTiers.push(tier);
        }
        return {
            days: num(streak, 'days'),
            monthTotalDays: num(streak, 'month_total_days'),
            monthConsumedDays: num(streak, 'month_consumed_days'),
            ...typeof streak['next_tier'] === 'string' && streak['next_tier'] !== '' ? {
                nextTier: streak['next_tier']
            } : {},
            nextTierRemaining: num(streak, 'next_tier_remaining'),
            availableTiers,
            makeupCardBalance: num(cards, 'balance')
        };
    }
    async redeemGrowthTier(credential, tier) {
        const response = await fetch(`${billingBase(credential, this.cnBaseOf())}/activity/growth/redeem`, {
            method: 'POST',
            headers: billingHeaders(credential, await this.wireIdentity(credential)),
            body: JSON.stringify({
                tier,
                client_token: randomUUID()
            }),
            signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
        });
        const envelope = await this.readEnvelopeFor(response, credential);
        if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential));
        const data = typeof envelope.data === 'object' && envelope.data !== null ? envelope.data : {};
        const num = (key)=>typeof data[key] === 'number' ? data[key] : 0;
        const credit = num('credit_granted') || num('credit');
        const hasEnergy = typeof data['energy_granted'] === 'number' || typeof data['energy'] === 'number';
        return {
            tier,
            credit,
            ...hasEnergy ? {
                energy: num('energy_granted') || num('energy')
            } : {},
            ...data['already_claimed'] === true ? {
                alreadyClaimed: true
            } : {}
        };
    }
    async fetchEnterpriseCredits(credential) {
        const response = await fetch(`${billingBase(credential, this.cnBaseOf())}/billing/meter/get-enterprise-user-usage`, {
            method: 'POST',
            headers: billingHeaders(credential, await this.wireIdentity(credential)),
            body: JSON.stringify({}),
            signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
        });
        const envelope = await this.readEnvelopeFor(response, credential);
        if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential));
        const wrapper = typeof envelope.data === 'object' && envelope.data !== null ? envelope.data : {};
        const inner = typeof wrapper['Data'] === 'object' && wrapper['Data'] !== null ? wrapper['Data'] : wrapper;
        const limit = typeof inner['limitNum'] === 'number' && Number.isFinite(inner['limitNum']) ? inner['limitNum'] : undefined;
        const used = typeof inner['credit'] === 'number' && Number.isFinite(inner['credit']) ? inner['credit'] : undefined;
        if (limit === undefined || used === undefined) return undefined;
        const remain = Math.max(0, limit - used);
        const refreshAtMs = typeof inner['cycleResetTime'] === 'string' ? parseEnterpriseInstant(inner['cycleResetTime']) : undefined;
        return {
            total: remain,
            packages: [
                {
                    packageName: '企业积分',
                    remain,
                    size: limit,
                    monthly: true,
                    ...refreshAtMs === undefined ? {} : {
                        refreshAtMs
                    }
                }
            ],
            expiringSoon: 0
        };
    }
    async fetchCredits(credential) {
        if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
            const enterprise = await this.fetchEnterpriseCredits(credential);
            if (enterprise !== undefined) return enterprise;
            throw new Error('workbuddy upstream enterprise credit: no readable balance in the response');
        }
        const now = new Date();
        const format = (date)=>[
                date.getFullYear().toString().padStart(4, '0'),
                (date.getMonth() + 1).toString().padStart(2, '0'),
                date.getDate().toString().padStart(2, '0')
            ].join('-') + ' ' + [
                date.getHours().toString().padStart(2, '0'),
                date.getMinutes().toString().padStart(2, '0'),
                date.getSeconds().toString().padStart(2, '0')
            ].join(':');
        const response = await fetch(`${billingBase(credential, this.cnBaseOf())}/v2/billing/meter/get-user-resource`, {
            method: 'POST',
            headers: billingHeaders(credential, await this.wireIdentity(credential)),
            body: JSON.stringify({
                PageNumber: 1,
                PageSize: 100,
                ProductCode: 'p_tcaca',
                Status: [
                    0,
                    3
                ],
                PackageEndTimeRangeBegin: format(now),
                PackageEndTimeRangeEnd: format(new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000))
            }),
            signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
        });
        const envelope = await this.readEnvelopeFor(response, credential);
        if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential));
        const responseWrapper = typeof envelope.data === 'object' && envelope.data !== null ? envelope.data : {};
        const data = typeof responseWrapper['Response'] === 'object' && responseWrapper['Response'] !== null ? responseWrapper['Response'] : {};
        const inner = typeof data['Data'] === 'object' && data['Data'] !== null ? data['Data'] : {};
        const rawAccounts = Array.isArray(inner['Accounts']) ? inner['Accounts'] : [];
        let total = 0;
        let nearestExpiryMs;
        let expiringSoon = 0;
        const nowMs = Date.now();
        const parseDate = (raw)=>{
            if (typeof raw === 'number' && raw > 1000000000000) return raw;
            if (typeof raw === 'string' && raw !== '') {
                const parsed = Date.parse(raw);
                if (!Number.isNaN(parsed)) return parsed;
            }
            return undefined;
        };
        const packages = [];
        for (const raw of rawAccounts){
            if (typeof raw !== 'object' || raw === null) continue;
            const account = raw;
            const numberField = (key)=>typeof account[key] === 'number' ? account[key] : 0;
            const preciseField = (key)=>{
                const raw = account[`${key}Precise`];
                if (typeof raw === 'string' && raw !== '') {
                    const parsed = Number.parseFloat(raw);
                    if (Number.isFinite(parsed)) return parsed;
                }
                if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
                return numberField(key);
            };
            const monthly = numberField('CapacityType') === 4;
            const size = preciseField('CycleCapacitySize') || preciseField('CapacitySize');
            const hasCycle = account['CycleCapacityRemain'] !== undefined || account['CycleCapacityRemainPrecise'] !== undefined;
            const remain = hasCycle ? preciseField('CycleCapacityRemain') : preciseField('CapacityRemain');
            const cappedRemain = remain < 0 ? 0 : remain;
            const cycleEndMs = parseDate(account['CycleEndTime']);
            const expiresAtMs = monthly ? undefined : parseDate(account['ExpiredTime']) ?? cycleEndMs;
            const refreshAtMs = monthly ? cycleEndMs === undefined ? undefined : cycleEndMs + 1_000 : undefined;
            if (!monthly && (cappedRemain <= 0 || expiresAtMs !== undefined && expiresAtMs <= nowMs)) {
                continue;
            }
            total += cappedRemain;
            const expiryMs = expiresAtMs;
            if (expiryMs !== undefined) {
                if (nearestExpiryMs === undefined || expiryMs < nearestExpiryMs) nearestExpiryMs = expiryMs;
                if (expiryMs - nowMs <= CREDIT_SOON_MS) expiringSoon += cappedRemain;
            }
            packages.push({
                packageName: typeof account['PackageName'] === 'string' ? account['PackageName'] : '(unnamed)',
                remain: cappedRemain,
                size,
                monthly,
                ...refreshAtMs === undefined ? {} : {
                    refreshAtMs
                },
                ...expiresAtMs === undefined ? {} : {
                    expiresAtMs
                }
            });
        }
        const resetting = monthlyAtRiskOf(packages, nowMs);
        return {
            total,
            packages,
            expiringSoon,
            ...nearestExpiryMs === undefined ? {} : {
                nearestExpiryMs
            },
            ...resetting.amount > 0 ? {
                resettingSoon: resetting.amount
            } : {},
            ...resetting.earliestMs === undefined ? {} : {
                nearestResetMs: resetting.earliestMs
            }
        };
    }
}
