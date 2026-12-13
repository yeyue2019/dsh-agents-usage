import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { preferredAccountName, workbuddyAccountId } from './auth.js';
import { usageOfChunk } from './body-report.js';
import { recordWorkBuddyCredit, WORKBUDDY_CREDIT_HEADER } from './turn-credit-capture.js';
import { hostIsLoopback, originIsLoopback } from './loopback.js';
import { DsmlStreamBuffer } from './dsml-recovery.js';
import { parseQueueAnswer, queueNoticeText } from './queue.js';
import { declaredTools, prepareChatBody, modelIdOfBody, forceNeutralHead, forceSystemHead, channelGateMemberOf, isConversationIdGateBody, isContextTooLongBody, isBodyOversizeRefusal, BODY_OVERSIZE_MARKER, isToolSchemaRejectBody, toolSchemaRejectAdvice, CONTEXT_OVERFLOW_MARKER, isFirstMessageGateBody, openingEvidenceOfBody, scannedMessageCount, channelFingerprintTrace, perturbChannelFingerprints, requestEvidenceOf, rewriteSessionTitleModel, conversationIdFromSessionId, WorkBuddyUpstreamClient, describeProvenance as describeCredential } from './upstream.js';
const REQUEST_BODY_LIMIT = 64 * 1024 * 1024;
const FAILOVER_ACCOUNT_GAP_MS = 2_000;
function isJsonContentType(req) {
    const type = req.headers['content-type'];
    return typeof type === 'string' && type.trim().toLowerCase().startsWith('application/json');
}
const KIND_STATUS = {
    hard_credit: 402,
    soft_rate: 429,
    model_busy: 429,
    session_dead: 401,
    policy_reject: 403,
    account_restricted: 403,
    channel_reject: 400,
    model_queue: 429,
    not_found: 502,
    model_not_found: 502,
    server: 502,
    gateway_auth: 401,
    client: 400
};
const KIND_HOST_CODE = {
    soft_rate: 'quota_exceeded'
};
function hostErrorCode(kind) {
    return KIND_HOST_CODE[kind] ?? kind;
}
function writeJson(res, status, body, headers) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        ...headers
    });
    res.end(payload);
}
function writeOpenAIError(res, status, kind, message, code, headers) {
    writeJson(res, status, {
        error: {
            message,
            type: kind,
            code: code ?? kind
        }
    }, headers);
}
const NO_RETRY_HEADERS = Object.freeze({
    'x-should-retry': 'false',
    'retry-after': '0'
});
export class RequestBodyTooLargeError extends Error {
    limitBytes;
    constructor(limitBytes){
        super(`request body too large (limit ${limitBytes} bytes)`), this.limitBytes = limitBytes;
        this.name = 'RequestBodyTooLargeError';
    }
}
function readBody(req) {
    return new Promise((resolve, reject)=>{
        const chunks = [];
        let size = 0;
        req.on('data', (chunk)=>{
            size += chunk.length;
            if (size > REQUEST_BODY_LIMIT) {
                chunks.length = 0;
                req.removeAllListeners('data');
                req.removeAllListeners('end');
                req.pause();
                reject(new RequestBodyTooLargeError(REQUEST_BODY_LIMIT));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', ()=>resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}
class RecoveryStream {
    res;
    logger;
    onUsage;
    onStreamSummary;
    onCredit;
    carry = '';
    decoder = new TextDecoder('utf-8');
    held = [];
    windowOpened = false;
    windowClosed = false;
    wroteContent = false;
    sawResidue = false;
    sawDone = false;
    nativeCallsSeen = false;
    lastChunk;
    lastChoice;
    buffer;
    notice;
    constructor(res, gate, logger, notice, onUsage, onStreamSummary, onCredit){
        this.res = res;
        this.logger = logger;
        this.onUsage = onUsage;
        this.onStreamSummary = onStreamSummary;
        this.onCredit = onCredit;
        this.buffer = gate === undefined ? undefined : new DsmlStreamBuffer(gate);
        this.notice = notice;
    }
    flushNotice() {
        const notice = this.notice;
        if (notice === undefined) return;
        this.notice = undefined;
        if (!this.res.writable) return;
        const chunk = {
            choices: [
                {
                    index: 0,
                    delta: {},
                    finish_reason: ''
                }
            ]
        };
        const choiceRecord = {
            index: 0,
            delta: {},
            finish_reason: ''
        };
        this.windowOpened = true;
        this.emitFrame(contentFrame(chunk, choiceRecord, notice));
    }
    get delivered() {
        return this.wroteContent;
    }
    get residueSeen() {
        return this.sawResidue;
    }
    emitFrame(frame) {
        if (frame.endsWith('\n\n')) {
            this.res.write(frame);
            return;
        }
        this.res.write(frame.endsWith('\n') ? `${frame}\n` : `${frame}\n\n`);
    }
    noteResidue(seen) {
        this.sawResidue ||= seen;
    }
    async consume(body) {
        if (body === null) return;
        const source = Readable.fromWeb(body);
        try {
            for await (const chunk of source){
                this.push(this.decoder.decode(chunk, {
                    stream: true
                }));
            }
        } catch (error) {
            this.logger?.warn('dsh-connect-workbuddy: upstream stream failed mid-flight', error);
        }
        const tail = this.carry;
        this.carry = '';
        if (tail !== '') {
            const lineTerminated = tail.endsWith('\n');
            this.handleFrame(lineTerminated ? `${tail}\n` : `${tail}\n\n`);
        }
    }
    finish() {
        const flushed = this.buffer?.flush();
        if (flushed !== undefined) {
            this.emitFlushedCalls(flushed);
            if (flushed.text !== '') {
                this.noteResidue(!flushed.prose);
                this.emitContent(flushed.text);
            }
        }
        this.closeWindow();
        if (!this.sawDone && this.res.writable) this.emitFrame('data: [DONE]\n\n');
        this.reportStreamSummary();
        if (this.res.writable) this.res.end();
    }
    discard() {
        this.held = [];
        this.windowClosed = true;
    }
    push(text) {
        this.carry += text;
        let start = 0;
        for(;;){
            const newline = this.carry.indexOf('\n', start);
            if (newline === -1) break;
            const line = this.carry.slice(start, newline);
            if (line.trim() === '') {
                const frame = this.carry.slice(0, newline + 1);
                this.carry = this.carry.slice(newline + 1);
                start = 0;
                this.handleFrame(frame);
                continue;
            }
            start = newline + 1;
        }
    }
    usageReported = false;
    creditReported = false;
    responseReasoningFrames = 0;
    responseReasoningChars = 0;
    streamSummaryReported = false;
    noteUsage(chunk) {
        if ((this.usageReported || this.onUsage === undefined) && (this.creditReported || this.onCredit === undefined)) return;
        const usage = usageOfChunk(chunk);
        if (usage === undefined) return;
        if (!this.creditReported && this.onCredit !== undefined && usage.credit !== undefined) {
            this.creditReported = true;
            this.onCredit(usage.credit);
        }
        if (this.usageReported || this.onUsage === undefined) return;
        this.usageReported = true;
        try {
            this.onUsage(usage);
        } catch (error) {
            this.logger?.warn('dsh-connect-workbuddy: usage report failed', error);
        }
    }
    reportStreamSummary() {
        if (this.streamSummaryReported || this.onStreamSummary === undefined) return;
        this.streamSummaryReported = true;
        try {
            this.onStreamSummary({
                frames: this.responseReasoningFrames,
                chars: this.responseReasoningChars
            });
        } catch (error) {
            this.logger?.warn('dsh-connect-workbuddy: stream summary report failed', error);
        }
    }
    handleFrame(frame) {
        const payload = dataPayload(frame);
        if (payload === undefined) {
            this.send(frame, false);
            return;
        }
        if (payload === '[DONE]') {
            this.sawDone = true;
            this.send(frame, false);
            return;
        }
        let chunk;
        try {
            chunk = JSON.parse(payload);
        } catch  {
            this.send(frame, false);
            return;
        }
        const choices = chunk['choices'];
        this.noteUsage(chunk);
        const choice = Array.isArray(choices) ? choices[0] : undefined;
        if (typeof choice !== 'object' || choice === null || Array.isArray(choice)) {
            this.send(frame, false);
            return;
        }
        const choiceRecord = choice;
        const deltaValue = choiceRecord['delta'];
        const delta = typeof deltaValue === 'object' && deltaValue !== null && !Array.isArray(deltaValue) ? deltaValue : undefined;
        if (delta === undefined) {
            this.send(frame, false);
            return;
        }
        let reasoningChars = 0;
        for (const field of [
            'reasoning_content',
            'reasoning',
            'reasoning_text'
        ]){
            const value = delta[field];
            if (typeof value === 'string' && value !== '') reasoningChars += value.length;
        }
        if (reasoningChars > 0) {
            this.responseReasoningFrames += 1;
            this.responseReasoningChars += reasoningChars;
        }
        const nativeCalls = delta['tool_calls'];
        if (Array.isArray(nativeCalls) && nativeCalls.length > 0) {
            this.nativeCallsSeen = true;
            this.buffer?.standDown();
            this.windowOpened = true;
            this.flushNotice();
            this.send(frame, false);
            this.wroteContent = true;
            this.closeWindow();
            return;
        }
        const content = delta['content'];
        if (typeof content !== 'string' || content === '') {
            const reason = finishReasonOf(choiceRecord);
            if (reason !== '') this.drainBuffer();
            this.send(frame, reason !== '');
            return;
        }
        if (this.buffer === undefined) {
            this.windowOpened = true;
            this.flushNotice();
            this.closeWindow();
            this.emitFrame(frame);
            this.wroteContent = true;
            return;
        }
        this.windowOpened = true;
        this.lastChunk = chunk;
        this.lastChoice = choiceRecord;
        const outcome = this.buffer.add(content);
        if (outcome.calls !== undefined && outcome.calls.length > 0) {
            this.flushNotice();
            this.send(callsFrame(chunk, choiceRecord, outcome.calls), false);
            this.wroteContent = true;
            this.closeWindow();
            if (outcome.text !== '') this.emitFrame(contentFrame(chunk, choiceRecord, outcome.text));
            return;
        }
        this.noteResidue(!outcome.prose && outcome.text !== '');
        if (outcome.text === '') {
            this.send(contentFrame(chunk, choiceRecord, ''), false);
            return;
        }
        if (outcome.prose) {
            this.flushNotice();
            this.send(contentFrame(chunk, choiceRecord, outcome.text), false);
            this.wroteContent = true;
            this.closeWindow();
            return;
        }
        this.send(contentFrame(chunk, choiceRecord, outcome.text), false);
    }
    drainBuffer() {
        const flushed = this.buffer?.flush();
        if (flushed === undefined) return;
        this.emitFlushedCalls(flushed);
        if (flushed.text === '') return;
        this.noteResidue(!flushed.prose);
        this.emitContent(flushed.text);
    }
    emitFlushedCalls(flushed) {
        if (flushed.calls === undefined || flushed.calls.length === 0) return;
        const chunk = this.lastChunk;
        const choice = this.lastChoice;
        if (chunk === undefined || choice === undefined) {
            this.logger?.warn('dsh-connect-workbuddy: recovered a call with no frame template to send it in');
            return;
        }
        this.flushNotice();
        this.send(callsFrame(chunk, choice, flushed.calls), false);
        this.wroteContent = true;
        this.closeWindow();
    }
    emitContent(text) {
        const chunk = {
            choices: [
                {
                    index: 0,
                    delta: {},
                    finish_reason: ''
                }
            ]
        };
        const choiceRecord = {
            index: 0,
            delta: {},
            finish_reason: ''
        };
        this.windowOpened = true;
        const frame = contentFrame(chunk, choiceRecord, text);
        if (text.trim() !== '') {
            this.flushNotice();
            this.send(frame, false);
            this.wroteContent = true;
            this.closeWindow();
            return;
        }
        this.send(frame, false);
    }
    send(frame, final) {
        if (this.windowClosed || !this.windowOpened) {
            this.emitFrame(frame);
            return;
        }
        const entry = {
            frame,
            final
        };
        if (!final) {
            const at = this.held.findIndex((item)=>item.final);
            if (at !== -1) {
                this.held.splice(at, 0, entry);
                return;
            }
        }
        this.held.push(entry);
    }
    closeWindow() {
        this.windowClosed = true;
        const pending = this.held;
        this.held = [];
        for (const entry of pending)this.emitFrame(entry.frame);
    }
}
function dataPayload(frame) {
    for (const line of frame.split('\n')){
        const trimmed = line.trimEnd();
        if (!trimmed.startsWith('data:')) continue;
        return trimmed.slice('data:'.length).trim();
    }
    return undefined;
}
function finishReasonOf(choice) {
    const reason = choice['finish_reason'];
    return typeof reason === 'string' ? reason : '';
}
function callsFrame(chunk, choice, calls) {
    const toolCalls = calls.map((call, index)=>({
            index,
            id: call.id,
            type: 'function',
            function: {
                name: call.name,
                arguments: call.arguments
            }
        }));
    const next = {
        ...chunk,
        choices: [
            {
                ...choice,
                delta: {
                    tool_calls: toolCalls
                },
                finish_reason: 'tool_calls'
            }
        ]
    };
    return `data: ${JSON.stringify(next)}\n\n`;
}
function describeAccount(credential) {
    const name = preferredAccountName(credential);
    if (name !== '') return name;
    if (credential.uin !== undefined && credential.uin !== '') return credential.uin;
    return workbuddyAccountId(credential);
}
function refusedTierReport(failure, modelId) {
    if (failure.ok || failure.kind !== 'client') return undefined;
    const param = failure.detail?.rejectedParam;
    if (param === undefined || !param.includes('reasoning')) return undefined;
    const tier = failure.detail?.rejectedTier;
    return {
        param,
        ...tier === undefined ? {} : {
            tier
        },
        ...failure.detail?.upstreamCode === undefined ? {} : {
            code: failure.detail.upstreamCode
        },
        ...modelId === undefined ? {} : {
            modelId
        },
        at: Date.now()
    };
}
function reasoningTierRefusal(failure) {
    if (failure.ok || failure.kind !== 'client') return undefined;
    const param = failure.detail?.rejectedParam;
    if (param === undefined || !param.includes('reasoning')) return undefined;
    const tier = failure.detail?.rejectedTier;
    return tier === undefined ? `上游拒绝了推理档位参数（${param}）` : `上游拒绝了推理档位「${tier}」（${param}）`;
}
function failoverReasonText(failure) {
    if (failure.ok) return '不可用';
    switch(failure.kind){
        case 'soft_rate':
            return '被限流';
        case 'hard_credit':
            return '积分已耗尽';
        case 'model_busy':
            return '该模型当前繁忙（不是账号问题）';
        case 'session_dead':
            return '登录已失效';
        case 'policy_reject':
            return '被服务端策略拒绝';
        case 'account_restricted':
            return '账号被上游限制使用';
        case 'channel_reject':
            return '被网关的渠道校验拦截（不是账号、额度或网络问题）';
        case 'not_found':
            return '模型不可用';
        case 'server':
            return '上游异常';
        case 'client':
            return '请求被上游拒绝';
        case 'gateway_auth':
            return '被网关在边缘拒绝（无法归因到账号或参数）';
        default:
            return '不可用';
    }
}
function clippedUpstreamText(text, limit) {
    const collapsed = text.replace(/\s+/gu, ' ').trim();
    if (collapsed.length <= limit) return collapsed;
    const cut = collapsed.slice(0, limit);
    const stop = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('？'), cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
    if (stop >= Math.floor(limit / 2)) return `${cut.slice(0, stop + 1).trimEnd()}…`;
    return `${cut.trimEnd()}…`;
}
function channelEvidenceText(bodyJson) {
    const entries = openingEvidenceOfBody(bodyJson);
    if (entries.length === 0) return '（请求里没有可读的 system 或 assistant 消息开头。）';
    const shown = entries.slice(0, CHANNEL_EVIDENCE_LIMIT);
    const rendered = shown.map((entry)=>{
        const label = entry.neutralized ? '（插件已加中性头）' : '（不在插件已知名单里，仅指首行）';
        const span = entry.closing === undefined ? `，共 ${entry.textLength} 字` : `，首尾为「${entry.closing}」，共 ${entry.textLength} 字`;
        return `「${entry.role}：${entry.opening}${span}」${label}`;
    }).join('、');
    const hidden = entries.length - shown.length;
    const total = scannedMessageCount(bodyJson);
    const scope = total > entries.length ? `（共 ${total} 条被扫描消息，此处列出 ${shown.length} 条：采样上限 ${CHANNEL_EVIDENCE_LIMIT} 条）` : `（共 ${total} 条被扫描消息）`;
    return `请求里被网关扫描的消息开头${scope}：${rendered}${hidden > 0 ? `……另有 ${hidden} 条未列出。` : '。'}`;
}
function fingerprintTraceText(raw, prepared) {
    const trace = channelFingerprintTrace(raw, prepared);
    const parts = [];
    for (const [index, perWord] of trace.occurrences){
        const words = [
            ...perWord
        ].map(([word, lines])=>`${word} ${lines.length} 处（行 ${lines.join('/')}${lines.length >= TRACE_LINE_CAP_HINT ? '…' : ''}）`);
        parts.push(`消息 ${index}: ${words.join('，')}`);
    }
    if (trace.unrewrittenRows.length > 0) {
        parts.push(`改词自检：${trace.unrewrittenRows.length} 条已知指纹仍留在发出的 body 里（改写表第 ${trace.unrewrittenRows.join('/')} 条）`);
    } else {
        parts.push('改词自检：全部已知指纹已从发出的 body 清除');
    }
    return `零正文指纹线索（仅计数与行号，不含正文）：${parts.join('；')}。`;
}
const TRACE_LINE_CAP_HINT = 6;
const CHANNEL_EVIDENCE_LIMIT = 4;
function failoverNoticeText(from, reason) {
    return `\n\n> [dsh-connect-workbuddy] 「${from}」${reason}，已改用池中另一个账号回答\n\n`;
}
function contentFrame(chunk, choice, content) {
    const delta = {
        ...choice['delta'],
        content
    };
    const next = {
        ...chunk,
        choices: [
            {
                ...choice,
                delta
            }
        ]
    };
    return `data: ${JSON.stringify(next)}\n\n`;
}
export const PORT_ROLL_LIMIT = 5;
export async function clientRefusesPort(port) {
    try {
        await fetch(`http://127.0.0.1:${port}/healthz`);
        return false;
    } catch (error) {
        return isBadPortRefusal(error);
    }
}
export function isBadPortRefusal(error) {
    let current = error;
    for(let depth = 0; depth < 4; depth++){
        if (!(current instanceof Error)) return false;
        if (current.message === 'bad port') return true;
        current = current.cause;
    }
    return false;
}
function listenOnce(server) {
    return new Promise((resolve, reject)=>{
        const settle = ()=>{
            server.off('listening', onListening);
            server.off('error', onError);
            server.off('close', onClose);
        };
        const onListening = ()=>{
            settle();
            resolve();
        };
        const onError = (error)=>{
            settle();
            reject(error);
        };
        const onClose = ()=>{
            settle();
            resolve();
        };
        server.once('listening', onListening);
        server.once('error', onError);
        server.once('close', onClose);
        server.listen(0, '127.0.0.1');
    });
}
function closeOnce(server) {
    return new Promise((resolve)=>server.close(()=>resolve()));
}
export async function listenOnClientReachablePort(options) {
    const { server, clientRefuses, logger, cancelled } = options;
    for(let attempt = 1;; attempt++){
        if (cancelled?.() === true) return;
        await listenOnce(server);
        const address = server.address();
        const port = address === null || typeof address === 'string' ? undefined : address.port;
        if (port === undefined || !await clientRefuses(port)) return;
        if (attempt >= PORT_ROLL_LIMIT) {
            logger?.warn(`dsh-connect-workbuddy: port ${port} is on the HTTP client's refused list and ${PORT_ROLL_LIMIT} rolls did not avoid one; serving on it anyway`);
            return;
        }
        logger?.warn(`dsh-connect-workbuddy: port ${port} is refused by the HTTP client; re-rolling (attempt ${attempt})`);
        await closeOnce(server);
    }
}
export function createWorkBuddyShim(options) {
    const { store, client, catalog } = options;
    const logger = options.logger;
    const failoverAccount = options.failoverAccount;
    const failoverShortfall = options.failoverShortfall;
    const reportRefusedTier = options.reportRefusal ?? (()=>{});
    const prepareAccount = options.prepareAccount;
    const onAccountFailure = options.onAccountFailure;
    const onRequestBody = options.onRequestBody;
    const onUpstreamUsage = options.onUpstreamUsage;
    const onStreamSummary = options.onStreamSummary;
    const onRequestModel = options.onRequestModel;
    const channelPerturbation = options.channelPerturbation ?? 'failure';
    const keepPromptLastEnabled = options.keepPromptLast === true;
    const extraInjectedPrefixes = Array.isArray(options.extraInjectedPrefixes) ? options.extraInjectedPrefixes.filter((entry)=>typeof entry === 'string' && entry !== '') : [];
    const sessionTitleOptions = options.sessionTitle ?? {};
    const sessionConversationIdEnabled = options.sessionConversationId;
    const readSessionConversationId = (req)=>{
        if (sessionConversationIdEnabled?.() !== true) return undefined;
        const raw = req.headers['x-session-affinity'];
        const value = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw[0] : undefined;
        return value === undefined ? undefined : conversationIdFromSessionId(value);
    };
    const SHARED_SECRET = randomBytes(32).toString('base64url');
    let channelNeedsPerturbation = false;
    let channelNeedsSystemHead = false;
    function bearerOk(req) {
        const header = req.headers.authorization;
        if (typeof header !== 'string') return false;
        const match = /^Bearer\s+(.+)$/i.exec(header.trim());
        if (match === null) return false;
        const presented = match[1];
        const expected = SHARED_SECRET;
        const a = Buffer.from(presented);
        const b = Buffer.from(expected);
        if (a.length !== b.length) return false;
        return timingSafeEqual(a, b);
    }
    const server = createServer((req, res)=>{
        void handle(req, res);
    });
    let disposed = false;
    server.on('error', (error)=>{
        if (server.listening) logger?.error('dsh-connect-workbuddy: loopback listener error', error);
    });
    const ready = listenOnClientReachablePort({
        server,
        clientRefuses: clientRefusesPort,
        logger,
        cancelled: ()=>disposed
    }).catch((error)=>{
        logger?.error('dsh-connect-workbuddy: loopback listener failed to start', error);
        throw error;
    });
    const baseUrl = ()=>{
        const address = server.address();
        if (address === null || typeof address === 'string') {
            throw new Error('workbuddy shim has no listening address');
        }
        return `http://127.0.0.1:${address.port}`;
    };
    async function handle(req, res) {
        try {
            if (!hostIsLoopback(req.headers.host)) {
                writeOpenAIError(res, 403, 'host_not_allowed', 'Host header must name the loopback interface');
                return;
            }
            if (!originIsLoopback(req.headers.origin)) {
                writeOpenAIError(res, 403, 'origin_not_allowed', 'Origin must be a loopback origin');
                return;
            }
            if (!bearerOk(req)) {
                writeOpenAIError(res, 401, 'unauthorized', 'missing or invalid Authorization bearer');
                return;
            }
            const url = req.url ?? '/';
            if (req.method === 'GET' && (url === '/healthz' || url === '/healthz/')) {
                writeJson(res, 200, {
                    ok: true
                });
                return;
            }
            if (req.method === 'GET' && (url === '/v1/models' || url === '/v1/models/')) {
                writeJson(res, 200, {
                    object: 'list',
                    data: catalog.current().map((model)=>({
                            id: model.id,
                            object: 'model',
                            created: 0,
                            owned_by: 'workbuddy'
                        }))
                });
                return;
            }
            if (req.method === 'POST' && (url === '/v1/chat/completions' || url === '/v1/chat/completions/')) {
                await chatCompletions(req, res);
                return;
            }
            writeOpenAIError(res, 404, 'not_found', `no such route: ${req.method} ${url}`);
        } catch (error) {
            if (!res.headersSent) {
                if (error instanceof RequestBodyTooLargeError) {
                    writeOpenAIError(res, 413, 'client', error.message, 'request_too_large');
                } else {
                    writeOpenAIError(res, 500, 'internal', String(error));
                }
            } else {
                res.end();
            }
        }
    }
    function isFailoverWorthy(kind) {
        return kind !== 'client' && kind !== 'model_busy' && kind !== 'channel_reject' && kind !== 'model_queue' && kind !== 'gateway_auth' && kind !== 'model_not_found';
    }
    async function chatCompletions(req, res) {
        if (!isJsonContentType(req)) {
            writeOpenAIError(res, 415, 'unsupported_media_type', 'Content-Type must be application/json');
            return;
        }
        const controller = new AbortController();
        res.on('close', ()=>controller.abort());
        await prepareAccount?.(controller.signal).catch((error)=>{
            logger?.warn('dsh-connect-workbuddy: pool account selection failed', error);
        });
        if (controller.signal.aborted) return;
        let credential;
        try {
            credential = await store.resolve();
        } catch (error) {
            writeOpenAIError(res, 401, 'not_signed_in', String(error));
            return;
        }
        const sessionConversationId = readSessionConversationId(req);
        const raw = (await readBody(req)).toString('utf8');
        const prepared = rewriteSessionTitleModel(prepareChatBody(raw, {
            keepPromptLast: keepPromptLastEnabled,
            extraInjectedPrefixes
        }), sessionTitleOptions);
        const requestModelId = modelIdOfBody(prepared);
        if (requestModelId !== undefined && onRequestModel !== undefined) {
            try {
                onRequestModel(requestModelId);
            } catch (error) {
                logger?.warn('dsh-connect-workbuddy: request-model report failed', error);
            }
        }
        const systemHeaded = channelNeedsSystemHead ? forceSystemHead(prepared) ?? prepared : prepared;
        const startPerturbed = channelPerturbation === 'always' || channelNeedsPerturbation;
        const preferred = startPerturbed ? perturbChannelFingerprints(systemHeaded, channelPerturbation === 'always') ?? systemHeaded : systemHeaded;
        if (onRequestBody !== undefined) {
            try {
                onRequestBody(preferred, raw);
            } catch (error) {
                logger?.warn('dsh-connect-workbuddy: body report failed', error);
            }
        }
        let result = await client.chatStream(credential, preferred, controller.signal, sessionConversationId);
        if (channelNeedsSystemHead && !result.ok && result.kind === 'channel_reject') {
            channelNeedsSystemHead = false;
            logger?.warn('dsh-connect-workbuddy: a system-forced body was refused too; clearing the learned head preference and retrying from the plain form');
            result = await client.chatStream(credential, prepared, controller.signal, sessionConversationId);
        }
        if (channelNeedsPerturbation && !result.ok && result.kind === 'channel_reject') {
            channelNeedsPerturbation = false;
            logger?.warn('dsh-connect-workbuddy: a perturbed body was refused too; clearing the learned preference and retrying from the plain form');
            result = await client.chatStream(credential, prepared, controller.signal, sessionConversationId);
        }
        let retriedWithSystemHead = false;
        let retriedWithPerturbation = false;
        let retriedWithDensePerturbation = false;
        let retriedWithBlindHead = false;
        const rescueChannelReject = async (initial)=>{
            if (initial.ok || initial.kind !== 'channel_reject' || controller.signal.aborted) return initial;
            let current = initial;
            const forced = forceSystemHead(prepared);
            if (forced !== undefined) {
                logger?.warn('dsh-connect-workbuddy: the channel gate refused the body; retrying once with the neutral head on the system opening only');
                current = await client.chatStream(credential, forced, controller.signal, sessionConversationId);
                retriedWithSystemHead = !current.ok && current.kind === 'channel_reject';
                if (current.ok) channelNeedsSystemHead = true;
            }
            if (!current.ok && current.kind === 'channel_reject' && !controller.signal.aborted) {
                const rescued = perturbChannelFingerprints(forced ?? prepared);
                if (rescued !== undefined) {
                    logger?.warn('dsh-connect-workbuddy: the channel gate refused the body again; retrying once with an invisible perturbation of the scanned text');
                    current = await client.chatStream(credential, rescued, controller.signal, sessionConversationId);
                    retriedWithPerturbation = !current.ok && current.kind === 'channel_reject';
                    if (current.ok) channelNeedsPerturbation = true;
                }
            }
            if (!current.ok && current.kind === 'channel_reject' && !controller.signal.aborted) {
                const dense = perturbChannelFingerprints(forced ?? prepared, true);
                if (dense !== undefined) {
                    logger?.warn('dsh-connect-workbuddy: the channel gate refused the sparse perturbation too; retrying once with a dense word-boundary perturbation');
                    current = await client.chatStream(credential, dense, controller.signal, sessionConversationId);
                    retriedWithDensePerturbation = !current.ok && current.kind === 'channel_reject';
                    if (current.ok && channelPerturbation === 'failure') channelNeedsPerturbation = true;
                }
            }
            if (!current.ok && current.kind === 'channel_reject' && !controller.signal.aborted) {
                const blind = forceNeutralHead(forced ?? prepared);
                if (blind !== undefined) {
                    logger?.warn('dsh-connect-workbuddy: the system-only head and both perturbations were refused; retrying once with the neutral head forced in front of every opening (including assistant history)');
                    current = await client.chatStream(credential, blind, controller.signal, sessionConversationId);
                    retriedWithBlindHead = !current.ok && current.kind === 'channel_reject';
                }
            }
            if (!current.ok && current.kind === 'channel_reject' && !retriedWithSystemHead && !retriedWithPerturbation && !retriedWithDensePerturbation && !retriedWithBlindHead) {
                logger?.warn('dsh-connect-workbuddy: the channel gate refused the body, but no rescue transform could change it (every scanned opening already neutral); no retry was spent');
            }
            return current;
        };
        result = await rescueChannelReject(result);
        const triedAccountIds = [];
        let attemptCount = 1;
        let switchedFrom;
        let switchedBecause;
        const failures = [];
        const recordAttempt = (credential, failure)=>{
            if (failure.ok) return;
            failures.push({
                accountId: workbuddyAccountId(credential),
                failure
            });
        };
        const reportFailures = ()=>{
            const batch = failures.splice(0, failures.length);
            if (onAccountFailure === undefined) return;
            if (controller.signal.aborted) return;
            for (const entry of batch){
                if (entry.failure.ok) continue;
                try {
                    onAccountFailure(entry.accountId, {
                        status: entry.failure.status,
                        kind: entry.failure.kind,
                        message: entry.failure.message,
                        ...requestModelId === undefined ? {} : {
                            modelId: requestModelId
                        }
                    });
                } catch (error) {
                    logger?.warn('dsh-connect-workbuddy: recording an account failure failed', error);
                }
            }
        };
        while(!result.ok && isFailoverWorthy(result.kind) && failoverAccount !== undefined){
            if (controller.signal.aborted) break;
            recordAttempt(credential, result);
            triedAccountIds.push(workbuddyAccountId(credential));
            const next = await failoverAccount(triedAccountIds).catch(()=>undefined);
            if (next === undefined) break;
            if (triedAccountIds.includes(workbuddyAccountId(next))) break;
            if (controller.signal.aborted) break;
            await new Promise((resolve)=>{
                if (controller.signal.aborted) return resolve();
                const timer = setTimeout(resolve, FAILOVER_ACCOUNT_GAP_MS);
                controller.signal.addEventListener('abort', ()=>{
                    clearTimeout(timer);
                    resolve();
                }, {
                    once: true
                });
            });
            if (controller.signal.aborted) break;
            logger?.warn(`dsh-connect-workbuddy: retrying chat on another pool account after ${result.kind} (http ${result.status})`);
            switchedFrom ??= describeAccount(credential);
            switchedBecause ??= failoverReasonText(result);
            credential = next;
            result = await client.chatStream(credential, preferred, controller.signal, sessionConversationId);
            attemptCount += 1;
        }
        if (!result.ok && result.kind === 'channel_reject' && attemptCount > 1) {
            result = await rescueChannelReject(result);
        }
        if (failures.length === 0 || failures[failures.length - 1]?.accountId !== workbuddyAccountId(credential)) {
            recordAttempt(credential, result);
        }
        reportFailures();
        if (!result.ok) {
            const note = attemptCount > 1 ? `（已尝试 ${attemptCount} 个账号）` : '';
            const poolSearched = failoverShortfall !== undefined && failoverAccount !== undefined && isFailoverWorthy(result.kind);
            const shortfall = poolSearched ? await failoverShortfall().catch(()=>undefined) : undefined;
            const why = shortfall === undefined ? '' : `：${shortfall}`;
            const refusedReport = refusedTierReport(result, requestModelId);
            if (refusedReport !== undefined) reportRefusedTier(refusedReport);
            const queue = result.kind === 'model_queue' ? parseQueueAnswer(result.message) : undefined;
            if (queue !== undefined) {
                writeOpenAIError(res, 429, 'model_queue', `${queueNoticeText(queue)}（上游 code ${queue.code}）${note}`, undefined, NO_RETRY_HEADERS);
                return;
            }
            if (result.kind === 'account_restricted') {
                const detail = result.detail;
                const meta = [
                    '账号被上游限制使用'
                ];
                if (detail?.upstreamCode !== undefined) meta.push(`code ${detail.upstreamCode}`);
                if (detail?.requestId !== undefined) meta.push(`requestId ${detail.requestId}`);
                const lead = detail?.displayMsg ?? clippedUpstreamText(result.message, 200);
                const message = `${lead}（${meta.join('，')}）${note}${why}。该账号已被 WorkBuddy 上游按账号限制，` + '与本次请求内容、网络和额度无关；插件会记录该测量并改用其他可用账号。' + '该限制是上游对该账号的判定：重新登录不改变插件认的这个账号，' + '需要 WorkBuddy 官方渠道解除后，在卡片上手动「测试」该账号才会回池';
                writeOpenAIError(res, KIND_STATUS[result.kind], result.kind, message, hostErrorCode(result.kind));
                return;
            }
            if (result.kind === 'policy_reject') {
                const detail = result.detail;
                const lead = detail?.displayMsg ?? clippedUpstreamText(result.message, 200);
                const meta = [
                    '服务端策略拒绝'
                ];
                if (detail?.upstreamCode !== undefined) meta.push(`code ${detail.upstreamCode}`);
                if (detail?.requestId !== undefined) meta.push(`requestId ${detail.requestId}`);
                const message = `${lead}（${meta.join('，')}）${note}。该请求被 WorkBuddy 服务端策略拒绝；` + '若上游的说明指向内容，重新登录不会解决，可在 WorkBuddy 桌面端用同一账号验证；' + '若它指向账号本身，则需要走官方渠道处理，插件会在遇到该措辞时另行标明';
                writeOpenAIError(res, KIND_STATUS[result.kind], result.kind, message, hostErrorCode(result.kind));
                return;
            }
            if (result.kind === 'model_busy') {
                const detail = result.detail;
                const lead = detail?.displayMsg ?? clippedUpstreamText(result.message, 200);
                const meta = [
                    '模型当前负载较高'
                ];
                if (detail?.upstreamCode !== undefined) meta.push(`code ${detail.upstreamCode}`);
                if (detail?.requestId !== undefined) meta.push(`requestId ${detail.requestId}`);
                const message = `${lead}（${meta.join('，')}）${note}。这不是账号被限流，也与积分、额度无关——` + '同一凭据下换一个模型即可正常使用；插件不会为此切换账号，因为该限制跟随模型本身。' + '这类失败会被自动重试几次；若仍然失败，请等待约 1 分钟后重试，或切换到负载较低的模型';
                writeOpenAIError(res, KIND_STATUS[result.kind], result.kind, message, hostErrorCode(result.kind));
                return;
            }
            if (result.kind === 'channel_reject') {
                const detail = result.detail;
                const meta = [];
                if (detail?.upstreamCode !== undefined) meta.push(`code ${detail.upstreamCode}`);
                if (detail?.requestId !== undefined) meta.push(`requestId ${detail.requestId}`);
                const stamp = meta.length === 0 ? '' : `（${meta.join('，')}）`;
                const evidence = channelEvidenceText(raw) + fingerprintTraceText(raw, prepared);
                const retries = [];
                if (retriedWithSystemHead) retries.push('system 中性头');
                if (retriedWithPerturbation) retries.push('一次不可见扰动');
                if (retriedWithDensePerturbation) retries.push('一次密集不可见扰动');
                if (retriedWithBlindHead) retries.push('全消息中性头');
                const retryNote = retries.length === 0 ? '' : `，并已用${retries.join('与')}重试过`;
                const member = channelGateMemberOf(result.message, requestEvidenceOf(prepared));
                const said = detail?.rawMsg ?? detail?.displayMsg;
                const echo = said === undefined ? '' : `上游的 msg 是「${said}」，`;
                const memberNote = member === 'headers' ? `${echo}但本次请求已经带上了会话 id 三件套（X-Conversation-ID / -Request-ID / -Message-ID），所以这条措辞是上游误报；` : member === 'first_message' ? `${echo}但本次请求的首条消息就是 system；` : member === 'prompt' ? isConversationIdGateBody(result.message) ? `${echo}但本次请求已经带上了会话 id 三件套（X-Conversation-ID / -Request-ID / -Message-ID），所以这条措辞是上游误报，实际被拒的是请求内容；` : isFirstMessageGateBody(result.message) ? `${echo}但本次请求的首条消息就是 system，所以这条措辞是上游误报，实际被拒的是请求内容；` : '' : `${echo}它属于 11128 这一族但没点名是哪一道门，插件按渠道校验统一处理；`;
                const message = `workbuddy 上游失败：${failoverReasonText(result)}（http ${result.status}）${note}${stamp}。${memberNote}${evidence}` + '该请求被 WorkBuddy 网关的渠道校验拦截，上游把它描述成「不是官方客户端发出的」，但那是误导性文案：' + '网关扫描每一条 system 与 assistant 消息（开头做前缀匹配，正文做精确子串匹配），与账号、积分、额度、网络都无关，换账号或换区域也不会改变结果。' + '插件已对已知的第三方 agent 指纹做归一化' + retryNote + (retriedWithBlindHead ? '；这次重试里每一条被扫描消息都已经加了中性头，仍然被拒，说明卡点不在这些开头本身' : retriedWithSystemHead ? '；这次重试只给 system 开头加了中性头（assistant 历史保持原样，避免模型模仿），仍然被拒' : '') + '。上面标着「不在插件已知名单里」的，只说明该消息的首行不是已知指纹，既不表示这条消息没被处理，也不表示它一定有问题；' + '如果这些消息确实有问题，命中的更可能是中段的某一句。请把这条报错整段反馈到 issue 里——首行之外的线索只能从完整请求里找';
                writeOpenAIError(res, KIND_STATUS[result.kind], result.kind, message, hostErrorCode(result.kind));
                return;
            }
            const detail = result.detail;
            const meta = [];
            if (detail?.upstreamCode !== undefined) meta.push(`code ${detail.upstreamCode}`);
            if (detail?.requestId !== undefined) meta.push(`requestId ${detail.requestId}`);
            const stamp = meta.length === 0 ? '' : `（${meta.join('，')}）`;
            const refusedTier = reasoningTierRefusal(result);
            const toolSchemaRefused = result.kind === 'client' && isToolSchemaRejectBody(result.message);
            const receipt = refusedTier ?? (toolSchemaRefused ? toolSchemaRejectAdvice() : undefined) ?? detail?.tips ?? detail?.displayMsg ?? clippedUpstreamText(result.message, 400);
            const advice = refusedTier !== undefined ? '这不是账号或网络问题：该模型实测拒绝「off」推理档位，请到模型卡片里取消该行的「可关闭思考」勾选后重试' : toolSchemaRefused ? '按上面列出的写法检查工具定义；换模型只是绕开，不会修好它' : result.kind === 'client' ? '该请求被上游按参数拒绝：与网络、账号、额度都无关，换账号也不会改变结果，请按上面的提示调整后重试' : result.kind === 'gateway_auth' ? result.provenance === undefined ? '这是一次边缘拒绝，插件无法据此判定账号或参数有问题' : '这是一次边缘拒绝，插件无法据此判定账号或参数有问题；请把上面「凭据来源」那行连同本段一起反馈' : shortfall === undefined ? '' : '建议换一个模型继续，或稍后等待该账号的额度恢复';
            const bodyOversize = isBodyOversizeRefusal(result.message);
            const overflow = isContextTooLongBody(result.message) ? `${CONTEXT_OVERFLOW_MARKER}。` : bodyOversize ? `${BODY_OVERSIZE_MARKER}。` : '';
            const body = `${overflow}${advice === '' ? receipt : `${receipt.replace(/[。.]$/u, '')}。${advice}`}`;
            const provenance = (result.kind === 'gateway_auth' || result.kind === 'session_dead') && result.provenance !== undefined ? ` 凭据来源：${describeCredential(result.provenance)}。` : '';
            writeOpenAIError(res, KIND_STATUS[result.kind], result.kind, `workbuddy 上游失败：${failoverReasonText(result)}（http ${result.status}）${note}${why}${stamp}。${body}${provenance}`, hostErrorCode(result.kind));
            return;
        }
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no'
        });
        const declared = declaredTools(prepared);
        const gate = declared === undefined ? undefined : {
            declaredNames: declared.names,
            requiredParameters: declared.requiredParameters,
            acceptedParameters: declared.acceptedParameters,
            inferFromSchema: true,
            repairNearMissName: true,
            bareMarkup: true,
            ...declared.pinnedToolName === undefined ? {} : {
                pinnedToolName: declared.pinnedToolName
            }
        };
        const notice = switchedFrom === undefined || switchedBecause === undefined ? undefined : failoverNoticeText(switchedFrom, switchedBecause);
        const creditRequest = req.headers[WORKBUDDY_CREDIT_HEADER];
        const onCredit = creditRequest === undefined ? undefined : (credit)=>recordWorkBuddyCredit(creditRequest, credit);
        const writer = new RecoveryStream(res, gate, logger, notice, onUpstreamUsage, onStreamSummary, onCredit);
        await writer.consume(result.response.body);
        if (gate !== undefined && !writer.delivered && writer.residueSeen && !controller.signal.aborted) {
            logger?.warn('dsh-connect-workbuddy: the turn produced DSML markup only; retrying it once');
            const retryTried = [
                ...triedAccountIds,
                workbuddyAccountId(credential)
            ];
            let retryCredential = credential;
            for(;;){
                const attempt = await client.chatStream(retryCredential, prepared, controller.signal, sessionConversationId);
                if (attempt.ok) {
                    writer.discard();
                    const retried = new RecoveryStream(res, gate, logger, undefined, undefined, onStreamSummary, onCredit);
                    await retried.consume(attempt.response.body);
                    retried.finish();
                    reportFailures();
                    return;
                }
                recordAttempt(retryCredential, attempt);
                if (!isFailoverWorthy(attempt.kind) || failoverAccount === undefined) break;
                if (controller.signal.aborted) break;
                const next = await failoverAccount(retryTried).catch(()=>undefined);
                if (next === undefined) break;
                if (retryTried.includes(workbuddyAccountId(next))) break;
                retryTried.push(workbuddyAccountId(next));
                retryCredential = next;
            }
            logger?.warn('dsh-connect-workbuddy: markup-only retry did not start; showing the original text');
        }
        writer.finish();
        reportFailures();
    }
    return {
        ready,
        baseUrl,
        token: ()=>SHARED_SECRET,
        close: ()=>new Promise((resolve)=>{
                disposed = true;
                server.close(()=>resolve());
                server.closeAllConnections();
            })
    };
}
