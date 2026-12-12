export class TraeFallbackUpstreamClient {
    options;
    constructor(options){
        this.options = options;
    }
    async chatStream(bodyJson, signal) {
        const primary = await this.options.primary.chatStream(bodyJson, signal);
        if (primary.ok) return primary;
        if (!this.canFallback(primary, signal)) return primary;
        this.options.onFallback?.(primary);
        return this.options.fallback.chatStream(bodyJson, signal);
    }
    canFallback(result, signal) {
        if (signal?.aborted === true) return false;
        if (result.kind === 'authentication' || result.kind === 'hard_credit' || result.kind === 'soft_rate') return false;
        return result.status === 400 || result.status === 404 || result.status === 415 || result.kind === 'unconfigured';
    }
}
