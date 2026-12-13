import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { findBrowser, terminateBrowser } from './doubao-auth-browser.js';
export const CHECKIN_ORIGIN = 'https://www.doubao.com';
export const CHECKIN_PAGE_URL = `${CHECKIN_ORIGIN}/pc/agent-explore?enter_method=fixed_entry`;
export const CHECKIN_DETAIL_PATH = '/alice/ug/campaign/v3/detail/';
export const CHECKIN_CLAIM_PATH = '/alice/ug/campaign/landing/checkin';
export const CHECKIN_CAMPAIGN_GROUP = 'pc_incentive_task_mvp_v3';
const ACCOUNT_URL = `${CHECKIN_ORIGIN}/passport/account/info/v2/?aid=497858&device_platform=web`;
const COMPATIBILITY_MARKER = 'SamanthaDoubao/2.38.18';
const DEFAULT_TIMEOUT_MS = 90_000;
export class CheckinBrowserError extends Error {
    code;
    status;
    constructor(message, code, status = 502){
        super(message), this.code = code, this.status = status;
        this.name = 'CheckinBrowserError';
    }
}
function fail(code, message, status = 502) {
    return new CheckinBrowserError(message, code, status);
}
function unconfirmed() {
    return fail('CHECKIN_UNCONFIRMED', '尚未确认签到及奖励结果。请在豆包官方页面检查，勿重复提交。');
}
function pageChanged() {
    return fail('CHECKIN_PAGE_CHANGED', '豆包活动页重新打开后仍发生跳转，已停止签到。请在豆包官方页面核对今日状态后再试。', 409);
}
function record(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}
function stringOf(value) {
    return typeof value === 'string' && value !== '' ? value : undefined;
}
function numberOf(value) {
    if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : undefined;
    if (typeof value === 'string' && /^\d[\d,]*$/.test(value)) {
        const parsed = Number(value.replaceAll(',', ''));
        return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
}
function parseUserId(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
    if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value)) return value;
    return undefined;
}
function parseCookieHeader(raw) {
    const source = raw.trim().replace(/^cookie\s*:\s*/i, '');
    if (source === '' || source.length > 32_768 || /[\r\n\u0000-\u001f]/.test(source)) {
        throw fail('INVALID_COOKIE', '保存的登录态格式无效，请重新扫码登录。', 400);
    }
    const pairs = [];
    for (const part of source.split(';')){
        if (part.trim() === '') continue;
        const at = part.indexOf('=');
        const name = at < 0 ? '' : part.slice(0, at).trim();
        const value = at < 0 ? '' : part.slice(at + 1).trim();
        if (name === '' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) continue;
        pairs.push({
            name,
            value
        });
    }
    if (pairs.length === 0) throw fail('INVALID_COOKIE', '保存的登录态里没有可用的 Cookie，请重新扫码登录。', 400);
    return pairs;
}
function assertBusiness(payload, httpStatus, phase) {
    const code = numberOf(payload.code ?? payload.error_code);
    if (httpStatus === 401 || httpStatus === 403 || code === 710012001) {
        throw fail('SESSION_EXPIRED', '豆包未接受当前登录会话，请重新登录。', 401);
    }
    if (code === 710022004) {
        throw fail('RISK_CONTROL', '豆包要求人机验证，请在官方页面完成验证后再试。', 429);
    }
    if (httpStatus === 429) throw fail('RATE_LIMITED', '豆包暂时限制了请求，请稍后再试。', 429);
    if (httpStatus !== 200 || ![
        0,
        200
    ].includes(code ?? -1)) {
        const labels = {
            identity: '核验签到账号',
            activity: '读取签到活动',
            claim: '提交签到',
            verification: '确认签到结果'
        };
        const details = [];
        if (Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) details.push(`HTTP ${String(httpStatus)}`);
        if (code !== undefined && Number.isSafeInteger(code)) details.push(`上游错误码 ${String(code)}`);
        if (code === undefined) details.push('缺少有效业务状态码');
        const advice = phase === 'claim' || phase === 'verification' ? '请先在豆包官方页面核对签到和奖励结果，再决定是否重试。' : '尚未提交领取请求，请在豆包官方页面检查登录和活动状态。';
        throw fail('CHECKIN_UPSTREAM_ERROR', `${labels[phase]}失败${details.length > 0 ? `（${details.join('，')}）` : ''}。${advice}`);
    }
}
function parseCampaign(payload) {
    const data = record(record(payload)?.data);
    if (!data || !Array.isArray(data.tasks) || data.tasks.some((task)=>record(task) === undefined)) {
        throw fail('CHECKIN_UPSTREAM_ERROR', '豆包签到活动响应缺少有效任务列表，请在官方页面确认状态。');
    }
    const group = stringOf(data.campaign_group_code) ?? stringOf(data.campaign_code);
    if (group !== undefined && group !== CHECKIN_CAMPAIGN_GROUP) {
        throw fail('CHECKIN_UPSTREAM_ERROR', '豆包签到活动响应未确认当前活动，请在官方页面确认状态。');
    }
    const task = data.tasks.map(record).find((row)=>row?.task_kind === 'daily_signin' || row?.task_kind === 'daily_checkin' || row?.campaign_code === 'daily_signin');
    if (task === undefined) return undefined;
    const daily = record(task.daily_checkin) ?? record(task.daily_signin);
    if (daily === undefined || typeof daily.checked_in_today !== 'boolean') {
        throw fail('CHECKIN_UPSTREAM_ERROR', '豆包签到任务状态尚未确认，请在官方页面确认状态。');
    }
    const reward = numberOf(record(daily.reward)?.reward_amount);
    return {
        checkedInToday: daily.checked_in_today,
        ...reward !== undefined ? {
            reward
        } : {},
        rewardFailed: numberOf(daily.reward_status) === 4
    };
}
function parseClaim(payload) {
    const data = record(record(payload)?.data);
    if (!data || data.checked_in !== true) throw unconfirmed();
    if (numberOf(data.reward_status) === 4) {
        throw fail('CHECKIN_REWARD_FAILED', '豆包已记录签到，但签到奖励发放失败，请在官方页面查看。');
    }
    if (typeof data.idempotent !== 'boolean') throw unconfirmed();
    const reward = numberOf(data.reward_amount);
    return {
        status: data.idempotent === true ? 'already' : 'claimed',
        ...reward !== undefined ? {
            reward
        } : {}
    };
}
class CdpConnection {
    socket;
    onEvent;
    nextId = 0;
    pending = new Map();
    constructor(socket){
        this.socket = socket;
        socket.addEventListener('message', (event)=>{
            const data = typeof event.data === 'string' ? event.data : '';
            if (data === '') return;
            let frame;
            try {
                frame = JSON.parse(data);
            } catch  {
                return;
            }
            if (frame.id !== undefined) {
                const request = this.pending.get(frame.id);
                if (request === undefined) return;
                this.pending.delete(frame.id);
                clearTimeout(request.timer);
                if (frame.error !== undefined) {
                    request.reject(fail('BROWSER_PROTOCOL', '无法读取独立签到浏览器的状态。'));
                    return;
                }
                request.resolve(frame.result ?? {});
                return;
            }
            try {
                this.onEvent?.(frame);
            } catch  {}
        });
        socket.addEventListener('close', ()=>{
            for (const request of this.pending.values()){
                clearTimeout(request.timer);
                request.reject(fail('BROWSER_CLOSED', '后台签到浏览器已退出，未能确认签到结果。', 409));
            }
            this.pending.clear();
        });
        socket.addEventListener('error', ()=>{
            for (const request of this.pending.values()){
                clearTimeout(request.timer);
                request.reject(fail('BROWSER_PROTOCOL', '独立签到浏览器连接异常。'));
            }
            this.pending.clear();
        });
    }
    static async connect(url, signal) {
        const Ctor = globalThis.WebSocket;
        if (Ctor === undefined) throw fail('BROWSER_PROTOCOL', '当前 Node 版本不支持 WebSocket，无法启动签到浏览器。');
        const socket = new Ctor(url);
        await new Promise((resolve, reject)=>{
            const opened = ()=>{
                cleanup();
                resolve();
            };
            const failed = ()=>{
                cleanup();
                reject(fail('BROWSER_PROTOCOL', '无法连接独立签到浏览器。'));
            };
            const aborted = ()=>{
                cleanup();
                reject(fail('ABORTED', '签到已取消。', 499));
            };
            const cleanup = ()=>{
                socket.removeEventListener('open', opened);
                socket.removeEventListener('error', failed);
                signal.removeEventListener('abort', aborted);
            };
            socket.addEventListener('open', opened);
            socket.addEventListener('error', failed);
            signal.addEventListener('abort', aborted, {
                once: true
            });
            if (signal.aborted) aborted();
        });
        return new CdpConnection(socket);
    }
    call(method, params = {}, sessionId) {
        const id = ++this.nextId;
        return new Promise((resolve, reject)=>{
            const timer = setTimeout(()=>{
                this.pending.delete(id);
                reject(fail('BROWSER_TIMEOUT', '独立签到浏览器响应超时，已停止签到。'));
            }, 20_000);
            timer.unref?.();
            this.pending.set(id, {
                resolve,
                reject,
                timer
            });
            this.socket.send(JSON.stringify({
                id,
                method,
                params,
                ...sessionId !== undefined ? {
                    sessionId
                } : {}
            }));
        });
    }
    isSocketClosed() {
        return this.socket.readyState === 3;
    }
    close() {
        try {
            this.socket.close();
        } catch  {}
    }
}
export async function launchCheckinBrowser(options) {
    options.signal.throwIfAborted();
    const executable = findBrowser();
    if (executable === undefined) {
        throw fail('BROWSER_NOT_FOUND', '未找到 Chrome 或 Edge，请安装浏览器后再签到。', 400);
    }
    mkdirSync(options.directory, {
        recursive: true,
        mode: 0o700
    });
    const profile = mkdtempSync(join(options.directory, 'checkin-browser-'));
    let child;
    let cdp;
    let exited = false;
    let closing;
    const close = ()=>{
        closing ??= (async ()=>{
            if (cdp !== undefined) {
                void cdp.call('Browser.close').catch(()=>{});
                cdp.close();
            }
            if (child !== undefined) await terminateBrowser(child);
            for(let attempt = 0; attempt < 5; attempt++){
                try {
                    rmSync(profile, {
                        recursive: true,
                        force: true
                    });
                    return;
                } catch  {
                    await delay(100);
                }
            }
            throw fail('BROWSER_CLEANUP_FAILED', '后台签到浏览器已退出，但临时目录清理失败，请检查本机目录权限。');
        })();
        return closing;
    };
    try {
        chmodSync(profile, 0o700);
        child = spawn(executable, [
            '--headless=new',
            '--window-size=1280,900',
            '--remote-debugging-address=127.0.0.1',
            '--remote-debugging-port=0',
            `--user-data-dir=${profile}`,
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-sync',
            'about:blank'
        ], {
            stdio: 'ignore',
            windowsHide: true,
            detached: false,
            shell: false
        });
        child.once('exit', ()=>{
            exited = true;
        });
        child.once('error', ()=>{
            exited = true;
        });
        let wsUrl;
        const deadline = Date.now() + 20_000;
        while(!exited && Date.now() < deadline){
            options.signal.throwIfAborted();
            try {
                const [port, path] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
                if (/^\d+$/.test(port ?? '') && Number(port) > 0 && Number(port) < 65_536 && /^\/devtools\/browser\/[A-Za-z0-9-]+$/.test(path ?? '')) {
                    wsUrl = `ws://127.0.0.1:${String(Number(port))}${path}`;
                    break;
                }
            } catch  {}
            await delay(100, undefined, {
                signal: options.signal
            });
        }
        if (wsUrl === undefined) throw fail('BROWSER_START_FAILED', '独立签到浏览器未能启动，请检查浏览器后重试。');
        cdp = await CdpConnection.connect(wsUrl, options.signal);
        const targets = await cdp.call('Target.getTargets');
        const target = Array.isArray(targets.targetInfos) ? targets.targetInfos.map(record).find((row)=>row?.type === 'page' && row.url === 'about:blank' && typeof row.targetId === 'string') : undefined;
        if (target === undefined || typeof target.targetId !== 'string') {
            throw fail('BROWSER_START_FAILED', '无法定位本次后台签到页面。');
        }
        const attached = await cdp.call('Target.attachToTarget', {
            targetId: target.targetId,
            flatten: true
        });
        if (typeof attached.sessionId !== 'string') throw fail('BROWSER_PROTOCOL', '无法连接本次独立签到页面。');
        const connection = cdp;
        return {
            cdp: connection,
            sessionId: attached.sessionId,
            targetId: target.targetId,
            isClosed: ()=>exited || connection.isSocketClosed(),
            close
        };
    } catch (error) {
        await close().catch(()=>{});
        throw error;
    }
}
export async function claimCheckinWithBrowser(options) {
    return runCheckinBrowser(options, false);
}
export async function readCheckinWithBrowser(options) {
    return runCheckinBrowser(options, true);
}
async function runCheckinBrowser(options, readOnly) {
    const expectedUserId = options.expectedUserId === undefined ? undefined : parseUserId(options.expectedUserId);
    if (options.expectedUserId !== undefined && expectedUserId === undefined) {
        throw fail('IDENTITY_INCOMPLETE', '当前账号缺少稳定用户身份，请重新登录后再签到。', 400);
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw fail('INVALID_CONFIG', '签到等待时间无效。', 400);
    if (options.signal?.aborted === true) throw fail('ABORTED', '签到已取消。', 499);
    const abortedByCaller = ()=>options.signal?.aborted === true;
    const cookie = parseCookieHeader(options.session.cookie);
    const controller = new AbortController();
    const timer = setTimeout(()=>{
        controller.abort();
    }, timeoutMs);
    timer.unref?.();
    const signal = options.signal === undefined ? controller.signal : AbortSignal.any([
        options.signal,
        controller.signal
    ]);
    let runtime;
    let finished = false;
    let forwarded = 0;
    let armed = false;
    let verified;
    let failure;
    let sequence = 0;
    let claimNetworkId;
    const requests = new Map();
    try {
        runtime = await (options.launch ?? launchCheckinBrowser)({
            directory: options.directory,
            signal
        });
        const { cdp, sessionId, targetId } = runtime;
        const call = (method, params = {}, page = true)=>{
            signal.throwIfAborted();
            return cdp.call(method, params, page ? sessionId : undefined);
        };
        const check = ()=>{
            signal.throwIfAborted();
            if (failure !== undefined) throw failure;
            if (runtime.isClosed()) throw fail('BROWSER_CLOSED', '后台签到浏览器已退出，未能确认签到结果。', 409);
        };
        const launchTask = (task)=>{
            void task.catch((error)=>{
                if (finished) return;
                failure = error instanceof CheckinBrowserError ? error : fail('BROWSER_PROTOCOL', '无法确认独立签到浏览器的响应。');
            });
        };
        cdp.onEvent = (frame)=>{
            if (finished || signal.aborted) return;
            sequence += 1;
            if (frame.method === 'Target.targetDestroyed' && frame.params?.targetId === targetId || frame.method === 'Target.detachedFromTarget' && frame.params?.sessionId === sessionId) {
                failure = fail('BROWSER_CLOSED', '后台签到浏览器已退出，未能确认签到结果。', 409);
                return;
            }
            if (frame.sessionId !== sessionId) return;
            const params = frame.params ?? {};
            const request = record(params.request);
            if (frame.method === 'Fetch.requestPaused' && typeof params.requestId === 'string') {
                let valid = false;
                try {
                    const url = new URL(String(request?.url));
                    valid = url.origin === CHECKIN_ORIGIN && url.pathname === CHECKIN_CLAIM_PATH && request?.method === 'POST' && record(JSON.parse(String(request.postData)))?.scene === CHECKIN_CAMPAIGN_GROUP;
                } catch  {}
                if (!readOnly && valid && armed && forwarded === 0 && !signal.aborted) {
                    armed = false;
                    const networkId = typeof params.networkId === 'string' ? params.networkId : undefined;
                    if (networkId === undefined) {
                        failure = unconfirmed();
                        launchTask(call('Fetch.failRequest', {
                            requestId: params.requestId,
                            errorReason: 'BlockedByClient'
                        }).then(()=>{}));
                        return;
                    }
                    forwarded += 1;
                    claimNetworkId = networkId;
                    launchTask(call('Fetch.continueRequest', {
                        requestId: params.requestId
                    }).then(()=>{}));
                } else {
                    if (!readOnly && forwarded === 0) failure = unconfirmed();
                    launchTask(call('Fetch.failRequest', {
                        requestId: params.requestId,
                        errorReason: 'BlockedByClient'
                    }).then(()=>{}));
                }
                return;
            }
            if (frame.method === 'Network.requestWillBeSent' && typeof params.requestId === 'string' && request?.method === 'POST') {
                try {
                    const url = new URL(String(request.url));
                    const body = record(JSON.parse(String(request.postData)));
                    if (url.origin !== CHECKIN_ORIGIN) return;
                    if (url.pathname === CHECKIN_DETAIL_PATH && body?.campaign_group_code === CHECKIN_CAMPAIGN_GROUP) {
                        requests.set(params.requestId, {
                            kind: 'activity',
                            order: sequence
                        });
                    }
                    if (url.pathname === CHECKIN_CLAIM_PATH && body?.scene === CHECKIN_CAMPAIGN_GROUP) {
                        requests.set(params.requestId, {
                            kind: 'claim',
                            order: sequence
                        });
                    }
                } catch  {}
            }
            const entry = typeof params.requestId === 'string' ? requests.get(params.requestId) : undefined;
            if (entry === undefined) return;
            if (frame.method === 'Network.responseReceived') {
                entry.httpStatus = numberOf(record(params.response)?.status);
                entry.responseOrder = sequence;
            }
            if (frame.method === 'Network.loadingFailed') {
                if (entry.kind === 'claim' && params.requestId === claimNetworkId) failure = unconfirmed();
                return;
            }
            if (frame.method !== 'Network.loadingFinished') return;
            if (entry.kind === 'claim' && params.requestId !== claimNetworkId) return;
            launchTask((async ()=>{
                const response = await call('Network.getResponseBody', {
                    requestId: params.requestId
                });
                if (finished) return;
                if (typeof response.body !== 'string' || response.body.length > 2_000_000) throw unconfirmed();
                let payload;
                try {
                    payload = record(JSON.parse(response.base64Encoded === true ? Buffer.from(response.body, 'base64').toString('utf8') : response.body));
                } catch  {
                    throw unconfirmed();
                }
                if (payload === undefined) throw unconfirmed();
                assertBusiness(payload, entry.httpStatus ?? 0, entry.kind === 'claim' ? 'claim' : forwarded > 0 ? 'verification' : 'activity');
                entry.payload = payload;
                if (entry.kind === 'activity') {
                    try {
                        entry.task = parseCampaign(payload);
                    } catch  {
                        throw unconfirmed();
                    }
                }
                entry.parsed = true;
            })());
        };
        await call('Page.enable');
        await call('Runtime.enable');
        await call('Network.enable', {
            maxTotalBufferSize: 10_000_000,
            maxResourceBufferSize: 2_000_000,
            enableDurableMessages: true
        });
        await call('Fetch.enable', {
            patterns: [
                {
                    urlPattern: `${CHECKIN_ORIGIN}${CHECKIN_CLAIM_PATH}*`,
                    requestStage: 'Request'
                }
            ]
        });
        const version = await call('Browser.getVersion', {}, false);
        if (typeof version.userAgent !== 'string' || version.userAgent.trim() === '' || /[\r\n]/.test(version.userAgent)) {
            throw fail('BROWSER_PROTOCOL', '无法读取独立浏览器身份。');
        }
        const cookies = cookie.map(({ name, value })=>({
                name,
                value,
                domain: '.doubao.com',
                path: '/',
                secure: true,
                httpOnly: !/(?:csrf|xsrf)/i.test(name) && /^(?:session|sid(?:_|$)|uid(?:_|$)|passport)/i.test(name),
                sameSite: 'Lax'
            }));
        await call('Network.setCookies', {
            cookies
        });
        const evaluate = async (expression)=>{
            const result = await call('Runtime.evaluate', {
                expression,
                returnByValue: true,
                awaitPromise: true,
                userGesture: true
            });
            if (result.exceptionDetails !== undefined) {
                throw fail('BROWSER_PROTOCOL', '无法读取豆包官方页面，请在浏览器中检查。');
            }
            return record(record(result.result)?.value) ?? {};
        };
        const waitForPage = async ()=>{
            const readyDeadline = Date.now() + 10_000;
            for(;;){
                check();
                let wrongPage = false;
                try {
                    const state = await evaluate(`({ready:document.readyState!=='loading',activityPage:location.origin===${JSON.stringify(CHECKIN_ORIGIN)}&&location.pathname==='/pc/agent-explore',wrongOrigin:location.href!=='about:blank'&&(location.origin!==${JSON.stringify(CHECKIN_ORIGIN)}||location.pathname!=='/pc/agent-explore')})`);
                    if (state.ready === true && state.activityPage === true) return true;
                    wrongPage = state.ready === true && state.wrongOrigin === true;
                } catch (error) {
                    if (!(error instanceof CheckinBrowserError) || ![
                        'BROWSER_PROTOCOL',
                        'BROWSER_TIMEOUT'
                    ].includes(error.code) || Date.now() >= readyDeadline) throw error;
                }
                if (Date.now() >= readyDeadline) {
                    if (wrongPage) return false;
                    throw fail('BROWSER_NAVIGATION_FAILED', '豆包活动页面未能打开，请检查网络后重试。');
                }
                await delay(100, undefined, {
                    signal
                });
            }
        };
        const navigation = await call('Page.navigate', {
            url: CHECKIN_PAGE_URL
        });
        if (navigation.errorText !== undefined) throw fail('BROWSER_NAVIGATION_FAILED', '豆包活动页面未能打开，请检查网络后重试。');
        if (!await waitForPage()) throw fail('BROWSER_NAVIGATION_FAILED', '豆包活动页面发生跳转，请在豆包官方页面检查。');
        const uaMetadata = record(await evaluate(`(async()=>{const data=navigator.userAgentData;if(!data||typeof data.getHighEntropyValues!=='function')return null;const high=await data.getHighEntropyValues(['architecture','bitness','model','platformVersion','fullVersionList','wow64']);return{brands:data.brands,platform:data.platform,mobile:data.mobile,...high}})()`));
        const brands = Array.isArray(uaMetadata?.brands) ? uaMetadata.brands.map(record).filter((row)=>row !== undefined && typeof row.brand === 'string' && typeof row.version === 'string').map((row)=>({
                brand: row.brand,
                version: row.version
            })) : [];
        const fullVersionList = Array.isArray(uaMetadata?.fullVersionList) ? uaMetadata.fullVersionList.map(record).filter((row)=>row !== undefined && typeof row.brand === 'string' && typeof row.version === 'string').map((row)=>({
                brand: row.brand,
                version: row.version
            })) : [];
        if (uaMetadata === undefined || brands.length === 0 || fullVersionList.length === 0 || typeof uaMetadata.platform !== 'string' || uaMetadata.platform === '' || typeof uaMetadata.platformVersion !== 'string' || typeof uaMetadata.architecture !== 'string' || typeof uaMetadata.model !== 'string' || typeof uaMetadata.mobile !== 'boolean' || typeof uaMetadata.bitness !== 'string' || typeof uaMetadata.wow64 !== 'boolean') {
            throw fail('BROWSER_PROTOCOL', '无法读取独立浏览器的客户端提示信息，已停止签到。');
        }
        const savedUa = options.session.userAgent?.replace(/[\r\n]/g, '').trim();
        const userAgent = savedUa !== undefined && savedUa !== '' ? `${savedUa.replace(/\s*Samantha(?:Doubao|Cici|Dola)(?:Work)?\/[^\s]+/g, '').replace(/\bHeadlessChrome\//g, 'Chrome/')} ${COMPATIBILITY_MARKER}` : `${version.userAgent.replace(/\s*Samantha(?:Doubao|Cici|Dola)(?:Work)?\/[^\s]+/g, '').replace(/\bHeadlessChrome\//g, 'Chrome/')} ${COMPATIBILITY_MARKER}`;
        await call('Emulation.setUserAgentOverride', {
            userAgent,
            acceptLanguage: 'zh-CN,zh;q=0.9',
            userAgentMetadata: {
                brands,
                fullVersionList,
                platform: uaMetadata.platform,
                platformVersion: uaMetadata.platformVersion,
                architecture: uaMetadata.architecture,
                model: uaMetadata.model,
                mobile: uaMetadata.mobile,
                bitness: uaMetadata.bitness,
                wow64: uaMetadata.wow64
            }
        });
        for (const [id, entry] of requests)if (entry.kind === 'activity') requests.delete(id);
        const reload = await call('Page.navigate', {
            url: CHECKIN_PAGE_URL
        });
        if (reload.errorText !== undefined) throw fail('BROWSER_NAVIGATION_FAILED', '豆包活动页面未能打开，请检查网络后重试。');
        if (!await waitForPage()) throw fail('BROWSER_NAVIGATION_FAILED', '豆包活动页面发生跳转，请在豆包官方页面检查。');
        const identity = async ()=>{
            check();
            const result = await evaluate(`(async()=>{
        if(location.origin!==${JSON.stringify(CHECKIN_ORIGIN)}||location.pathname!=='/pc/agent-explore')return {wrongOrigin:true};
        const r=await fetch(${JSON.stringify(ACCOUNT_URL)},{credentials:'include',redirect:'error'});
        const readText=async()=>{
          if(!r.body)return '';
          const reader=r.body.getReader(),decoder=new TextDecoder(),parts=[];
          let size=0,complete=false;
          try{
            for(;;){
              const {done,value}=await reader.read();
              if(done){complete=true;break}
              size+=value.byteLength;
              if(size>1048576)return;
              parts.push(decoder.decode(value,{stream:true}));
            }
            parts.push(decoder.decode());
            return parts.join('');
          }finally{
            if(!complete)void reader.cancel().catch(()=>{});
            reader.releaseLock();
          }
        };
        let p;try{p=JSON.parse(await readText())}catch{return {httpStatus:r.status}}
        if(!p||typeof p!=='object'||Array.isArray(p))return {httpStatus:r.status};
        const d=p.data;
        return {httpStatus:r.status,code:p.code??p.error_code??0,accountCode:d?.error_code??0,userId:d?.user_id_str??d?.user_id??d?.uid};
      })()`);
            if (result.wrongOrigin === true) return false;
            assertBusiness(result, numberOf(result.httpStatus) ?? 0, forwarded > 0 ? 'verification' : 'identity');
            if (numberOf(result.accountCode) !== 0) {
                throw fail('SESSION_EXPIRED', '豆包未接受当前登录会话，请重新登录。', 401);
            }
            if (expectedUserId !== undefined) {
                const actual = parseUserId(result.userId);
                if (actual === undefined) throw fail('IDENTITY_UNCONFIRMED', '无法确认当前浏览器的稳定用户身份，已停止签到。', 409);
                if (actual !== expectedUserId) throw fail('ACCOUNT_CHANGED', '后台签到浏览器中的账号与所选账号不一致，已停止签到。', 409);
            } else {
                if (parseUserId(result.userId) === undefined) {
                    throw fail('IDENTITY_UNCONFIRMED', '无法确认当前浏览器的登录身份，已停止签到。', 409);
                }
            }
            return true;
        };
        if (!await identity()) throw pageChanged();
        let initial;
        for(;;){
            check();
            initial = [
                ...requests.values()
            ].filter((entry)=>entry.kind === 'activity' && entry.parsed).at(-1);
            if (initial !== undefined) break;
            await delay(100, undefined, {
                signal
            });
        }
        if (readOnly) {
            if (initial.task?.rewardFailed === true) throw fail('CHECKIN_REWARD_FAILED', '豆包签到奖励发放失败，请在官方页面查看。');
            const observation = initial.task === undefined ? {
                status: 'unavailable'
            } : initial.task.checkedInToday ? {
                status: 'already',
                ...initial.task.reward !== undefined ? {
                    reward: initial.task.reward
                } : {}
            } : {
                status: 'pending'
            };
            verified = observation;
            return observation;
        }
        if (initial.task === undefined) {
            verified = {
                status: 'unavailable'
            };
            return verified;
        }
        if (initial.task.rewardFailed) throw fail('CHECKIN_REWARD_FAILED', '豆包签到奖励发放失败，请在官方页面查看。');
        if (initial.task.checkedInToday) {
            verified = {
                status: 'already',
                ...initial.task.reward !== undefined ? {
                    reward: initial.task.reward
                } : {}
            };
            return verified;
        }
        const buttonExpression = (point)=>`(()=>{if(location.origin!==${JSON.stringify(CHECKIN_ORIGIN)}||location.pathname!=='/pc/agent-explore')return {wrongOrigin:true};const b=[...document.querySelectorAll('button,[role="button"]')].filter(e=>e.textContent?.replace(/\\s/g,'')==='立即签到'&&!e.disabled&&e.getAttribute('aria-disabled')!=='true'&&e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden'&&getComputedStyle(e).display!=='none');if(b.length!==1)return {count:b.length};${point ? "b[0].scrollIntoView({block:'center',inline:'center',behavior:'instant'});const r=b[0].getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;if(x<0||y<0||x>=innerWidth||y>=innerHeight||!b[0].contains(document.elementFromPoint(x,y)))return {blocked:true};return {count:1,x,y}" : "return {count:1}"}})()`;
        let pageRecoveryUsed = false;
        const recoverActivityPage = async ()=>{
            if (pageRecoveryUsed) throw pageChanged();
            pageRecoveryUsed = true;
            const previousOrder = sequence;
            const reopen = await call('Page.navigate', {
                url: CHECKIN_PAGE_URL
            });
            if (reopen.errorText !== undefined) throw fail('BROWSER_NAVIGATION_FAILED', '豆包活动页面未能重新打开，请检查网络后重试。');
            if (!await waitForPage()) throw pageChanged();
            if (!await identity()) throw pageChanged();
            for(;;){
                check();
                const refreshed = [
                    ...requests.values()
                ].filter((entry)=>entry.kind === 'activity' && entry.order > previousOrder && entry.parsed).at(-1);
                if (refreshed !== undefined) {
                    initial = refreshed;
                    if (initial.task === undefined) return {
                        status: 'unavailable'
                    };
                    if (initial.task.rewardFailed) throw fail('CHECKIN_REWARD_FAILED', '豆包签到奖励发放失败，请在官方页面查看。');
                    if (initial.task.checkedInToday) {
                        return {
                            status: 'already',
                            ...initial.task.reward !== undefined ? {
                                reward: initial.task.reward
                            } : {}
                        };
                    }
                    return undefined;
                }
                await delay(100, undefined, {
                    signal
                });
            }
        };
        let clickPosition;
        for(;;){
            check();
            const candidate = await evaluate(buttonExpression(false));
            if (candidate.wrongOrigin === true) {
                const recovered = await recoverActivityPage();
                if (recovered !== undefined) {
                    verified = recovered;
                    return recovered;
                }
                continue;
            }
            if (typeof candidate.count === 'number' && candidate.count > 1) {
                throw fail('CHECKIN_BUTTON_UNCONFIRMED', `检测到 ${String(candidate.count)} 个可用的「立即签到」按钮，无法唯一确认，已停止签到。`, 409);
            }
            if (candidate.count !== 1) {
                await delay(100, undefined, {
                    signal
                });
                continue;
            }
            if (!await identity()) {
                const recovered = await recoverActivityPage();
                if (recovered !== undefined) {
                    verified = recovered;
                    return recovered;
                }
                continue;
            }
            const point = await evaluate(buttonExpression(true));
            if (point.wrongOrigin === true) {
                const recovered = await recoverActivityPage();
                if (recovered !== undefined) {
                    verified = recovered;
                    return recovered;
                }
                continue;
            }
            if (point.blocked === true || point.count !== 1 || typeof point.x !== 'number' || typeof point.y !== 'number' || !Number.isFinite(point.x) || !Number.isFinite(point.y) || point.x < 0 || point.y < 0) {
                throw fail('CHECKIN_BUTTON_UNCONFIRMED', '无法确认官方签到按钮的可点击位置，已停止签到。', 409);
            }
            clickPosition = {
                x: point.x,
                y: point.y
            };
            break;
        }
        const { x, y } = clickPosition;
        check();
        armed = true;
        await call('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x,
            y
        });
        check();
        await call('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x,
            y,
            button: 'left',
            buttons: 1,
            clickCount: 1
        });
        check();
        await call('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x,
            y,
            button: 'left',
            buttons: 0,
            clickCount: 1
        });
        for(;;){
            check();
            const claim = claimNetworkId === undefined ? undefined : requests.get(claimNetworkId);
            if (claim?.parsed === true && claim.payload !== undefined) {
                const result = parseClaim(claim.payload);
                if (numberOf(record(claim.payload.data)?.reward_status) !== 3) throw unconfirmed();
                const confirmed = [
                    ...requests.values()
                ].filter((entry)=>entry.kind === 'activity' && entry.parsed === true && entry.order > (claim.responseOrder ?? Number.MAX_SAFE_INTEGER)).at(-1);
                if (confirmed !== undefined) {
                    if (confirmed.task?.checkedInToday !== true || confirmed.task.rewardFailed) throw unconfirmed();
                    if (!await identity()) throw unconfirmed();
                    verified = result;
                    return result;
                }
            }
            await delay(100, undefined, {
                signal
            });
        }
    } catch (error) {
        if (abortedByCaller()) {
            if (forwarded > 0 && verified === undefined) throw unconfirmed();
            throw fail('ABORTED', '签到已取消；若已点击签到，请先在豆包官方页面确认结果。', 499);
        }
        if (controller.signal.aborted) {
            if (forwarded > 0 && verified === undefined) throw unconfirmed();
            throw fail('TIMEOUT', '等待豆包签到页面超时，请检查网络后再试。', 504);
        }
        if (error instanceof CheckinBrowserError) throw error;
        throw fail('BROWSER_PROTOCOL', '独立浏览器签到未完成，请在豆包官方页面检查。');
    } finally{
        finished = true;
        armed = false;
        clearTimeout(timer);
        if (runtime !== undefined) {
            runtime.cdp.onEvent = undefined;
            try {
                await runtime.close();
            } catch  {
                if (verified === undefined) {
                    throw fail('BROWSER_CLEANUP_FAILED', '后台签到浏览器已退出，但临时目录清理失败；请在官方页面核对签到状态。');
                }
            }
        }
    }
}
