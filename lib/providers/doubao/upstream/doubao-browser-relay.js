import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserProfileDir, findBrowser, openSocket } from './doubao-auth-browser.js';
import { homeDir } from './doubao-profile.js';
const DEFAULT_PORT = 9333;
const DEFAULT_TIMEOUT_MS = 120_000;
const CHAT_PATH = '/chat/completion';
const CHAT_URL = 'https://www.doubao.com/chat/';
function config() {
    try {
        const path = join(homeDir(), '.dsh', 'doubao-browser-relay.json');
        return JSON.parse(readFileSync(path, 'utf8'));
    } catch  {
        return {};
    }
}
export function browserRelayAvailable() {
    try {
        if (findBrowser() === undefined) return false;
        const root = browserProfileDir();
        return existsSync(join(root, 'Default', 'Network', 'Cookies')) || existsSync(join(root, 'Default', 'Cookies'));
    } catch  {
        return false;
    }
}
export async function openOfficialChat(port) {
    const target = await ensureChatTarget(port ?? config().port ?? DEFAULT_PORT);
    return target.url ?? CHAT_URL;
}
export function browserRelayEnabled() {
    if (process.env.DSH_DOUBAO_BROWSER_RELAY === '0') return false;
    if (process.env.DSH_DOUBAO_BROWSER_RELAY === '1') return true;
    return config().enabled === true;
}
class Cdp {
    socket;
    nextId = 0;
    pending = new Map();
    listeners = new Map();
    constructor(socket){
        this.socket = socket;
        socket.addEventListener('message', (raw)=>{
            const data = raw.data;
            if (typeof data !== 'string') return;
            let message;
            try {
                message = JSON.parse(data);
            } catch  {
                return;
            }
            if (message.id !== undefined) {
                const pending = this.pending.get(message.id);
                if (pending === undefined) return;
                this.pending.delete(message.id);
                if (message.error !== undefined) pending.reject(new Error(message.error.message ?? 'CDP error'));
                else pending.resolve(message.result ?? {});
                return;
            }
            if (message.method === undefined) return;
            for (const listener of this.listeners.get(message.method) ?? []){
                listener(message.params ?? {});
            }
        });
        socket.addEventListener('error', ()=>{
            for (const pending of this.pending.values())pending.reject(new Error('CDP socket error'));
            this.pending.clear();
        });
    }
    static async open(url) {
        const socket = openSocket(url);
        if (socket === undefined) throw new Error('this Node build has no global WebSocket');
        await new Promise((resolve, reject)=>{
            socket.addEventListener('open', ()=>resolve());
            socket.addEventListener('error', ()=>reject(new Error('cannot connect to the official browser over CDP')));
        });
        return new Cdp(socket);
    }
    call(method, params = {}) {
        const id = ++this.nextId;
        return new Promise((resolve, reject)=>{
            this.pending.set(id, {
                resolve,
                reject
            });
            this.socket.send(JSON.stringify({
                id,
                method,
                params
            }));
        });
    }
    on(method, listener) {
        const listeners = this.listeners.get(method) ?? new Set();
        listeners.add(listener);
        this.listeners.set(method, listeners);
        return ()=>{
            listeners.delete(listener);
        };
    }
    close() {
        for (const pending of this.pending.values())pending.reject(new Error('CDP socket closed'));
        this.pending.clear();
        this.socket.close();
    }
}
let browserProcess;
let relayQueue = Promise.resolve();
function abortError() {
    const error = new Error('The operation was aborted');
    error.name = 'AbortError';
    return error;
}
function throwIfAborted(signal) {
    if (signal?.aborted === true) throw abortError();
}
const sleep = (ms, signal)=>new Promise((resolve, reject)=>{
        throwIfAborted(signal);
        const timer = setTimeout(()=>{
            signal?.removeEventListener('abort', aborted);
            resolve();
        }, ms);
        const aborted = ()=>{
            clearTimeout(timer);
            reject(abortError());
        };
        signal?.addEventListener('abort', aborted, {
            once: true
        });
    });
