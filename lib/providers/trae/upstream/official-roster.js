import { TRAE_MODEL_DETAIL_FUNCTIONS, TRAE_MODEL_DETAIL_PATH, buildTraeModelDetailRequest } from './model-detail.js';
import { buildTraeCnHeaders, traeEndpoint } from './protocol.js';
import { assertSupportedRegion, REGION_GATEWAYS, TRAE_ENTERPRISE_HOST, regionOfCredential } from './region.js';
const CHAT_USAGE = 'chat_completion';
export function parseTraeOfficialRoster(payload) {
    const channels = new Map();
    const seen = new Set();
    let pairs = 0;
    const document = typeof payload === 'object' && payload !== null ? payload : {};
    const groups = Array.isArray(document['function_configs']) ? document['function_configs'] : [];
    for (const group of groups){
        if (typeof group !== 'object' || group === null) continue;
        const record = group;
        const functionName = typeof record['function'] === 'string' ? record['function'] : '';
        if (functionName === '') continue;
        const list = Array.isArray(record['config_info_list']) ? record['config_info_list'] : [];
        for (const item of list){
            if (typeof item !== 'object' || item === null) continue;
            const config = item;
            const configName = typeof config['config_name'] === 'string' ? config['config_name'].trim() : '';
            if (configName === '') continue;
            const key = `${functionName}\u0000${configName.toLowerCase()}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const channel = {
                function: functionName,
                usage: typeof config['usage'] === 'string' ? config['usage'] : '',
                enabled: config['config_switch'] !== false,
                invisible: config['is_invisible_to_user'] === true
            };
            pairs += 1;
            const bucket = channels.get(configName.toLowerCase());
            if (bucket === undefined) channels.set(configName.toLowerCase(), [
                channel
            ]);
            else bucket.push(channel);
        }
    }
    return {
        channels,
        size: {
            configs: channels.size,
            pairs
        }
    };
}
function officialKeyOf(model) {
    return (model.wireConfigName ?? model.id).trim().toLowerCase();
}
export function officialVerdictOf(model, roster, chatFunctions) {
    const entries = roster.channels.get(officialKeyOf(model));
    if (entries === undefined || entries.length === 0) return {
        kind: 'keep'
    };
    const listed = entries.filter((entry)=>entry.usage === '' || entry.usage === CHAT_USAGE);
    const callable = listed.filter((entry)=>chatFunctions.includes(entry.function));
    if (callable.length === 0) return {
        kind: 'keep'
    };
    const listedBy = callable.map((entry)=>entry.function);
    const shown = callable.filter((entry)=>!entry.invisible);
    if (shown.length === 0) return {
        kind: 'hide',
        function: model.wireFunction,
        listedBy
    };
    const own = model.wireFunction === undefined ? undefined : callable.find((entry)=>entry.function === model.wireFunction);
    if (own !== undefined && !own.invisible) return {
        kind: 'keep'
    };
    const to = chatFunctions.find((fn)=>shown.some((entry)=>entry.function === fn));
    if (to === undefined) return {
        kind: 'keep'
    };
    return {
        kind: 'repin',
        from: model.wireFunction,
        to,
        listedBy
    };
}
export function applyOfficialRoster(rows, roster, chatFunctions) {
    if (roster === undefined) return {
        rows: [
            ...rows
        ],
        hidden: [],
        repinned: []
    };
    const kept = [];
    const hidden = [];
    const repinned = [];
    for (const row of rows){
        const verdict = officialVerdictOf(row, roster, chatFunctions);
        if (verdict.kind === 'hide') {
            hidden.push({
                id: row.id,
                function: verdict.function
            });
            continue;
        }
        if (verdict.kind === 'repin') {
            repinned.push({
                id: row.id,
                from: verdict.from,
                to: verdict.to
            });
            kept.push({
                ...row,
                wireFunction: verdict.to
            });
            continue;
        }
        kept.push(row);
    }
    return {
        rows: kept,
        hidden,
        repinned
    };
}
const ROSTER_CACHE_MS = 10 * 60_000;
const ROSTER_TIMEOUT_MS = 20_000;
export class TraeOfficialRosterClient {
    options;
    fetchImpl;
    now;
    cached;
    failedAt;
    constructor(options){
        this.options = options;
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.now = options.now ?? Date.now;
    }
    cachedRoster() {
        return this.cached === undefined ? undefined : this.cached.roster;
    }
    async fetch(signal) {
        const now = this.now();
        if (this.cached !== undefined && now - this.cached.at < ROSTER_CACHE_MS) return this.cached.roster;
        if (this.failedAt !== undefined && now - this.failedAt < ROSTER_CACHE_MS) return undefined;
        try {
            const [credential, identity] = await Promise.all([
                this.options.credential(),
                this.options.identity()
            ]);
            const region = assertSupportedRegion(regionOfCredential(credential));
            const base = this.options.baseUrl ?? (this.options.route === 'enterprise' ? TRAE_ENTERPRISE_HOST : REGION_GATEWAYS[region].chat);
            const response = await this.fetchImpl(traeEndpoint(base, TRAE_MODEL_DETAIL_PATH), {
                method: 'POST',
                headers: buildTraeCnHeaders(credential, identity, {
                    profile: 'model-detail'
                }),
                body: JSON.stringify({
                    ...buildTraeModelDetailRequest(''),
                    show_custom_model: true
                }),
                signal: signal ?? AbortSignal.timeout(ROSTER_TIMEOUT_MS)
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const roster = parseTraeOfficialRoster(await response.json());
            if (roster.size.configs === 0) throw new Error('roster document carried no config_name');
            this.cached = {
                at: now,
                roster
            };
            this.failedAt = undefined;
            return roster;
        } catch (error) {
            this.failedAt = now;
            this.options.log?.('dsh-connect-trae: IDE model roster unavailable, keeping every discovered row', {
                reason: error instanceof Error ? error.message : String(error)
            });
            return undefined;
        }
    }
}
export const TRAE_OFFICIAL_ROSTER_PATH = TRAE_MODEL_DETAIL_PATH;
export const TRAE_OFFICIAL_ROSTER_FUNCTIONS = TRAE_MODEL_DETAIL_FUNCTIONS;
