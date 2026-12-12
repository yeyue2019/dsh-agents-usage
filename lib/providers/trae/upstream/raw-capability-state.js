export class TraeRawCapabilityState {
    ttlMs;
    snapshot = {};
    constructor(ttlMs = 30 * 60_000){
        this.ttlMs = ttlMs;
    }
    current(fingerprint, now = Date.now()) {
        const value = this.snapshot;
        if (value.capability === undefined || value.checkedAtMs === undefined || value.fingerprint !== fingerprint) return undefined;
        return now - value.checkedAtMs <= this.ttlMs ? value.capability : undefined;
    }
    record(fingerprint, capability, now = Date.now()) {
        this.snapshot = {
            fingerprint,
            capability,
            checkedAtMs: now
        };
    }
    inspect() {
        return {
            ...this.snapshot
        };
    }
    invalidate() {
        this.snapshot = {};
    }
}
