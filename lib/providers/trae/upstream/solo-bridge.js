import { normalizeUsageCache } from './usage-cache.js';
import { randomUUID } from 'node:crypto';
import { SseDecoder, decodeTraeEvent } from './sse.js';
import { toolCallsDefect } from './tool-call-completeness.js';
import { describeFetchError } from './fetch-error.js';
import { TraeStreamFailure } from './upstream.js';
const TRAE_ERROR_HINTS = {
    3004: 'Trae throttled the shared request queue for this account (a rate limit, not the credit balance)',
    4017: 'Trae temporarily restricted this account through risk control',
    1005: 'Trae requires a paid plan for this model; the current account\'s plan does not cover it',
    2001: 'Trae has not published its function config for this route (an upstream condition, not a local credential or config problem)',
    4001: 'Trae does not serve this model under the SOLO function the request used (config_name rejected)',
    4008: 'Trae reports the account\'s SOLO quota is exhausted for this request',
    4011: 'Trae throttled the SOLO channel for this account (a rate limit, not the credit balance)',
    4023: 'Trae does not recognise this model name on the SOLO route that was asked',
    4222: 'The enterprise tenant allowance is exhausted (tenant spend is separate from the personal credit balance; the consumer gateway still has its own)'
};
function traeErrorPlan(extra) {
    let value = extra;
    if (typeof value === 'string') {
        try {
            value = JSON.parse(value);
        } catch  {
            return undefined;
        }
    }
    if (typeof value !== 'object' || value === null) return undefined;
    const plan = value['plan'];
    return typeof plan === 'number' ? plan : undefined;
}
const PROMO_IDENTITY_HINT = 'Trae refused a new-user promo model because the request carried no session identity (a request-body problem, not an upstream outage)';
export function describeTraeFailure(failure) {
    const plan = traeErrorPlan(failure.extra);
    const hint = failure.code === 2001 && /promo request identity/i.test(failure.message) ? PROMO_IDENTITY_HINT : failure.code === undefined ? 'Trae refused the request' : TRAE_ERROR_HINTS[failure.code] ?? 'Trae refused the request';
    const parts = [
        hint,
        ...plan === undefined ? [] : [
            `plan ${plan}`
        ],
        ...failure.code === undefined ? [] : [
            `Trae code ${failure.code}`
        ]
    ];
    const detail = failure.message.trim();
    return detail === '' ? parts.join(' · ') : `${parts.join(' · ')} · upstream: ${detail}`;
}
function classifyTraeFailure(failure) {
    if (failure.code === 1005 || failure.code === 4008) return {
        status: 402,
        kind: 'hard_credit'
    };
    if (failure.code === 3004 || failure.code === 4011 || failure.code === 4017) return {
        status: 429,
        kind: 'soft_rate'
    };
    return {
        status: 400,
        kind: 'client'
    };
}
const KNOWN_FAILURE_CODES = new Set(Object.keys(TRAE_ERROR_HINTS).map(Number));
function traeCodeOf(payload) {
    const raw = payload?.['code'];
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && /^\d+$/.test(raw)) return Number(raw);
    return undefined;
}
function traeFailureOf(decoded) {
    if (decoded.type !== 'unknown') return undefined;
    const payload = decoded.data;
    const code = traeCodeOf(payload);
    if (decoded.event !== 'error' && !(code !== undefined && (code >= 4000 || KNOWN_FAILURE_CODES.has(code)))) return undefined;
    return {
        ...code === undefined ? {} : {
            code
        },
        message: typeof payload?.['message'] === 'string' ? payload['message'] : '',
        ...payload?.['extra'] === undefined ? {} : {
            extra: payload['extra']
        }
    };
}
function normalizeToolCalls(value) {
    if (!Array.isArray(value)) return [];
    const calls = [];
    for (const raw of value){
        if (typeof raw !== 'object' || raw === null) continue;
        const record = raw;
        const rawFunction = typeof record['function_call'] === 'object' && record['function_call'] !== null ? record['function_call'] : typeof record['function'] === 'object' && record['function'] !== null ? record['function'] : {};
        const fn = {
            ...typeof rawFunction['name'] === 'string' ? {
                name: rawFunction['name']
            } : {},
            ...typeof rawFunction['arguments'] === 'string' ? {
                arguments: rawFunction['arguments']
            } : {}
        };
        calls.push({
            index: typeof record['index'] === 'number' ? record['index'] : calls.length,
            ...typeof record['id'] === 'string' ? {
                id: record['id']
            } : {},
            ...record['type'] === 'function' ? {
                type: 'function'
            } : {},
            ...Object.keys(fn).length === 0 ? {} : {
                function: fn
            }
        });
    }
    return calls;
}
const HARD_FINISH_REASONS = new Set([
    'length',
    'content_filter',
    'network_error'
]);
function decideFinishReason(upstreamReason, drafts) {
    const reason = upstreamReason ?? '';
    const defect = toolCallsDefect(drafts.values());
    if (HARD_FINISH_REASONS.has(reason)) return {
        reason,
        defect
    };
    if (defect !== undefined) return {
        reason: 'length',
        defect
    };
    if (drafts.size > 0) return {
        reason: 'tool_calls',
        defect
    };
    return {
        reason: reason === '' ? 'stop' : reason,
        defect
    };
}
function describeToolCallDrafts(drafts) {
    return [
        ...drafts.entries()
    ].map(([index, draft])=>({
            index,
            name: draft.name,
            argumentsLength: draft.arguments.length
        }));
}
function reportTruncatedToolCall(decided, upstreamReason, drafts, model, log) {
    if (drafts.size === 0 || decided.reason !== 'length') return;
    const cause = upstreamReason === undefined ? 'the stream ended without a done event' : `the upstream reported finish_reason "${upstreamReason}"`;
    const consequence = decided.defect === undefined ? 'the turn ends on the output limit' : 'the incomplete call is dropped instead of failing the turn';
    log?.(`dsh-connect-trae: ${cause} while a tool call was still open; reporting length so ${consequence}`, {
        model,
        finishReason: decided.reason,
        upstreamFinishReason: upstreamReason ?? null,
        ...decided.defect === undefined ? {} : {
            defect: decided.defect
        },
        calls: describeToolCallDrafts(drafts)
    });
}
export function bridgeTraeSoloStream(response, model) {
    const source = response.body;
    if (source === null) return new Response(null, {
        status: 502
    });
    return bridgeTraeSource(source, model);
}
function bridgeTraeSource(source, model, log) {
    const id = `chatcmpl-${randomUUID().replaceAll('-', '').slice(0, 24)}`;
    const created = Math.floor(Date.now() / 1000);
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const sse = new SseDecoder();
    const toolCallDrafts = new Map();
    let emittedFinishReason = false;
    let upstreamEnded = false;
    let upstreamError;
    let usage;
    const chunk = (delta, finishReason = null)=>encoder.encode(`data: ${JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [
                {
                    index: 0,
                    delta,
                    finish_reason: finishReason
                }
            ],
            ...usage === undefined ? {} : {
                usage
            }
        })}\n\n`);
    const stream = new ReadableStream({
        async start (controller) {
            const reader = source.getReader();
            const consume = (event)=>{
                const decoded = decodeTraeEvent(event);
                if (decoded.type === 'unknown') {
                    const failure = traeFailureOf(decoded);
                    if (failure !== undefined) {
                        const classified = classifyTraeFailure(failure);
                        upstreamError = new TraeStreamFailure(describeTraeFailure(failure), classified.kind, classified.status, failure.code);
                    }
                    return;
                }
                if (decoded.type === 'diagnostic') {
                    if (decoded.promptCachePoolRecord !== undefined || decoded.pipeline !== undefined) {
                        log?.('dsh-connect-trae: upstream request diagnostics', {
                            model,
                            promptCachePoolRecord: decoded.promptCachePoolRecord,
                            pipeline: decoded.pipeline,
                            providerModelName: decoded.providerModelName
                        });
                    }
                    return;
                }
                if (decoded.type === 'delta') {
                    const delta = {};
                    if (decoded.text !== '') delta['content'] = decoded.text;
                    if (decoded.reasoning !== undefined && decoded.reasoning !== '') delta['reasoning_content'] = decoded.reasoning;
                    const toolCalls = normalizeToolCalls(decoded.toolCalls);
                    if (toolCalls.length > 0) {
                        for (const call of toolCalls){
                            const draft = toolCallDrafts.get(call.index) ?? {
                                name: '',
                                arguments: ''
                            };
                            const name = call.function?.name;
                            if (name !== undefined && name !== '') draft.name = name;
                            const args = call.function?.arguments;
                            if (args !== undefined) draft.arguments += args;
                            toolCallDrafts.set(call.index, draft);
                        }
                        delta['tool_calls'] = toolCalls;
                    }
                    if (Object.keys(delta).length > 0) controller.enqueue(chunk(delta));
                } else if (decoded.type === 'usage') {
                    usage = normalizeUsageCache(JSON.parse(event.data));
                } else if (decoded.type === 'done') {
                    upstreamEnded = true;
                    if (!emittedFinishReason) {
                        emittedFinishReason = true;
                        if (upstreamError !== undefined) {
                            controller.error(upstreamError);
                            return;
                        }
                        const decided = decideFinishReason(decoded.finishReason, toolCallDrafts);
                        reportTruncatedToolCall(decided, decoded.finishReason, toolCallDrafts, model, log);
                        controller.enqueue(chunk({}, decided.reason));
                    }
                }
            };
            try {
                while(true){
                    const next = await reader.read();
                    if (next.done) break;
                    for (const event of sse.push(decoder.decode(next.value, {
                        stream: true
                    })))consume(event);
                }
                for (const event of sse.finish())consume(event);
                if (upstreamError !== undefined && !upstreamEnded) {
                    controller.error(upstreamError);
                    return;
                }
                if (!emittedFinishReason) {
                    emittedFinishReason = true;
                    const decided = decideFinishReason(undefined, toolCallDrafts);
                    reportTruncatedToolCall(decided, undefined, toolCallDrafts, model, log);
                    controller.enqueue(chunk({}, decided.reason));
                }
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                controller.close();
            } catch (error) {
                controller.error(error);
            } finally{
                reader.releaseLock();
            }
        },
        cancel (reason) {
            return source.cancel(reason);
        }
    });
    return new Response(stream, {
        status: 200,
        headers: {
            'Content-Type': 'text/event-stream'
        }
    });
}
const PEEK_MAX_CHUNKS = 64;
const PEEK_MAX_BYTES = 262_144;
const PEEK_SETTLE_MS = 2_500;
async function readWithin(reader, waitMs) {
    const pending = reader.read();
    void pending.catch(()=>{});
    if (waitMs === undefined) return {
        kind: 'chunk',
        value: await pending
    };
    let timer;
    const expired = new Promise((resolve)=>{
        timer = setTimeout(()=>resolve({
                kind: 'timeout',
                pending
            }), Math.max(0, waitMs));
    });
    try {
        return await Promise.race([
            pending.then((value)=>({
                    kind: 'chunk',
                    value
                })),
            expired
        ]);
    } finally{
        clearTimeout(timer);
    }
}
function replayTraeSource(buffered, reader, ended, pending) {
    let index = 0;
    let waiting = pending;
    return new ReadableStream({
        async pull (controller) {
            const chunk = buffered[index];
            if (chunk !== undefined) {
                index += 1;
                controller.enqueue(chunk);
                return;
            }
            if (waiting !== undefined) {
                const settled = await waiting;
                waiting = undefined;
                if (settled.done) {
                    controller.close();
                    return;
                }
                controller.enqueue(settled.value);
                return;
            }
            if (ended) {
                controller.close();
                return;
            }
            const next = await reader.read();
            if (next.done) {
                controller.close();
                return;
            }
            controller.enqueue(next.value);
        },
        async cancel (reason) {
            await reader.cancel(reason).catch(()=>{});
        }
    });
}
async function openTraeSource(response) {
    const body = response.body;
    if (body === null) return {
        ok: false,
        status: 502,
        kind: 'server',
        message: 'Trae upstream returned no response body'
    };
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const sse = new SseDecoder();
    const buffered = [];
    let bytes = 0;
    let ended = false;
    let pending;
    let settleDeadline;
    try {
        while(buffered.length < PEEK_MAX_CHUNKS && bytes < PEEK_MAX_BYTES){
            const next = await readWithin(reader, settleDeadline === undefined ? undefined : settleDeadline - Date.now());
            if (next.kind === 'timeout') {
                pending = next.pending;
                break;
            }
            const value = next.value;
            if (value.done) {
                ended = true;
                break;
            }
            buffered.push(value.value);
            bytes += value.value.byteLength;
            let answered = false;
            for (const event of sse.push(decoder.decode(value.value, {
                stream: true
            }))){
                const decoded = decodeTraeEvent(event);
                const failure = traeFailureOf(decoded);
                if (failure !== undefined) {
                    await reader.cancel().catch(()=>{});
                    return {
                        ok: false,
                        ...classifyTraeFailure(failure),
                        message: describeTraeFailure(failure)
                    };
                }
                if (decoded.type === 'delta' || decoded.type === 'usage' || decoded.type === 'done') answered = true;
                else if (decoded.type !== 'unknown' && settleDeadline === undefined) settleDeadline = Date.now() + PEEK_SETTLE_MS;
            }
            if (answered) break;
        }
    } catch (error) {
        reader.releaseLock();
        return {
            ok: false,
            status: 0,
            kind: 'server',
            message: `transport error: ${describeFetchError(error)}`
        };
    }
    return {
        ok: true,
        source: replayTraeSource(buffered, reader, ended, pending)
    };
}
export async function bridgeTraeSoloStreamOrFail(response, model, log) {
    const opened = await openTraeSource(response);
    if (!opened.ok) return opened;
    return {
        ok: true,
        response: bridgeTraeSource(opened.source, model, log)
    };
}
export function wireTargetsOf(models) {
    const byId = new Map();
    const byName = new Map();
    for (const model of models){
        const target = {
            configName: model.wireConfigName ?? model.id,
            ...model.wireFunction === undefined ? {} : {
                function: model.wireFunction
            }
        };
        byId.set(model.id, target);
        const nameKey = model.name.trim().toLowerCase();
        if (!byName.has(nameKey)) byName.set(nameKey, target);
    }
    return {
        byId,
        byName
    };
}
export class TraeSoloBridge {
    upstream;
    catalog;
    wireResolver;
    log;
    constructor(upstream, catalog, wireResolver, log){
        this.upstream = upstream;
        this.catalog = catalog;
        this.wireResolver = wireResolver;
        this.log = log;
    }
    async chatStream(bodyJson, signal) {
        let model = 'glm-5.2';
        let prepared = bodyJson;
        try {
            const input = JSON.parse(bodyJson);
            if (typeof input['model'] === 'string' && input['model'] !== '') model = input['model'];
            const entryKey = model.trim().toLowerCase();
            const entry = this.catalog?.current().find((item)=>item.id === model || item.id.trim().toLowerCase() === entryKey);
            const catalogConfigName = entry?.wireConfigName;
            const fromCatalog = entry === undefined || catalogConfigName === undefined && entry.wireFunction === undefined ? undefined : {
                configName: catalogConfigName ?? entry.id,
                ...entry.wireFunction === undefined ? {} : {
                    function: entry.wireFunction
                }
            };
            const fromResolver = this.wireResolver?.(model) ?? this.wireResolver?.(entry?.name ?? '');
            const sameWireConfig = fromCatalog !== undefined && fromResolver !== undefined && fromCatalog.configName.toLowerCase() === fromResolver.configName.toLowerCase();
            const catalogKnowsConfigName = catalogConfigName !== undefined;
            const target = fromCatalog !== undefined && fromCatalog.function === undefined && sameWireConfig && fromResolver !== undefined ? {
                configName: fromCatalog.configName,
                ...fromResolver.function === undefined ? {} : {
                    function: fromResolver.function
                }
            } : fromCatalog !== undefined && !catalogKnowsConfigName && fromResolver !== undefined ? {
                configName: fromResolver.configName,
                ...fromCatalog.function === undefined ? {} : {
                    function: fromCatalog.function
                }
            } : fromCatalog ?? fromResolver;
            const wireModel = target?.configName ?? entry?.id ?? model;
            const wireFunction = target?.function ?? entry?.wireFunction;
            if (wireModel !== input['model']) {
                input['model'] = wireModel;
            }
            if (wireFunction !== undefined && input['function'] !== wireFunction) {
                input['function'] = wireFunction;
            }
            if (wireModel !== JSON.parse(bodyJson)['model'] || wireFunction !== undefined) {
                prepared = JSON.stringify(input);
            }
            if (typeof input['reasoning_effort'] === 'string') {
                const info = entry;
                const efforts = info?.reasoningEfforts;
                const requested = input['reasoning_effort'];
                const mapped = efforts?.[requested];
                const allowed = efforts === undefined ? [] : Object.values(efforts).filter((value)=>typeof value === 'string');
                if (typeof mapped === 'string') input['reasoning_effort'] = mapped;
                else if (!allowed.includes(requested)) delete input['reasoning_effort'];
                prepared = JSON.stringify(input);
            }
        } catch  {
            return {
                ok: false,
                status: 400,
                kind: 'client',
                message: 'invalid JSON request'
            };
        }
        const result = await this.upstream.chatStream(prepared, signal);
        if (!result.ok) return result;
        return await bridgeTraeSoloStreamOrFail(result.response, model, this.log);
    }
}
