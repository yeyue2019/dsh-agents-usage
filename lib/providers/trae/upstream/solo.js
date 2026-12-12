import { randomUUID } from 'node:crypto';
import { TRAE_CHANNEL_PRIORITY, TRAE_SOLO_FUNCTION } from './model-order.js';
import { buildTraeCnHeaders, traeEndpoint } from './protocol.js';
import { normalizeTraeToolSchema } from './raw-chat.js';
import { parseTraeActivityDiscount } from './promo.js';
import { assertSupportedRegion, REGION_GATEWAYS, TRAE_ENTERPRISE_HOST, regionOfCredential } from './region.js';
import { parseReasoningCapability } from './reasoning.js';
import { describeFetchError } from './fetch-error.js';
export { TRAE_SOLO_FUNCTION };
export const TRAE_DIRECTORY_FUNCTIONS = TRAE_CHANNEL_PRIORITY;
export const TRAE_SOLO_CHAT_PATH = '/api/agent/v3/llm_utils_chat';
export const TRAE_SOLO_MODELS_PATH = '/api/ide/v1/get_detail_param';
function classify(status) {
    if (status === 401 || status === 403) return 'authentication';
    if (status === 402) return 'hard_credit';
    if (status === 429) return 'soft_rate';
    if (status === 404) return 'not_found';
    if (status >= 500) return 'server';
    return 'client';
}
function finitePositive(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}
export function prepareSoloBody(source, defaultModel = 'glm-5.2', functionName) {
    const input = JSON.parse(source);
    const requestedModel = typeof input['model'] === 'string' && input['model'].trim() !== '' ? input['model'].trim() : defaultModel;
    const model = requestedModel;
    const body = {
        ...Array.isArray(input['messages']) ? {
            messages: input['messages']
        } : {},
        model,
        config_name: model,
        function: typeof input['function'] === 'string' && input['function'] !== '' ? input['function'] : functionName ?? TRAE_SOLO_FUNCTION,
        stream: true,
        session_id: typeof input['session_id'] === 'string' && input['session_id'].trim() !== '' ? input['session_id'] : randomUUID(),
        ...Array.isArray(input['tools']) ? {
            tools: input['tools']
        } : {},
        ...typeof input['reasoning_effort'] === 'string' ? {
            reasoning_effort: input['reasoning_effort']
        } : {}
    };
    if (Array.isArray(body['messages'])) {
        for (const raw of body['messages']){
            if (typeof raw !== 'object' || raw === null) continue;
            const message = raw;
            if (message['role'] === 'developer') message['role'] = 'system';
            if (typeof message['content'] === 'string') message['content'] = [
                {
                    type: 'text',
                    text: message['content']
                }
            ];
            if (message['role'] === 'assistant' && Array.isArray(message['tool_calls'])) {
                for (const rawCall of message['tool_calls']){
                    if (typeof rawCall !== 'object' || rawCall === null) continue;
                    const call = rawCall;
                    if (typeof call['function'] === 'object' && call['function'] !== null) {
                        call['function_call'] = call['function'];
                        delete call['function'];
                    }
                }
            }
            if (message['role'] === 'tool') {
                message['role'] = 'tool';
                if (typeof message['tool_call_id'] !== 'string' || message['tool_call_id'] === '') {
                    throw new Error('Trae SOLO tool message requires tool_call_id');
                }
            }
        }
    }
    if (Array.isArray(body['tools'])) {
        for (const raw of body['tools']){
            if (typeof raw !== 'object' || raw === null) continue;
            const fn = raw['function'];
            if (typeof fn !== 'object' || fn === null) continue;
            const record = fn;
            if (typeof record['parameters'] === 'object' && record['parameters'] !== null) {
                record['parameters'] = JSON.stringify(normalizeTraeToolSchema(record['parameters']));
            }
        }
    }
    return JSON.stringify(body);
}
function wireContactConfig(config) {
    const raw = config['display_contact_config'];
    if (typeof raw !== 'string' || raw === '') return undefined;
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch  {
        return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed;
}
function wireActivityDiscount(config) {
    return parseTraeActivityDiscount(wireContactConfig(config)?.['activity_discount']);
}
function wireCreditMultiplier(config) {
    const parsed = wireContactConfig(config);
    if (parsed === undefined) return undefined;
    const consumption = parsed['consumption_rate'];
    if (typeof consumption !== 'object' || consumption === null) return undefined;
    const entry = consumption;
    if (entry['enable'] !== true) return undefined;
    const data = entry['data'];
    if (typeof data !== 'object' || data === null) return undefined;
    return finitePositive(data['rate']);
}
export class TraeEmptySoloDirectory extends Error {
    name = 'TraeEmptySoloDirectory';
    constructor(){
        super('Trae\u2019s server returned NO SOLO function config (an empty directory for every requested function) \u2014 an upstream-side gap that usually clears on its own; retry later instead of re-checking credentials or the plugin');
    }
}
export class TraeSoloUpstreamClient {
    options;
    fetchImpl;
    constructor(options){
        this.options = options;
        this.fetchImpl = options.fetchImpl ?? fetch;
    }
    async fetchModels(signal) {
        const [credential, identity] = await Promise.all([
            this.options.credential(),
            this.options.identity()
        ]);
        const region = assertSupportedRegion(regionOfCredential(credential));
        const base = this.options.baseUrl ?? this.chatBaseOf(credential);
        const headers = {
            ...buildTraeCnHeaders(credential, identity),
            Accept: 'application/json'
        };
        const byId = new Map();
        const failures = [];
        for (const directoryFunction of TRAE_DIRECTORY_FUNCTIONS[region]){
            let list;
            try {
                const response = await this.fetchImpl(traeEndpoint(base, TRAE_SOLO_MODELS_PATH), {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({
                        function: directoryFunction,
                        config_names: null,
                        need_prompt: false,
                        current_config_info: null,
                        poly_prompt: true,
                        mode_type: null,
                        agent_type: null
                    }),
                    signal: signal ?? AbortSignal.timeout(30_000)
                });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const document = await response.json();
                list = Array.isArray(document['config_info_list']) ? document['config_info_list'] : [];
            } catch (error) {
                failures.push(`${directoryFunction}: ${String(error).slice(0, 80)}`);
                continue;
            }
            this.collectModels(list, directoryFunction, byId);
        }
        const models = [
            ...byId.values()
        ];
        if (models.length === 0) {
            if (failures.length === 0) throw new TraeEmptySoloDirectory();
            throw new Error(`Trae SOLO models response contained no models (${failures.join('; ')})`);
        }
        return models;
    }
    collectModels(list, directoryFunction, byId) {
        for (const raw of list){
            if (typeof raw !== 'object' || raw === null) continue;
            const config = raw;
            const id = typeof config['config_name'] === 'string' ? config['config_name'] : '';
            if (id === '') continue;
            const display = typeof config['display_config'] === 'object' && config['display_config'] !== null ? config['display_config'] : {};
            const details = Array.isArray(config['model_detail_list']) ? config['model_detail_list'] : [];
            const detail = typeof details[0] === 'object' && details[0] !== null ? details[0] : {};
            const rawName = typeof display['display_name'] === 'string' ? display['display_name'] : '';
            const contextTokens = typeof config['context_window_tokens'] === 'object' && config['context_window_tokens'] !== null ? config['context_window_tokens'] : {};
            const promptMaxTokens = finitePositive(detail['prompt_max_tokens']);
            const devTokens = finitePositive(contextTokens['dev']);
            const contextWindow = promptMaxTokens ?? devTokens;
            const maxTokens = finitePositive(detail['max_tokens']);
            const reasoning = parseReasoningCapability({
                ...config,
                ...detail
            });
            const creditMultiplier = wireCreditMultiplier(config);
            const activityDiscount = wireActivityDiscount(config);
            const usage = typeof config['usage'] === 'string' && config['usage'] !== '' ? config['usage'] : undefined;
            const configSource = typeof config['config_source'] === 'number' && Number.isFinite(config['config_source']) ? config['config_source'] : undefined;
            const existing = byId.get(id);
            if (existing !== undefined) {
                if (existing.name === id && rawName !== '' && rawName !== '-') {
                    existing.name = rawName;
                }
                continue;
            }
            byId.set(id, {
                id,
                name: rawName !== '' && rawName !== '-' ? rawName : id,
                ...contextWindow === undefined ? {} : {
                    contextWindow
                },
                ...maxTokens === undefined ? {} : {
                    maxTokens
                },
                ...reasoning === undefined ? {} : {
                    reasoning
                },
                ...creditMultiplier === undefined ? {} : {
                    creditMultiplier
                },
                ...activityDiscount === undefined ? {} : {
                    activityDiscount
                },
                ...usage === undefined ? {} : {
                    usage
                },
                ...configSource === undefined ? {} : {
                    configSource
                },
                function: directoryFunction
            });
        }
    }
    async chatStream(bodyJson, signal, functionName) {
        let prepared;
        try {
            prepared = prepareSoloBody(bodyJson, undefined, functionName);
        } catch  {
            return {
                ok: false,
                status: 400,
                kind: 'client',
                message: 'invalid JSON request'
            };
        }
        const [credential, identity] = await Promise.all([
            this.options.credential(),
            this.options.identity()
        ]);
        const headers = buildTraeCnHeaders(credential, identity);
        let base;
        try {
            assertSupportedRegion(regionOfCredential(credential));
            base = this.options.baseUrl ?? this.chatBaseOf(credential);
        } catch (error) {
            return {
                ok: false,
                status: 503,
                kind: 'unconfigured',
                message: error instanceof Error ? error.message : String(error)
            };
        }
        if (this.options.route === 'enterprise') {
            try {
                const parsed = JSON.parse(prepared);
                if (parsed['session_id'] === undefined) parsed['session_id'] = randomUUID();
                prepared = JSON.stringify(parsed);
            } catch  {
                return {
                    ok: false,
                    status: 400,
                    kind: 'client',
                    message: 'invalid JSON request'
                };
            }
        }
        let response;
        try {
            response = await this.fetchImpl(traeEndpoint(base, TRAE_SOLO_CHAT_PATH), {
                method: 'POST',
                headers,
                body: prepared,
                signal: signal ?? AbortSignal.timeout(120_000)
            });
        } catch (error) {
            return {
                ok: false,
                status: 0,
                kind: 'server',
                message: `transport error: ${describeFetchError(error)}`
            };
        }
        if (response.ok) {
            if (this.options.route !== 'enterprise') return {
                ok: true,
                response
            };
            const classified = await classifyEnterpriseResponse(response);
            if ('response' in classified) return {
                ok: true,
                response: classified.response
            };
            this.options.log?.('dsh-connect-trae: enterprise llm_utils_chat refused', {
                status: 200,
                model: JSON.parse(prepared)['model'],
                configName: JSON.parse(prepared)['config_name'],
                body: classified.refusal
            });
            return {
                ok: false,
                status: 200,
                kind: 'client',
                message: classified.refusal
            };
        }
        const text = (await response.text()).slice(0, 1024);
        this.options.log?.('dsh-connect-trae: llm_utils_chat rejected', {
            status: response.status,
            model: JSON.parse(prepared)['model'],
            configName: JSON.parse(prepared)['config_name'],
            reasoningEffort: JSON.parse(prepared)['reasoning_effort'],
            body: text
        });
        return {
            ok: false,
            status: response.status,
            kind: classify(response.status),
            message: text || `Trae SOLO returned HTTP ${response.status}`
        };
    }
    chatBaseOf(credential) {
        if (this.options.route === 'enterprise') return TRAE_ENTERPRISE_HOST;
        return REGION_GATEWAYS[assertSupportedRegion(regionOfCredential(credential))].chat;
    }
}
function concatStream(head, reader) {
    return new ReadableStream({
        start (controller) {
            if (head !== '') controller.enqueue(new TextEncoder().encode(head));
            const drain = ()=>{
                reader.read().then((result)=>{
                    if (result.done) {
                        controller.close();
                        return;
                    }
                    controller.enqueue(result.value);
                    drain();
                }).catch((error)=>controller.error(error));
            };
            drain();
        }
    });
}
async function classifyEnterpriseResponse(response) {
    const body = response.body;
    if (body === null) return {
        response
    };
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let head = '';
    try {
        while(!head.includes('\n\n')){
            const { done, value } = await reader.read();
            if (done) break;
            head += decoder.decode(value, {
                stream: true
            });
            if (head.length > 8192) break;
        }
    } catch  {
        return {
            response
        };
    }
    const frame = head.split('\n\n')[0] ?? '';
    const event = /^event:(\S+)/m.exec(frame)?.[1];
    const data = frame.split('\n').find((line)=>line.startsWith('data:'))?.slice(5).trim() ?? '';
    if (event !== 'error') {
        return {
            response: new Response(concatStream(head, reader), {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers
            })
        };
    }
    try {
        await reader.cancel();
    } catch  {}
    return {
        refusal: data === '' ? 'enterprise gateway refused the request' : data
    };
}
