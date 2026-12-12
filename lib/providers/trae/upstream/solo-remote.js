import { isEnterpriseAccount } from './auth.js';
import { parseTraeRemoteModel } from './model-metadata.js';
import { TraeHttpError } from './failure.js';
import { assertSupportedRegion, REGION_GATEWAYS, regionOfCredential } from './region.js';
import { TRAE_DIRECTORY_FUNCTIONS } from './solo.js';
export const TRAE_SOLO_REMOTE_BASE = 'https://solo.trae.cn/api/remote/v1';
export const TRAE_REMOTE_DIRECTORY_FUNCTIONS = {
    cn: [
        'solo_agent',
        'solo_agent_remote',
        'solo_work_remote',
        'solo_work_lite',
        'chat_v3',
        'solo_coder',
        'builder_v3',
        'chat',
        'inline_chat',
        'solo_agent_lite',
        'solo_design_lite',
        'solo_design_remote'
    ],
    ai: [
        'solo_agent',
        'solo_agent_remote',
        'solo_work_remote',
        'solo_work_lite',
        'chat_v3',
        'solo_coder',
        'builder_v3',
        'chat',
        'inline_chat',
        'solo_agent_lite',
        'solo_design_lite',
        'solo_design_remote'
    ]
};
export function traeSoloRemoteFallbackBases(region, officialBase) {
    const backupBase = `${REGION_GATEWAYS[region].chat}/api/remote/v1`;
    return backupBase === officialBase ? [] : [
        backupBase
    ];
}
function directoryKey(id) {
    return id.trim().toLowerCase();
}
export function preferStrongerRow(candidate, incumbent) {
    if (incumbent === undefined) return candidate;
    const winner = strongerCapacityRow(candidate, incumbent);
    const rule = richerRule(candidate.activityDiscount, incumbent.activityDiscount);
    if (rule === undefined || rule === winner.activityDiscount) return winner;
    return {
        ...winner,
        activityDiscount: rule
    };
}
function richerRule(candidate, incumbent) {
    if (candidate === undefined) return incumbent;
    if (incumbent === undefined) return candidate;
    const score = (rule)=>{
        const live = rule.current !== undefined && (rule.current.discountType ?? 'none') !== 'none' ? 1 : 0;
        return live * 1000 + (rule.offPeak?.windows.length ?? 0);
    };
    const candidateScore = score(candidate);
    const incumbentScore = score(incumbent);
    if (candidateScore !== incumbentScore) return candidateScore > incumbentScore ? candidate : incumbent;
    return canonicalRule(candidate) < canonicalRule(incumbent) ? candidate : incumbent;
}
function canonicalRule(rule) {
    const canonical = (value)=>{
        if (Array.isArray(value)) return value.map((item)=>canonical(item));
        if (typeof value !== 'object' || value === null) return value;
        return Object.fromEntries(Object.entries(value).sort(([left], [right])=>left < right ? -1 : left > right ? 1 : 0).map(([key, item])=>[
                key,
                canonical(item)
            ]));
    };
    return JSON.stringify(canonical(rule));
}
function strongerCapacityRow(candidate, incumbent) {
    const candidateMax = candidate.maxContextWindow;
    const incumbentMax = incumbent.maxContextWindow;
    if (candidateMax !== undefined && incumbentMax === undefined) return candidate;
    if (candidateMax === undefined && incumbentMax !== undefined) return incumbent;
    if (candidateMax !== undefined && incumbentMax !== undefined && candidateMax !== incumbentMax) {
        return candidateMax > incumbentMax ? candidate : incumbent;
    }
    return (candidate.contextWindow ?? 0) > (incumbent.contextWindow ?? 0) ? candidate : incumbent;
}
function remoteDressing(region) {
    return region === 'ai' ? {
        referer: 'https://coresg-normal.trae.ai/',
        timezone: 'Asia/Singapore',
        language: 'en'
    } : {
        referer: 'https://solo.trae.cn/',
        timezone: 'Asia/Shanghai',
        language: 'zh-cn'
    };
}
export class TraeSoloRemoteCatalogClient {
    options;
    fetchImpl;
    baseUrl;
    lastSuccessfulBase;
    officialRetryAtMs = 0;
    static OFFICIAL_RETRY_MS = 5 * 60_000;
    extraRetryAtMs = new Map();
    unionBaseUrls;
    unionRegion;
    constructor(options){
        this.options = options;
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.baseUrl = options.baseUrl;
        this.unionBaseUrls = options.unionBaseUrls ?? [];
        this.unionRegion = options.unionRegion;
    }
    async headers(region) {
        const credential = await this.options.credential();
        const dressing = remoteDressing(region);
        return {
            'Authorization': `Cloud-IDE-JWT ${credential.accessToken}`,
            'Content-Type': 'application/json',
            'x-trae-client-type': 'web',
            'x-trae-user-timezone': dressing.timezone,
            'x-preferenced-language': dressing.language,
            'Referer': dressing.referer,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        };
    }
    async fetchModels(signal) {
        const credential = await this.options.credential();
        const region = assertSupportedRegion(regionOfCredential(credential));
        const officialBase = this.baseUrl ?? REGION_GATEWAYS[region].remote;
        const headers = await this.headers(region);
        const functions = TRAE_REMOTE_DIRECTORY_FUNCTIONS[region].join(',');
        let lastError;
        let emptyError;
        for (const base of this.candidateBases(region, officialBase)){
            let response;
            try {
                response = await this.fetchImpl(`${base}/models?functions=${functions}`, {
                    headers,
                    signal: signal ?? AbortSignal.timeout(30_000)
                });
            } catch (error) {
                if (signal?.aborted) throw error;
                if (base === officialBase) this.officialRetryAtMs = Date.now() + TraeSoloRemoteCatalogClient.OFFICIAL_RETRY_MS;
                lastError = error;
                continue;
            }
            if (!response.ok) {
                if (response.status < 500) throw new TraeHttpError(response.status, `SOLO remote models returned HTTP ${response.status}`);
                if (base === officialBase) this.officialRetryAtMs = Date.now() + TraeSoloRemoteCatalogClient.OFFICIAL_RETRY_MS;
                lastError = new Error(`SOLO remote models returned HTTP ${response.status}`);
                continue;
            }
            const json = await response.json();
            const models = this.collectModels(region, json.data?.list ?? []);
            if (models.length === 0) {
                emptyError = new Error('SOLO remote models response contained no models');
                lastError = emptyError;
                continue;
            }
            if (base !== officialBase) {
                this.options.log?.(this.lastSuccessfulBase === base ? `model directory served by the remembered fallback host ${base}; the official host (${officialBase}) is re-probed every ${TraeSoloRemoteCatalogClient.OFFICIAL_RETRY_MS / 60_000} minutes` : `model directory served by fallback host ${base}; the official host (${officialBase}) failed this refresh`, {
                    officialBase
                });
            } else {
                this.officialRetryAtMs = 0;
            }
            this.lastSuccessfulBase = base;
            return await this.unionWithExtraHosts(region, credential, headers, models, signal);
        }
        if (emptyError !== undefined) throw emptyError;
        throw lastError instanceof Error ? lastError : new Error(String(lastError));
    }
    async unionWithExtraHosts(region, credential, headers, primary, signal) {
        if (this.unionBaseUrls.length === 0) return primary;
        if (this.unionRegion !== undefined && this.unionRegion !== region) return primary;
        if (!isEnterpriseAccount(credential)) return primary;
        const functions = TRAE_REMOTE_DIRECTORY_FUNCTIONS[region].join(',');
        const byKey = new Map();
        for (const model of primary)byKey.set(directoryKey(model.id), model);
        for (const base of this.unionBaseUrls){
            if (base === this.lastSuccessfulBase) continue;
            if ((this.extraRetryAtMs.get(base) ?? 0) > Date.now()) continue;
            let response;
            try {
                response = await this.fetchImpl(`${base}/models?functions=${functions}`, {
                    headers,
                    signal: signal ?? AbortSignal.timeout(30_000)
                });
            } catch (error) {
                if (signal?.aborted) throw error;
                this.extraRetryAtMs.set(base, Date.now() + TraeSoloRemoteCatalogClient.OFFICIAL_RETRY_MS);
                this.options.log?.(`model directory union host ${base} was unreachable; its models are missing from this refresh`, {
                    base,
                    error: String(error)
                });
                continue;
            }
            if (!response.ok) {
                this.extraRetryAtMs.set(base, Date.now() + TraeSoloRemoteCatalogClient.OFFICIAL_RETRY_MS);
                this.options.log?.(`model directory union host ${base} answered HTTP ${response.status}; its models are missing from this refresh`, {
                    base
                });
                continue;
            }
            let extra;
            try {
                const json = await response.json();
                extra = this.collectModels(region, json.data?.list ?? []);
            } catch (error) {
                this.extraRetryAtMs.set(base, Date.now() + TraeSoloRemoteCatalogClient.OFFICIAL_RETRY_MS);
                this.options.log?.(`model directory union host ${base} answered a body that could not be read; its models are missing from this refresh`, {
                    base,
                    error: String(error)
                });
                continue;
            }
            this.extraRetryAtMs.delete(base);
            let added = 0;
            for (const model of extra){
                const key = directoryKey(model.id);
                if (byKey.has(key)) continue;
                byKey.set(key, model);
                added += 1;
            }
            const collided = extra.length - added;
            this.options.log?.(`model directory union host ${base} contributed ${added} model(s) the primary directory did not list${collided > 0 ? ` (${collided} collided and kept the primary spelling)` : ''}`, {
                base,
                served: extra.length,
                added
            });
        }
        return [
            ...byKey.values()
        ];
    }
    candidateBases(region, officialBase) {
        if (this.baseUrl !== undefined) return [
            officialBase
        ];
        const fallbacks = traeSoloRemoteFallbackBases(region, officialBase);
        if (this.officialRetryAtMs <= Date.now()) return [
            officialBase,
            ...fallbacks
        ];
        const remembered = this.lastSuccessfulBase;
        return [
            ...remembered === undefined ? [] : [
                remembered
            ],
            ...fallbacks.filter((base)=>base !== remembered),
            officialBase
        ];
    }
    collectModels(region, groups) {
        const byId = new Map();
        const attributedFunction = new Map();
        const chatFunctions = new Set(TRAE_DIRECTORY_FUNCTIONS[region]);
        const attribution = (groupFunction)=>groupFunction !== undefined && chatFunctions.has(groupFunction) ? groupFunction : undefined;
        const addGroup = (groupFunction, raws)=>{
            const fn = attribution(groupFunction);
            for (const raw of raws){
                const model = parseTraeRemoteModel(raw, fn);
                if (model === undefined) continue;
                if (fn !== undefined && !attributedFunction.has(model.id)) attributedFunction.set(model.id, fn);
                byId.set(model.id, preferStrongerRow(model, byId.get(model.id)));
            }
        };
        const byFunction = new Map();
        for (const group of groups){
            const key = group.function ?? '';
            const bucket = byFunction.get(key);
            if (bucket === undefined) byFunction.set(key, [
                group
            ]);
            else bucket.push(group);
        }
        for (const name of TRAE_DIRECTORY_FUNCTIONS[region]){
            for (const group of byFunction.get(name) ?? [])addGroup(name, group.models ?? []);
        }
        for (const [name, bucket] of byFunction){
            if (chatFunctions.has(name)) continue;
            for (const group of bucket)addGroup(name, group.models ?? []);
        }
        return [
            ...byId.values()
        ].map((model)=>{
            const fn = attributedFunction.get(model.id);
            return fn === undefined || fn === model.function ? model : {
                ...model,
                function: fn
            };
        });
    }
}
