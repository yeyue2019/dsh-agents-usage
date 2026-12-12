export class TraeStreamFailure extends Error {
    kind;
    status;
    traeCode;
    name = 'TraeStreamFailure';
    constructor(message, kind, status, traeCode){
        super(message), this.kind = kind, this.status = status, this.traeCode = traeCode;
    }
}
export class UnconfiguredTraeUpstreamClient {
    async chatStream(_bodyJson, _signal) {
        return {
            ok: false,
            status: 503,
            kind: 'unconfigured',
            message: 'Trae upstream protocol is not configured; complete offline protocol verification first'
        };
    }
}
