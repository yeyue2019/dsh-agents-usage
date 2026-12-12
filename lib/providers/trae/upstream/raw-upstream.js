import { buildTraeCnHeaders, traeEndpoint } from './protocol.js';
import { assertSupportedRegion, REGION_GATEWAYS, regionOfCredential } from './region.js';
import { buildTraeRawChatDraft, TRAE_RAW_CHAT_V2_PATH } from './raw-chat.js';
import { traeRawChatExtraInfo } from './raw-runtime-config.js';
import { describeFetchError } from './fetch-error.js';
export function classifyTraeRawChatFailure(message) {
    const text = message.trim();
    if (text === '') return 'empty';
    if (text.startsWith('{') || text.startsWith('[')) return 'json';
    if (/permission|forbidden|unauthorized|auth/i.test(text)) return 'permission';
    if (/model|config_name|config name/i.test(text)) return 'model';
    if (/schema|field|parameter|invalid|missing|required|parse/i.test(text)) return 'schema';
    if (/^Trae Raw Chat returned HTTP \d{3}$/i.test(text)) return 'generic-http';
    return 'other';
}
function errorKind(status) {
    if (status === 401 || status === 403) return 'authentication';
    if (status === 402) return 'hard_credit';
    if (status === 429) return 'soft_rate';
    if (status === 404) return 'not_found';
    if (status >= 500) return 'server';
    return 'client';
}
export class TraeRawChatUpstreamClient {
    options;
    fetchImpl;
    constructor(options){
        this.options = options;
        this.fetchImpl = options.fetchImpl ?? fetch;
        if (options.config.configName.trim() === '') throw new Error('Trae Raw Chat configName must be evidence-backed and non-empty');
    }
    async chatStream(bodyJson, signal) {
        let input;
        try {
            input = JSON.parse(bodyJson);
        } catch  {
            return {
                ok: false,
                status: 400,
                kind: 'client',
                message: 'invalid JSON request'
            };
        }
        if (!Array.isArray(input.messages) || input.messages.length === 0) return {
            ok: false,
            status: 400,
            kind: 'client',
            message: 'messages are required'
        };
        const [credential, identity] = await Promise.all([
            this.options.credential(),
            this.options.identity()
        ]);
        const requestId = crypto.randomUUID();
        const headers = buildTraeCnHeaders(credential, identity, {
            requestId,
            profile: 'raw-chat'
        });
        const runtime = this.options.config.runtime;
        const runtimeExtra = runtime === undefined ? {} : traeRawChatExtraInfo(runtime);
        const core = buildTraeRawChatDraft({
            model: this.options.config.model,
            messages: input.messages,
            ...input.tools === undefined ? {} : {
                tools: input.tools
            },
            ...input.max_tokens === undefined ? {} : {
                maxTokens: input.max_tokens
            },
            ...input.temperature === undefined ? {} : {
                temperature: input.temperature
            },
            ...input.reasoning_effort === undefined ? {} : {
                reasoningEffort: input.reasoning_effort
            },
            ...Object.keys(runtimeExtra).length === 0 && this.options.config.extraInfo === undefined ? {} : {
                extraInfo: {
                    ...runtimeExtra,
                    ...this.options.config.extraInfo
                }
            }
        });
        const body = {
            ...core,
            config_name: this.options.config.configName,
            ...this.options.config.promptSet === undefined ? {} : {
                prompt_set: this.options.config.promptSet
            },
            ...this.options.config.abVersion === undefined ? {} : {
                ab_version: this.options.config.abVersion
            },
            pass_back_reasoning: runtime?.passBackReasoning ?? this.options.config.passBackReasoning
        };
        let base;
        try {
            base = this.options.baseUrl ?? REGION_GATEWAYS[assertSupportedRegion(regionOfCredential(credential))].chat;
        } catch (error) {
            return {
                ok: false,
                status: 503,
                kind: 'unconfigured',
                message: error instanceof Error ? error.message : String(error)
            };
        }
        let response;
        try {
            response = await this.fetchImpl(traeEndpoint(base, TRAE_RAW_CHAT_V2_PATH), {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                signal: signal ?? AbortSignal.timeout(30_000)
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
        const text = (await response.text()).slice(0, 1024);
        return {
            ok: false,
            status: response.status,
            kind: errorKind(response.status),
            message: text || `Trae Raw Chat returned HTTP ${response.status}`
        };
    }
}
