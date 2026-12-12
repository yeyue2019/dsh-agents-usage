import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildTraeHeaders, traeEndpoint } from './protocol.js';
import { DEFAULT_TRAE_IMAGE_SIZE, TRAE_IMAGE_MODEL, TRAE_RESOURCE_URL_PATH, TRAE_TOOL_TEXT_TO_IMAGE_PATH, TraeImageError, buildTraeImageBody, buildTraeResourceUrlBody, parseTraeImageResponse, signedTraeResourceUrl } from './image-gen-trae.js';
export const TRAE_IMAGE_TOOL_NAME = 'trae_draw_image';
const IMAGE_TOOL_TIMEOUT_MS = 180_000;
const FAILURE_COOLDOWN_MS = 30_000;
export const TRAE_IMAGE_DIR = 'trae-images';
function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}
function mapHttpToImageError(status, detail) {
    const tail = detail === '' ? '' : '：' + detail.slice(0, 200);
    if (status === 401 || status === 403) return new TraeImageError('trae image: 上游拒绝了凭据（HTTP ' + status + '）' + tail, 'AUTH');
    if (status === 429) return new TraeImageError('trae image: 上游限流（HTTP 429）' + tail, 'RATE_LIMIT');
    return new TraeImageError('trae image: 上游 HTTP ' + status + tail, 'UPSTREAM');
}
function mapRetrievalHttpError(status, detail, uri) {
    const tail = detail === '' ? '' : '：' + detail.slice(0, 200);
    return new TraeImageError('trae image: 图片已经生成、积分已经扣了，但取图接口回了 HTTP ' + status + tail + '\n图片对象 key：' + uri, 'IMAGE_UNAVAILABLE');
}
export class TraeImageClient {
    options;
    constructor(options = {}){
        this.options = options;
    }
    async generate(account, input, signal) {
        const body = buildTraeImageBody(input);
        const endpoint = traeEndpoint(account.baseUrl, TRAE_TOOL_TEXT_TO_IMAGE_PATH);
        const headers = buildTraeHeaders(account.credential, account.identity, {
            profile: 'model-detail'
        });
        const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
        const timeoutMs = this.options.timeoutMs ?? IMAGE_TOOL_TIMEOUT_MS;
        const requestSignal = signal ?? AbortSignal.timeout(timeoutMs);
        let response;
        try {
            response = await fetchImpl(endpoint, {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                signal: requestSignal
            });
        } catch (error) {
            throw new TraeImageError('trae image: 生图请求发出失败：' + messageOf(error), 'NO_ROUTE');
        }
        let payload;
        try {
            payload = await response.text();
        } catch (error) {
            throw new TraeImageError('trae image: 读取应答失败：' + messageOf(error), 'UPSTREAM');
        }
        if (!response.ok) throw mapHttpToImageError(response.status, payload);
        let json;
        try {
            json = JSON.parse(payload);
        } catch  {
            throw new TraeImageError('trae image: 应答不是 JSON（HTTP 200）：' + payload.slice(0, 200), 'UPSTREAM');
        }
        const outcome = parseTraeImageResponse(json);
        const signed = await this.resolveSignedUrl(account, outcome.url, requestSignal);
        const image = await this.download(signed, requestSignal, outcome.url);
        const result = {
            url: outcome.url,
            bytes: image.bytes,
            mimeType: image.mimeType
        };
        if (outcome.credit !== undefined) result.credit = outcome.credit;
        return result;
    }
    async resolveSignedUrl(account, uri, signal) {
        const body = buildTraeResourceUrlBody(uri);
        const endpoint = traeEndpoint(account.baseUrl, TRAE_RESOURCE_URL_PATH);
        const headers = buildTraeHeaders(account.credential, account.identity, {
            profile: 'model-detail'
        });
        const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
        const requestSignal = signal ?? AbortSignal.timeout(IMAGE_TOOL_TIMEOUT_MS);
        let response;
        try {
            response = await fetchImpl(endpoint, {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                signal: requestSignal
            });
        } catch (error) {
            throw new TraeImageError('trae image: 图片已经生成、积分已经扣了，但解析下载地址的请求发不出去：' + messageOf(error), 'IMAGE_UNAVAILABLE');
        }
        let payload;
        try {
            payload = await response.text();
        } catch (error) {
            throw new TraeImageError('trae image: 图片已经生成、积分已经扣了，但读取解析应答失败：' + messageOf(error), 'IMAGE_UNAVAILABLE');
        }
        if (!response.ok) throw mapRetrievalHttpError(response.status, payload, uri);
        let json;
        try {
            json = JSON.parse(payload);
        } catch  {
            throw new TraeImageError('trae image: 图片已经生成、积分已经扣了，但解析应答不是 JSON（HTTP 200）：' + payload.slice(0, 200), 'IMAGE_UNAVAILABLE');
        }
        if (json === null || typeof json !== 'object') {
            throw new TraeImageError('trae image: 图片已经生成、积分已经扣了，但解析应答里没有 url_map：' + payload.slice(0, 200), 'IMAGE_UNAVAILABLE');
        }
        return signedTraeResourceUrl(json, uri);
    }
    async download(signed, signal, uri) {
        const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
        const requestSignal = signal ?? AbortSignal.timeout(IMAGE_TOOL_TIMEOUT_MS);
        let response;
        try {
            response = await fetchImpl(signed, {
                method: 'GET',
                headers: {
                    Accept: 'image/*'
                },
                signal: requestSignal
            });
        } catch (error) {
            throw new TraeImageError('trae image: 图片已经生成、积分已经扣了，但下载字节失败：' + messageOf(error), 'IMAGE_UNAVAILABLE');
        }
        if (!response.ok) {
            const key = uri === undefined || uri === '' ? '' : '\n图片对象 key：' + uri;
            throw new TraeImageError('trae image: 图片已经生成、积分已经扣了，但下载地址回了 HTTP ' + response.status + '。' + key, 'IMAGE_UNAVAILABLE');
        }
        let buffer;
        try {
            buffer = await response.arrayBuffer();
        } catch (error) {
            throw new TraeImageError('trae image: 图片已经生成、积分已经扣了，但读取图片字节失败：' + messageOf(error), 'IMAGE_UNAVAILABLE');
        }
        if (buffer.byteLength === 0) {
            throw new TraeImageError('trae image: 图片已经生成、积分已经扣了，但下载回来是 0 字节。', 'IMAGE_UNAVAILABLE');
        }
        const contentType = response.headers.get('content-type') ?? '';
        const mimeType = contentType.split(';')[0]?.trim() ?? '';
        const sniffed = imageMimeTypeOf(new Uint8Array(buffer));
        if (sniffed === undefined) {
            throw new TraeImageError('trae image: 图片已经生成、积分已经扣了，但下载回来的不是图片（content-type ' + (mimeType === '' ? '缺失' : mimeType) + '，前 4 字节 ' + hexPrefix(new Uint8Array(buffer)) + '）。' + (uri === undefined || uri === '' ? '' : '\n图片对象 key：' + uri), 'IMAGE_UNAVAILABLE');
        }
        return {
            bytes: new Uint8Array(buffer),
            mimeType: sniffed
        };
    }
}
function asRecord(value) {
    return typeof value === 'object' && value !== null ? value : {};
}
function imageMimeTypeOf(bytes) {
    const at = (index)=>bytes[index] ?? -1;
    if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';
    if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return 'image/png';
    if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46) return 'image/gif';
    if (at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 && at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50) return 'image/webp';
    if (at(0) === 0x42 && at(1) === 0x4d) return 'image/bmp';
    return undefined;
}
function hexPrefix(bytes) {
    return [
        ...bytes.slice(0, 4)
    ].map((value)=>value.toString(16).padStart(2, '0')).join('');
}
function asNonEmptyString(value) {
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
const BILLABLE_FAILURE_CODES = new Set([
    'AUTH',
    'RATE_LIMIT',
    'NO_ROUTE',
    'UPSTREAM',
    'EMPTY_RESULT',
    'IMAGE_UNAVAILABLE'
]);
function isBillableFailure(error) {
    if (error instanceof TraeImageError) return BILLABLE_FAILURE_CODES.has(error.code);
    return true;
}
export function createTraeDrawImageTool(deps) {
    let cooldownUntil = 0;
    return {
        name: TRAE_IMAGE_TOOL_NAME,
        description: '用当前登录的 Trae 账号文生图（TraeWork/SOLO 同款服务，模型 ' + TRAE_IMAGE_MODEL + '）。' + '只在用户明确要一张图时调用：每张真实扣该账号积分，实测 CN 个人版 1920x1920 一张约 8.8 积分' + '（尺寸越大越贵），而上游不回传扣费数字，以 Trae 额度面板为准。' + '不是常开能力：只有插件设置里为该区打开「允许模型自主生图」(drawImageEnabled) 时本工具才存在，' + '没打开就没得调——不要用报错去试探它开没开。' + '取图口径：生成成功后本工具会把图片字节取回来、写进会话工作目录的 trae-images/ 下，' + '结果里给相对路径 path，渲染层已经据此把图显示给用户了——不需要你再写 markdown。' + '取图走 get_resource_url 解析签名地址（只是要地址，不会重新生成、不额外计费）。' + '不要为了"取图"或"换张"重跑同一条 prompt（那会再扣一张）。' + '失败码 IMAGE_UNAVAILABLE 表示图已生成、积分已扣、但字节没落地：同样不要重跑。' + '失败后有 30 秒冷却，冷却内重试不会打到上游。' + '尺寸：默认 ' + DEFAULT_TRAE_IMAGE_SIZE + '，也可给 宽x高（总像素需在 3686400~16777216 之间，' + '如 2048x2048）或预设 2k/3k/4k；过小（如 1024x1024）会被上游直接拒绝。' + '（改图与文生视频暂未开放：改图需要先走 TOS 上传预签名，视频要轮询素材结果。）',
        parameters: {
            type: 'object',
            properties: {
                prompt: {
                    type: 'string',
                    description: '画面描述（中文或英文都可以）。写清楚主体、风格、构图、光线。'
                },
                size: {
                    type: 'string',
                    description: '图片尺寸：默认 ' + DEFAULT_TRAE_IMAGE_SIZE + '；也可给 宽x高（总像素 3686400~16777216，' + '如 2048x2048）或预设 2k/3k/4k。过小（如 1024x1024）会被上游拒绝。'
                }
            },
            required: [
                'prompt'
            ],
            additionalProperties: false
        },
        output: {
            schema: {
                type: 'object',
                properties: {
                    url: {
                        type: 'string',
                        description: 'Trae 图片对象 key（tos uri），留作记录与排障，不是可直接打开的 URL。'
                    },
                    path: {
                        type: 'string',
                        description: '图片文件相对会话工作目录的路径（如 trae-images/trae-20261026-041500-ab12cd.jpg）；渲染层已据此显示图片。'
                    },
                    model: {
                        type: 'string',
                        description: '实际使用的生图模型 id。'
                    },
                    prompt: {
                        type: 'string',
                        description: '实际提交的画面描述。'
                    },
                    size: {
                        type: 'string',
                        description: '实际提交的尺寸。'
                    },
                    hint: {
                        type: 'string',
                        description: '给模型的后续提示（图片位置、扣费口径）。'
                    },
                    credit: {
                        type: 'number',
                        description: '上游若回传扣费数字，这里给出积分数。'
                    }
                },
                required: [
                    'url',
                    'path',
                    'model',
                    'prompt',
                    'size',
                    'hint'
                ],
                additionalProperties: false
            },
            render (_args, value) {
                const record = asRecord(value);
                const url = asNonEmptyString(record['url']) ?? '';
                const path = asNonEmptyString(record['path']) ?? '';
                const model = asNonEmptyString(record['model']) ?? 'unknown';
                const size = asNonEmptyString(record['size']) ?? '';
                const credit = typeof record['credit'] === 'number' ? record['credit'] : undefined;
                const hint = asNonEmptyString(record['hint']) ?? '';
                const lines = path === '' ? [
                    '图片已生成，但字节没取回来（只有对象 key）：`' + url + '`'
                ] : [
                    '![Trae 文生图](' + path + ')'
                ];
                lines.push('', '文生图 · 模型：' + model + (size === '' ? '' : ' · 尺寸：' + size) + (credit === undefined ? '' : ' · 消耗 ' + credit + ' 积分'));
                if (hint !== '') lines.push('', hint);
                return [
                    {
                        type: 'text',
                        text: lines.join('\n')
                    }
                ];
            }
        },
        timeoutMs: IMAGE_TOOL_TIMEOUT_MS,
        async execute (args, exec) {
            const record = asRecord(args);
            const prompt = asNonEmptyString(record['prompt']);
            if (prompt === undefined) {
                throw new TraeImageError(TRAE_IMAGE_TOOL_NAME + ': 参数 prompt 必填，且必须是非空字符串。', 'INVALID_ARGS');
            }
            const size = asNonEmptyString(record['size']) ?? DEFAULT_TRAE_IMAGE_SIZE;
            const now = Date.now();
            if (now < cooldownUntil) {
                const seconds = Math.ceil((cooldownUntil - now) / 1000);
                throw new TraeImageError('trae image: 上一次生图刚失败过，请 ' + seconds + ' 秒后再试（失败冷却是为了避免连续重试白白烧积分）。', 'COOLDOWN');
            }
            const account = await deps.resolveAccount();
            if (account === undefined) {
                throw new TraeImageError('trae image: 没有可用的 Trae 账号——要么相关区都没登录，要么已登录的那个区没有打开' + '「允许模型自主生图」（drawImageEnabled）。请先登录 Trae 并在插件设置里打开那个开关。', 'NOT_LOGGED_IN');
            }
            const signal = exec.signal === undefined ? AbortSignal.timeout(IMAGE_TOOL_TIMEOUT_MS) : AbortSignal.any([
                exec.signal,
                AbortSignal.timeout(IMAGE_TOOL_TIMEOUT_MS)
            ]);
            try {
                const outcome = await deps.generate(account, {
                    prompt,
                    size
                }, signal);
                const cwd = await deps.directoryOf?.(exec) ?? sessionCwdOf(exec) ?? process.cwd();
                const saved = await saveTraeImage(cwd, outcome);
                const value = {
                    url: outcome.url,
                    path: saved.relativePath,
                    model: TRAE_IMAGE_MODEL,
                    prompt,
                    size,
                    hint: '这张图来自 Trae 文生图（模型 ' + TRAE_IMAGE_MODEL + '），按张计入该账号积分' + '（实测 1920x1920 约 8.8，上游不回传数字，以 Trae 额度面板为准）。' + '图片已保存到会话目录下的 ' + saved.relativePath + '（绝对路径 ' + saved.absolutePath + '），' + '渲染层已经把它显示给用户了，不需要你再写 markdown。' + '不要为了取图或换张重跑同一条 prompt——那会再扣一张。'
                };
                if (outcome.credit !== undefined) value.credit = outcome.credit;
                return value;
            } catch (error) {
                if (isBillableFailure(error)) cooldownUntil = Date.now() + FAILURE_COOLDOWN_MS;
                throw error;
            }
        }
    };
}
function sessionCwdOf(exec) {
    const session = exec.agent?.session;
    return nonEmptyPath(session?.workingDirectory) ?? nonEmptyPath(session?.header?.cwd) ?? nonEmptyPath(session?.cwd) ?? nonEmptyPath(exec.cwd);
}
function nonEmptyPath(value) {
    if (typeof value !== 'string') return undefined;
    return value.trim() === '' ? undefined : value;
}
function imageExtensionFor(mimeType) {
    const type = mimeType.toLowerCase();
    if (type.includes('png')) return 'png';
    if (type.includes('webp')) return 'webp';
    if (type.includes('gif')) return 'gif';
    return 'jpg';
}
function imageFileName(mimeType, now) {
    const date = new Date(now);
    const pad = (value)=>String(value).padStart(2, '0');
    const stamp = String(date.getFullYear()) + pad(date.getMonth() + 1) + pad(date.getDate()) + '-' + pad(date.getHours()) + pad(date.getMinutes()) + pad(date.getSeconds());
    const rand = Math.random().toString(16).slice(2, 8);
    return 'trae-' + stamp + '-' + rand + '.' + imageExtensionFor(mimeType);
}
async function saveTraeImage(cwd, outcome) {
    const name = imageFileName(outcome.mimeType, Date.now());
    const directory = join(cwd, TRAE_IMAGE_DIR);
    try {
        await mkdir(directory, {
            recursive: true
        });
        const absolutePath = join(directory, name);
        await writeFile(absolutePath, outcome.bytes);
        return {
            absolutePath,
            relativePath: TRAE_IMAGE_DIR + '/' + name
        };
    } catch (error) {
        throw new TraeImageError('trae image: 图片已经生成、积分已经扣了，但写入本地文件失败（目录 ' + directory + '）：' + messageOf(error) + '\n图片对象 key：' + outcome.url, 'IMAGE_UNAVAILABLE');
    }
}
export function registerTraeDrawImageTool(tools, deps) {
    try {
        return tools.register(createTraeDrawImageTool(deps));
    } catch (error) {
        deps.logger.warn('dsh-connect-trae: 注册 ' + TRAE_IMAGE_TOOL_NAME + ' 失败: ' + messageOf(error));
        return undefined;
    }
}
