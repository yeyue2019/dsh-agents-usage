import { probeTraeRawChatCapability } from './raw-capability.js';
import { TraeRawCapabilityState } from './raw-capability-state.js';
export class TraeRawCapabilityController {
    options;
    state;
    enabled;
    inflight;
    constructor(options){
        this.options = options;
        this.state = options.state ?? new TraeRawCapabilityState();
        this.enabled = options.enabled ?? false;
    }
    current(fingerprint) {
        return this.enabled ? this.state.current(fingerprint) : undefined;
    }
    setEnabled(enabled) {
        if (this.enabled !== enabled) this.state.invalidate();
        this.enabled = enabled;
    }
    inspect() {
        return this.state.inspect();
    }
    isEnabled() {
        return this.enabled;
    }
    invalidate() {
        this.state.invalidate();
    }
    probe(fingerprint, signal) {
        if (!this.enabled) return Promise.resolve({
            available: false,
            reason: 'protocol',
            status: 0
        });
        const cached = this.state.current(fingerprint);
        if (cached !== undefined) return Promise.resolve(cached);
        this.inflight ??= probeTraeRawChatCapability(this.options.client, signal).then((result)=>{
            this.state.record(fingerprint, result);
            return result;
        }).finally(()=>{
            this.inflight = undefined;
        });
        return this.inflight;
    }
}
