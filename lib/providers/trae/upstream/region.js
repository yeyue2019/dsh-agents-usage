export const TRAE_UNSUPPORTED_REGION_CODE = 'unsupported-region';
export const TRAE_UNSUPPORTED_REGION_MESSAGE = 'This Trae account belongs to the United States region (userRegion "US", host *.traeapi.us), ' + 'which dsh-connect-trae does not support yet. Requests are NOT sent to the Singapore gateway; ' + 'sign in with a CN or Singapore account (or use the CN build of Trae) to use this panel.';
export class TraeUnsupportedRegionError extends Error {
    region;
    name = 'TraeUnsupportedRegionError';
    code = TRAE_UNSUPPORTED_REGION_CODE;
    constructor(region){
        super(TRAE_UNSUPPORTED_REGION_MESSAGE), this.region = region;
    }
}
export const TRAE_PANELS = [
    'cn',
    'enterprise',
    'ai'
];
export function regionOfPanel(panel) {
    return panel === 'ai' ? 'ai' : 'cn';
}
export function providerOfPanel(panel) {
    if (panel === 'enterprise') return 'trae-enterprise';
    return panel === 'ai' ? 'trae-global' : 'trae';
}
export function panelOfProvider(provider) {
    return TRAE_PANELS.find((panel)=>providerOfPanel(panel) === provider);
}
export function panelOfKey(value) {
    return TRAE_PANELS.includes(value) ? value : undefined;
}
export const REGION_GATEWAYS = {
    cn: {
        chat: 'https://trae-api-cn.mchost.guru',
        remote: 'https://solo.trae.cn/api/remote/v1',
        pay: 'https://api.trae.cn'
    },
    ai: {
        chat: 'https://coresg-normal.trae.ai',
        remote: 'https://coresg-normal.trae.ai/api/remote/v1',
        pay: 'https://growsg-normal.trae.ai'
    }
};
export const TRAE_ENTERPRISE_HOST = 'https://console.enterprise.trae.cn';
export function regionOfEdition(edition) {
    return edition === 'sg' || edition === 'solo-sg' ? 'ai' : 'cn';
}
export function regionOfUserRegion(value) {
    const raw = typeof value === 'object' && value !== null && !Array.isArray(value) ? value['region'] : value;
    if (typeof raw !== 'string') return undefined;
    const lowered = raw.trim().toLowerCase();
    if (lowered === 'cn') return 'cn';
    if (lowered === 'sg' || lowered === 'ai') return 'ai';
    if (lowered === 'us') return 'us';
    return undefined;
}
export function regionOfHost(host) {
    if (host === undefined) return undefined;
    const trimmed = host.trim();
    if (trimmed === '') return undefined;
    let hostname;
    try {
        hostname = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`).hostname;
    } catch  {
        return undefined;
    }
    if (hostname === 'traeapi.us' || hostname.endsWith('.traeapi.us')) return 'us';
    if (hostname === 'trae.ai' || hostname.endsWith('.trae.ai')) return 'ai';
    if (hostname === 'trae.cn' || hostname.endsWith('.trae.cn') || hostname.endsWith('.trae.com.cn')) return 'cn';
    return undefined;
}
export function regionOfCredential(credential) {
    return regionOfUserRegion(credential.userRegion) ?? regionOfHost(credential.host) ?? regionOfEdition(credential.edition);
}
export function isSupportedRegion(region) {
    return region !== 'us';
}
export function assertSupportedRegion(region) {
    if (!isSupportedRegion(region)) throw new TraeUnsupportedRegionError(region);
    return region;
}
