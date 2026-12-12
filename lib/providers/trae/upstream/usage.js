import { TraeHttpError } from './failure.js';
import { assertSupportedRegion, REGION_GATEWAYS, regionOfCredential } from './region.js';
export const TRAE_PAY_BASE = 'https://api.trae.cn';
function asNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function epochToMs(value) {
    if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
    return value > 1e12 ? value : value * 1000;
}
function parseUsageSnapshot(payload) {
    const summaryRaw = payload['usage_summary'];
    const summary = {
        totalAmount: asNumber(summaryRaw?.['total_amount']) ?? 0,
        consumedAmount: asNumber(summaryRaw?.['consumed_amount']) ?? 0,
        consumptionRatio: asNumber(summaryRaw?.['consumption_ratio']) ?? 0
    };
    const trial = payload['trial_status'];
    const packs = [];
    const rawPacks = Array.isArray(payload['user_entitlement_pack_list']) ? payload['user_entitlement_pack_list'] : [];
    for (const raw of rawPacks){
        if (typeof raw !== 'object' || raw === null) continue;
        const pack = raw;
        const base = pack['entitlement_base_info'];
        const quota = base?.['quota'];
        const usage = pack['usage'];
        const productExtra = base?.['product_extra'];
        const packageExtra = productExtra?.['package_extra'];
        const packageQuota = packageExtra?.['quota'];
        const creditsLimit = asNumber(packageQuota?.['credits_limit']) ?? asNumber(quota?.['credits_limit']);
        const consumedCredits = asNumber(usage?.['credits_amount']);
        const availableEndpoint = asNumber(base?.['available_endpoint']);
        packs.push({
            displayDesc: typeof pack['display_desc'] === 'string' ? pack['display_desc'] : '',
            entitlementId: typeof base?.['entitlement_id'] === 'string' ? base['entitlement_id'] : '',
            endTimeMs: epochToMs(asNumber(base?.['end_time'])),
            currency: asNumber(base?.['currency']) ?? 0,
            ...availableEndpoint === undefined ? {} : {
                availableEndpoint
            },
            ...creditsLimit === undefined ? {} : {
                creditsLimit
            },
            ...consumedCredits === undefined ? {} : {
                consumedCredits
            }
        });
    }
    return {
        isCreditsBilling: payload['is_credits_billing'] === true,
        isDollarUsageBilling: payload['is_dollar_usage_billing'] === true,
        isPayFreshman: payload['is_pay_freshman'] === true,
        inTrial: trial?.['is_in_trial'] === true,
        trialEndTimeMs: asNumber(trial?.['trial_end_time']) ?? 0,
        summary,
        packs
    };
}
export class TraeUsageClient {
    options;
    fetchImpl;
    baseUrl;
    timeoutMs;
    constructor(options){
        this.options = options;
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.baseUrl = options.baseUrl;
        this.timeoutMs = options.timeoutMs ?? 30_000;
    }
    async currentRegion() {
        const credential = await this.options.credential();
        return credential === undefined ? 'cn' : assertSupportedRegion(regionOfCredential(credential));
    }
    async payBase() {
        return this.baseUrl ?? REGION_GATEWAYS[await this.currentRegion()].pay;
    }
    async deviceIdHeader() {
        try {
            const deviceId = await this.options.deviceId?.();
            return deviceId === undefined || deviceId === '' ? {} : {
                'x-device-id': deviceId
            };
        } catch  {
            return {};
        }
    }
    async authedHeaders() {
        const credential = await this.options.credential();
        if (credential === undefined || credential.accessToken === '') {
            throw new Error('Trae credential is not available; cannot query usage');
        }
        const origin = await this.currentRegion() === 'ai' ? 'https://www.trae.ai' : 'https://www.trae.cn';
        return {
            'Authorization': `Cloud-IDE-JWT ${credential.accessToken}`,
            'Content-Type': 'application/json',
            'User-Agent': 'Mozilla/5.0',
            'Origin': origin,
            'Referer': `${origin}/`
        };
    }
    async post(path, data, signal, extraHeaders = {}) {
        const headers = {
            ...await this.authedHeaders(),
            ...extraHeaders
        };
        const response = await this.fetchImpl(`${await this.payBase()}${path}`, {
            method: 'POST',
            headers,
            body: JSON.stringify(data),
            signal: signal ?? AbortSignal.timeout(this.timeoutMs)
        });
        if (!response.ok) {
            throw new TraeHttpError(response.status, `Trae usage endpoint ${path} returned HTTP ${response.status}`);
        }
        return await response.json();
    }
    async payStatus(signal) {
        const region = await this.currentRegion();
        if (region !== 'ai') throw new Error('Trae pay status is only available for the international (ai) region');
        const payload = await this.post('/trae/api/v1/pay/ide_user_pay_status', {}, signal);
        const flag = (key)=>payload[key] === true;
        const trial = typeof payload['trial_status'] === 'object' && payload['trial_status'] !== null ? payload['trial_status'] : {};
        const fissionStart = asNumber(payload['solo_fission_start_time']);
        const fissionExpire = asNumber(payload['solo_fission_expire_time']);
        const fissionMax = asNumber(payload['solo_fission_max_usage']);
        const payIdentity = asNumber(payload['user_pay_identity']);
        const payIdentityStr = typeof payload['user_pay_identity_str'] === 'string' && payload['user_pay_identity_str'].trim() !== '' ? payload['user_pay_identity_str'].trim() : undefined;
        return {
            isDollarUsageBilling: flag('is_dollar_usage_billing'),
            hasPackage: flag('has_package'),
            isPayFreshman: flag('is_pay_freshman') || flag('is_pay_freshman_v2'),
            inTrial: trial['is_in_trial'] === true,
            trialEndTimeMs: asNumber(trial['trial_end_time']) ?? 0,
            enableSoloLite: flag('enable_solo_lite'),
            enableSoloBuilder: flag('enable_solo_builder'),
            enableSoloCoder: flag('enable_solo_coder'),
            enableSoloWeb: flag('enable_solo_web'),
            ...payIdentity === undefined ? {} : {
                payIdentity
            },
            ...payIdentityStr === undefined ? {} : {
                payIdentityStr
            },
            ...fissionStart === undefined || fissionExpire === undefined || fissionMax === undefined ? {} : {
                fission: {
                    startTimeMs: fissionStart,
                    expireTimeMs: fissionExpire,
                    maxUsage: fissionMax
                }
            }
        };
    }
    async requireCnRegion(method) {
        if (await this.currentRegion() !== 'cn') {
            throw new Error(`Trae ${method} is only available for the CN region; the international (ai) region uses payStatus`);
        }
    }
    async snapshot(signal) {
        await this.requireCnRegion('usage snapshot');
        const payload = await this.post('/trae/api/v2/pay/web_user_ent_usage', {
            require_usage: true
        }, signal);
        return parseUsageSnapshot(payload);
    }
    async checkinStatus(signal) {
        await this.requireCnRegion('check-in status');
        const headers = await this.deviceIdHeader();
        const payload = await this.post('/trae/api/v2/ug/checkin_credits/status', {}, signal, headers);
        const extraCredits = asNumber(payload['extra_credits']);
        return {
            checkedIn: payload['checked_in'] === true,
            credits: asNumber(payload['credits']) ?? 0,
            enabled: payload['enable'] !== false,
            didCheckedIn: payload['did_checked_in'] === true,
            ...extraCredits === undefined || extraCredits <= 0 ? {} : {
                extraCredits
            }
        };
    }
    async claimCheckin(signal) {
        await this.requireCnRegion('check-in claim');
        const headers = await this.deviceIdHeader();
        const payload = await this.post('/trae/api/v2/ug/checkin_credits/claim', {}, signal, headers);
        const code = asNumber(payload['code']) ?? 0;
        return {
            claimed: code === 0,
            code,
            message: typeof payload['message'] === 'string' ? payload['message'].slice(0, 200) : ''
        };
    }
    async activities(signal) {
        await this.requireCnRegion('activities');
        const payload = await this.post('/trae/api/v2/ug/activity/info', {}, signal);
        const rawActivities = Array.isArray(payload['commercial_activities']) ? payload['commercial_activities'] : [];
        const activities = [];
        for (const raw of rawActivities){
            if (typeof raw !== 'object' || raw === null) continue;
            const rule = raw;
            activities.push({
                activityId: typeof rule['activity_id'] === 'string' ? rule['activity_id'] : '',
                enabled: rule['Enabled'] === true,
                activityType: asNumber(rule['activity_type']) ?? 0,
                startTimeMs: asNumber(rule['start_time_ms']) ?? 0,
                endTimeMs: asNumber(rule['end_time_ms']) ?? 0,
                ...rule['work_extra'] === undefined ? {} : {
                    workExtra: rule['work_extra']
                }
            });
        }
        return activities;
    }
    async view(signal) {
        const [snapshot, checkin, activities] = await Promise.all([
            this.snapshot(signal),
            this.checkinStatus(signal),
            this.activities(signal)
        ]);
        return {
            snapshot,
            checkin,
            activities
        };
    }
}