async function withAbort(operation, signal) {
    throwIfAborted(signal);
    if (signal === undefined) return operation;
    let listener;
    const cancelled = new Promise((_, reject)=>{
        listener = ()=>reject(abortError());
        signal.addEventListener('abort', listener, {
            once: true
        });
    });
    try {
        return await Promise.race([
            operation,
            cancelled
        ]);
    } finally{
        if (listener !== undefined) signal.removeEventListener('abort', listener);
    }
}
function debug(message) {
    if (process.env.DSH_DOUBAO_RELAY_DEBUG !== '1') return;
    try {
        appendFileSync(join(homeDir(), '.dsh', 'doubao-relay-debug.log'), `${new Date().toISOString()} ${message}\n`);
    } catch  {}
}
async function listTargets(port) {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(1500)
    });
    if (!response.ok) throw new Error(`CDP target list failed: HTTP ${response.status}`);
    return await response.json();
}
async function ensureChatTarget(port, signal) {
    throwIfAborted(signal);
    const find = async ()=>{
        const targets = await listTargets(port);
        return targets.find((target)=>target.type === 'page' && target.url?.includes('doubao.com'));
    };
    try {
        const existing = await withAbort(find(), signal);
        if (existing?.webSocketDebuggerUrl) return existing;
    } catch (error) {
        throwIfAborted(signal);
        void error;
    }
    if (browserProcess === undefined) {
        throwIfAborted(signal);
        const executable = findBrowser();
        if (executable === undefined) throw new Error('找不到 Chrome 或 Edge，无法启动官方浏览器');
        const child = spawn(executable, [
            `--remote-debugging-port=${port}`,
            `--user-data-dir=${browserProfileDir()}`,
            '--no-first-run',
            '--no-default-browser-check',
            CHAT_URL
        ], {
            stdio: 'ignore'
        });
        browserProcess = child;
        const forget = ()=>{
            if (browserProcess === child) browserProcess = undefined;
        };
        child.once('exit', forget);
        child.once('error', forget);
        child.unref();
    }
    const deadline = Date.now() + 20_000;
    while(Date.now() < deadline){
        try {
            const target = await withAbort(find(), signal);
            if (target?.webSocketDebuggerUrl) return target;
        } catch (error) {
            throwIfAborted(signal);
            void error;
        }
        await sleep(400, signal);
    }
    throw new Error('官方浏览器调试端口未就绪；如果扫码浏览器已打开，请先关闭它再重试');
}
async function waitForComposer(cdp, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while(Date.now() < deadline){
        const result = await cdp.call('Runtime.evaluate', {
            expression: `(() => {
        const el = document.querySelector('.ProseMirror') || document.querySelector('[contenteditable="true"]')
        if (!el) return false
        el.focus()
        return true
      })()`,
            returnByValue: true
        });
        if (result.result?.value === true) return;
        await sleep(400);
    }
    throw new Error('官方页面没有找到对话输入框');
}
async function relayOnce(prompt, options) {
    const cfg = config();
    const port = options.port ?? cfg.port ?? DEFAULT_PORT;
    const timeoutMs = options.timeoutMs ?? cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const target = await ensureChatTarget(port, options.signal);
    if (!target.webSocketDebuggerUrl) throw new Error('官方页面没有 CDP 地址');
    const cdp = await Cdp.open(target.webSocketDebuggerUrl);
    let timer;
    let abortListener;
    let requestId;
    let streamHandle;
    let status = 200;
    let statusText = '';
    let headers = {};
    let controller;
    let closed = false;
    let releaseFinished = ()=>{};
    const finished = new Promise((resolve)=>{
        releaseFinished = resolve;
    });
    let wantMore;
    let wantMoreArmed = false;
    const waitForPull = ()=>{
        if (closed) return Promise.resolve();
        return new Promise((resolve)=>{
            wantMore = resolve;
            wantMoreArmed = true;
        });
    };
    const signalPull = ()=>{
        if (!wantMoreArmed) return;
        wantMoreArmed = false;
        const resolve = wantMore;
        wantMore = undefined;
        resolve?.();
    };
    const cleanup = ()=>{
        if (closed) return;
        closed = true;
        if (timer !== undefined) clearTimeout(timer);
        if (abortListener !== undefined && options.signal !== undefined) {
            options.signal.removeEventListener('abort', abortListener);
        }
        if (streamHandle !== undefined) void cdp.call('IO.close', {
            handle: streamHandle
        }).catch(()=>{});
        try {
            cdp.close();
        } catch  {}
        signalPull();
        releaseFinished();
    };
    let headersReady;
    let headersFailed;
    const headersSeen = new Promise((resolve, reject)=>{
        headersReady = resolve;
        headersFailed = reject;
    });
    const failTurn = (error)=>{
        if (closed) return;
        debug(`fail ${error.message}`);
        if (controller !== undefined) {
            try {
                controller.error(error);
            } catch  {}
        } else {
            headersFailed?.(error);
        }
        cleanup();
    };
    const offPaused = cdp.on('Fetch.requestPaused', (params)=>{
        if (requestId !== undefined) return;
        requestId = String(params.requestId ?? '');
        status = typeof params.responseStatusCode === 'number' ? params.responseStatusCode : 200;
        statusText = typeof params.responseStatusText === 'string' ? params.responseStatusText : '';
        const rawHeaders = params.responseHeaders;
        if (Array.isArray(rawHeaders)) {
            for (const header of rawHeaders){
                if (header && typeof header.name === 'string' && typeof header.value === 'string') {
                    headers[header.name] = header.value;
                }
            }
        } else if (rawHeaders && typeof rawHeaders === 'object') {
            headers = rawHeaders;
        }
        debug(`paused request=${requestId} status=${status}`);
        headersReady?.();
    });
    const offFailed = cdp.on('Network.loadingFailed', (params)=>{
        if (String(params.requestId ?? '') !== requestId) return;
        failTurn(new Error(`官方浏览器请求失败：${String(params.errorText ?? 'unknown')}`));
    });
    const pump = async ()=>{
        try {
            const taken = await cdp.call('Fetch.takeResponseBodyAsStream', {
                requestId
            });
            streamHandle = typeof taken.stream === 'string' ? taken.stream : undefined;
            debug(`take stream=${String(taken.stream ?? '(none)')}`);
            if (streamHandle === undefined) throw new Error('CDP returned no response stream handle');
            let terminalTail = '';
            while(!closed){
                const chunk = await cdp.call('IO.read', {
                    handle: streamHandle,
                    size: 65_536
                });
                if (closed) return;
                const encoded = chunk.base64Encoded === true;
                const data = typeof chunk.data === 'string' ? chunk.data : '';
                const bytes = Buffer.from(data, encoded ? 'base64' : 'utf8');
                if (bytes.length > 0) {
                    controller?.enqueue(new Uint8Array(bytes));
                    terminalTail = (terminalTail + bytes.toString('utf8')).slice(-500);
                    if ((controller?.desiredSize ?? 1) <= 0) await waitForPull();
                    if (closed) return;
                }
                const terminal = chunk.eof === true || /event:\s*(?:SSE_REPLY_END|STREAM_ERROR)/.test(terminalTail);
                debug(`chunk bytes=${bytes.length} eof=${String(chunk.eof === true)} terminal=${terminal}`);
                if (terminal) {
                    try {
                        controller?.close();
                    } catch  {}
                    cleanup();
                    return;
                }
            }
        } catch (error) {
            failTurn(error);
        }
    };
    try {
        await cdp.call('Page.enable');
    } catch (error) {
        cleanup();
        throw error;
    }
    void cdp.call('Fetch.enable', {
        patterns: [
            {
                urlPattern: '*://www.doubao.com/chat/completion*',
                requestStage: 'Response'
            }
        ]
    }).catch((error)=>failTurn(error));
    timer = setTimeout(()=>failTurn(new Error('官方浏览器回复超时')), timeoutMs);
    if (options.signal !== undefined) {
        abortListener = ()=>{
            const error = new Error('The operation was aborted');
            error.name = 'AbortError';
            failTurn(error);
        };
        options.signal.addEventListener('abort', abortListener, {
            once: true
        });
    }
    void (async ()=>{
        try {
            const location = await cdp.call('Runtime.evaluate', {
                expression: 'location.href',
                returnByValue: true
            }).catch(()=>undefined);
            const href = String(location?.result?.value ?? '');
            if (!href.startsWith(CHAT_URL)) {
                await cdp.call('Page.navigate', {
                    url: CHAT_URL
                });
            }
            await waitForComposer(cdp, Math.min(timeoutMs, 20_000));
            await cdp.call('Input.insertText', {
                text: prompt
            });
            for (const type of [
                'keyDown',
                'keyUp'
            ]){
                await cdp.call('Input.dispatchKeyEvent', {
                    type,
                    key: 'Enter',
                    code: 'Enter',
                    windowsVirtualKeyCode: 13,
                    nativeVirtualKeyCode: 13,
                    text: type === 'keyDown' ? '\r' : ''
                });
            }
        } catch (error) {
            failTurn(error);
        }
    })();
    void offPaused;
    void offFailed;
    try {
        await headersSeen;
    } catch (error) {
        cleanup();
        throw error;
    }
    if (closed) throw new Error('官方浏览器回复超时');
    const body = new ReadableStream({
        start (streamController) {
            controller = streamController;
            void pump();
        },
        pull () {
            signalPull();
        },
        cancel () {
            cleanup();
        }
    });
    return {
        response: new Response(body, {
            status,
            statusText,
            headers
        }),
        finished
    };
}
const UPLOAD_PATH = '/upload/v1/';
async function uploadImageOnce(bytes, extension, options) {
    throwIfAborted(options.signal);
    const cfg = config();
    const port = options.port ?? cfg.port ?? DEFAULT_PORT;
    const timeoutMs = options.timeoutMs ?? cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const target = await ensureChatTarget(port, options.signal);
    if (!target.webSocketDebuggerUrl) throw new Error('官方页面没有 CDP 地址');
    const cdp = await withAbort(Cdp.open(target.webSocketDebuggerUrl), options.signal);
    const file = join(tmpdir(), `dsh-doubao-image-${Date.now()}-${randomUUID()}.${extension}`);
    const call = (method, params = {})=>withAbort(cdp.call(method, params), options.signal);
    let off = ()=>{};
    try {
        writeFileSync(file, bytes);
        await call('Network.enable');
        await call('Runtime.enable');
        let uploaded;
        off = cdp.on('Network.requestWillBeSent', (params)=>{
            const request = params.request;
            const url = typeof request?.url === 'string' ? request.url : '';
            const at = url.indexOf(UPLOAD_PATH);
            if (at === -1) return;
            const uri = url.slice(at + UPLOAD_PATH.length).split('?')[0] ?? '';
            if (uri.includes('/')) uploaded = uri;
        });
        const deadline = Date.now() + timeoutMs;
        let rect;
        while(Date.now() < deadline && rect === undefined){
            throwIfAborted(options.signal);
            const probe = await call('Runtime.evaluate', {
                expression: `(() => {
          const el = document.querySelector('.ProseMirror') || document.querySelector('[contenteditable="true"]')
          if (!el) return null
          const r = el.getBoundingClientRect()
          if (!r.width || !r.height) return null
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
        })()`,
                returnByValue: true
            });
            rect = probe.result?.value ?? undefined;
            if (rect === undefined) await sleep(400, options.signal);
        }
        if (rect === undefined) throw new Error('官方页面没有找到对话输入框');
        const data = {
            items: [],
            files: [
                file
            ],
            dragOperationsMask: 1
        };
        for (const type of [
            'dragEnter',
            'dragOver',
            'drop'
        ]){
            await call('Input.dispatchDragEvent', {
                type,
                x: rect.x,
                y: rect.y,
                data
            });
            await sleep(200, options.signal);
        }
        while(Date.now() < deadline && uploaded === undefined){
            await sleep(200, options.signal);
        }
        if (uploaded === undefined) throw new Error('官方页面没有完成图片上传');
        return {
            uri: uploaded
        };
    } finally{
        off();
        try {
            unlinkSync(file);
        } catch  {}
        try {
            cdp.close();
        } catch  {}
    }
}
function enqueueRelay(operation) {
    const run = relayQueue.then(operation, operation);
    relayQueue = run.then(()=>undefined, ()=>undefined);
    return run;
}
export function uploadImagesViaPage(images, options = {}) {
    return enqueueRelay(async ()=>{
        const uploaded = [];
        for (const image of images){
            throwIfAborted(options.signal);
            uploaded.push(await uploadImageOnce(image.bytes, image.extension, options));
        }
        return uploaded;
    });
}
export async function uploadImageViaPage(bytes, extension, options = {}) {
    const [upload] = await uploadImagesViaPage([
        {
            bytes,
            extension
        }
    ], options);
    if (upload === undefined) throw new Error('官方页面没有完成图片上传');
    return upload;
}
export function browserRelayChat(prompt, options = {}) {
    const run = relayQueue.then(()=>relayOnce(prompt, options), ()=>relayOnce(prompt, options));
    relayQueue = run.then((turn)=>turn.finished, ()=>undefined);
    return run.then((turn)=>turn.response);
}
