import { TraeUnsupportedRegionError, TRAE_UNSUPPORTED_REGION_CODE } from './region.js';
export const TRAE_AUTH_FAILURE_CODE = 'authentication';
export const TRAE_UPSTREAM_FAILURE_CODE = 'upstream';
export class TraeHttpError extends Error {
    status;
    name = 'TraeHttpError';
    constructor(status, message){
        super(message), this.status = status;
    }
}
export function httpFailureOf(error) {
    if (error instanceof TraeUnsupportedRegionError) {
        return {
            status: 501,
            code: TRAE_UNSUPPORTED_REGION_CODE
        };
    }
    if (error instanceof TraeHttpError) {
        const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 502;
        if (status === 401 || status === 403) return {
            status,
            code: TRAE_AUTH_FAILURE_CODE
        };
        return {
            status,
            code: TRAE_UPSTREAM_FAILURE_CODE
        };
    }
    return {
        status: 500
    };
}
