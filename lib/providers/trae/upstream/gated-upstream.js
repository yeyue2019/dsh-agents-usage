import { TraeFallbackUpstreamClient } from './fallback-upstream.js';
export class TraeGatedUpstreamClient {
    options;
    constructor(options){
        this.options = options;
    }
    chatStream(bodyJson, signal) {
        if (this.options.capability()?.available !== true) return this.options.solo.chatStream(bodyJson, signal);
        return new TraeFallbackUpstreamClient({
            primary: this.options.raw,
            fallback: this.options.solo,
            ...this.options.onFallback === undefined ? {} : {
                onFallback: this.options.onFallback
            }
        }).chatStream(bodyJson, signal);
    }
}
