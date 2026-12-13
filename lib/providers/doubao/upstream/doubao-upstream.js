import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { hostname, homedir, tmpdir } from 'node:os';
import { homeDir } from './doubao-profile.js';
import { pageEligible, planAttempts, primaryEgress } from './doubao-route.js';
import { parseFrames, readFrames, settleStream, StreamSilenceError } from './doubao-stream.js';
import { createThinkingLoopGuard, thinkingGuardEnabled } from './doubao-thinking-guard.js';
import { browserRelayAvailable, browserRelayChat, browserRelayEnabled } from './doubao-browser-relay.js';
import { dirname, isAbsolute, join, relative as relativeTo } from 'node:path';
import { findDoubaoUserDataDir, loadBrowserCredentials, loadDoubaoCredentials, saveBrowserCredentials, CORE_AUTH_COOKIE_NAMES, REQUIRED_COOKIE_NAMES } from './doubao-auth.js';
import { CHAT_AGENT_MODE, TASK_AGENT_MODE, CREATION_BLOCK_TYPE, DOUBAO_CONTEXT_WINDOW, DOUBAO_IMAGE_MODEL_ID, findDoubaoModel, findReasoningLevel, inputSkillOf, isTaskModel, levelIdOf, needDeepThinkValue, TASK_RUNTIME_LOCAL_PC, TASK_SANDBOX_AUTH_ALLOW_ALL } from './doubao-catalog.js';
import { taskWorkspaceOperationsToDshCalls } from './doubao-tools.js';
export const CHAT_ENDPOINT = 'https://www.doubao.com/chat/completion';
export const QUOTA_ENDPOINT = 'https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/';
export const ACCOUNT_ENDPOINT = 'https://www.doubao.com/passport/account/info/v2/';
export const TOOL_LOCAL_ACK_ENDPOINT = 'https://www.doubao.com/alice/office/tool_local/msg/ack';
export const TOOL_LOCAL_UPLOAD_ENDPOINT = 'https://www.doubao.com/alice/office/tool_local/upload_command_result';
export const TOOL_LOCAL_COMPLETE_ENDPOINT = 'https://www.doubao.com/alice/office/tool_local/msg/complete';
export const ACTION_BAR_BRIEF_LIST_ENDPOINT = 'https://www.doubao.com/alice/slot/action_bar_v3/brief_list';
export const BREAK_STREAM_ENDPOINT = 'https://www.doubao.com/im/message/break_stream_msg';
const STOP_GENERATION_TIMEOUT_MS = 5_000;
export const DOUBAO_VERSION = '2.31.4';
export const RUNTIME_VERSION = '3.39.0';
const CHROMIUM_VERSION = '147.0.7727.149';
export const CLIENT_PARAMS = {
    aid: '582478',
    real_aid: '582478',
    version_code: '20800',
    pc_version: DOUBAO_VERSION,
    device_id: '2697515174213273',
    tea_uuid: '2697515174213273',
    web_id: '7677868049198630415',
    fp: 'verify_2697515174213273',
    chromium_version: CHROMIUM_VERSION,
    runtime_version: RUNTIME_VERSION,
    channel: 'win',
    language: 'zh',
    region: 'CN',
    sys_region: 'CN',
    tz_name: 'Asia/Shanghai',
    pkg_type: 'release_version',
    client_platform: 'pc_client',
    device_platform: 'web',
    doubao_device_platform: 'desktop',
    web_platform: 'desktop',
    samantha_web: '1',
    'use-olympus-account': '1'
};
let cachedBrowserFingerprint;
let warnedMissingFingerprint = false;
function browserFingerprint() {
    if (cachedBrowserFingerprint !== undefined) return cachedBrowserFingerprint;
    try {
        const path = join(homeDir(), '.dsh', 'doubao-browser-fingerprint.json');
        const parsed = JSON.parse(readFileSync(path, 'utf8'));
        cachedBrowserFingerprint = parsed && typeof parsed === 'object' ? parsed : null;
    } catch  {
        cachedBrowserFingerprint = null;
    }
    return cachedBrowserFingerprint;
}
function clientParam(name) {
    return browserFingerprint()?.query?.[name] ?? CLIENT_PARAMS[name];
}
export const DEFAULT_BOT_ID = '7338286299411103781';
export function buildHeaders(credentials, extra = {}, fingerprint = browserFingerprint()) {
    return {
        'User-Agent': fingerprint?.userAgent ?? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' + `Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/${DOUBAO_VERSION}`,
        Referer: fingerprint?.referer ?? 'chrome://doubao-chat/',
        accept: '*/*',
        'accept-language': 'zh-CN,zh;q=0.9',
        'sec-ch-ua': fingerprint?.secChUa ?? '"Chromium";v="147", "Not.A/Brand";v="8"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin',
        'agw-js-conv': 'str',
        'x-flow-trace': `${randomUUID().replace(/-/g, '')}-${randomUUID().replace(/-/g, '')}-01`,
        'last-event-id': 'undefined',
        cookie: applyRenewals(credentials.header),
        ...extra
    };
}
export function buildQueryUrl(endpoint, msToken, fingerprint = browserFingerprint()) {
    const base = fingerprint?.query ?? CLIENT_PARAMS;
    const params = new URLSearchParams({
        ...base,
        web_tab_id: randomUUID()
    });
    if (msToken) params.set('msToken', msToken);
    return `${endpoint}?${params.toString()}`;
}
export class DoubaoUpstreamError extends Error {
    code;
    rateLimited;
    httpStatus;
    transport;
    truncated;
    kindHint;
    local;
    retryAfterMs;
    constructor(message, code, rateLimited = false, meta = {}){
        super(message), this.code = code, this.rateLimited = rateLimited;
        this.name = 'DoubaoUpstreamError';
        this.httpStatus = meta.httpStatus;
        this.transport = meta.transport === true;
        this.truncated = meta.truncated === true;
        this.kindHint = meta.kind;
        this.local = meta.local === true;
        this.retryAfterMs = meta.retryAfterMs;
    }
}
const CLIENT_ENV_ID = randomUUID();
export function taskModeEnabled(options) {
    if (options.taskMode !== undefined) return options.taskMode;
    if (isTaskModel(options.modelKey)) return true;
    const flag = process.env.DSH_DOUBAO_TASK;
    return flag === undefined ? false : /^(1|true|on|yes)$/i.test(flag.trim());
}
export function taskWorkspaceOf(options) {
    return options.workspace ?? process.env.DSH_DOUBAO_WORKSPACE ?? process.cwd();
}
export function buildGeneralTaskParam(localMessageId, workspace, prompt, project) {
    const userData = findDoubaoUserDataDir();
    const agentWorkspace = userData === undefined ? join(tmpdir(), 'dsh-doubao-agent-workspace') : join(userData, 'Default', '.doubao', 'agent_mode', 'workspace');
    const taskInput = prompt === undefined ? undefined : JSON.stringify({
        text: prompt,
        files: [],
        skills: [],
        ...project === undefined ? {} : {
            agents_md: {
                files: [],
                state: 2
            },
            project_context: {
                project_id: project.projectId,
                project_name: project.projectName ?? '',
                projectUserRole: 'owner',
                folders: []
            }
        }
    });
    return {
        thread_local_message_id: [
            localMessageId
        ],
        client_option: {
            shared_folder_path: [
                workspace,
                agentWorkspace
            ],
            enable_sandbox: true,
            os: process.platform === 'win32' ? 'Windows' : process.platform,
            client_env_id: CLIENT_ENV_ID,
            sandbox_id: `route-${randomUUID()}`,
            workspace,
            agent_workspace: {
                agent_workspace: agentWorkspace,
                local_skill_paths: [
                    join(homedir(), 'Doubao', 'skills'),
                    join(homedir(), '.agents', 'skills')
                ]
            },
            sandbox_auth_type: TASK_SANDBOX_AUTH_ALLOW_ALL
        },
        runtime_type: TASK_RUNTIME_LOCAL_PC,
        need_modify_conversation: false,
        agent_task_param: {
            runtime_type: TASK_RUNTIME_LOCAL_PC,
            device_name: hostname(),
            workspace,
            local_device_id: clientParam('device_id'),
            local_app_id: clientParam('aid'),
            sandbox_auth_type: TASK_SANDBOX_AUTH_ALLOW_ALL
        },
        agent_task_param_change: {
            runtime_changed: false,
            device_changed: false,
            sandbox_auth_type_changed: false
        },
        ...project === undefined ? {} : {
            project_id: project.projectId,
            project_version: '0'
        },
        ...taskInput === undefined ? {} : {
            task_input_json: taskInput
        }
    };
}
export function withImagePrefix(prompt, options = {}) {
    const isImageTurn = options.skill === 'imageGen' || options.modelKey === DOUBAO_IMAGE_MODEL_ID;
    if (!isImageTurn) return prompt;
    if (/^\s*(生成图片|生成一张|画一张|画个|绘制)/.test(prompt)) return prompt;
    return `生成图片：${prompt}`;
}
function buildAttachmentBlock(images) {
    return {
        block_type: 10052,
        block_id: randomUUID(),
        parent_id: '',
        meta_info: [],
        append_fields: [],
        content: {
            attachment_block: {
                attachments: images.map((image)=>({
                        type: 1,
                        identifier: randomUUID(),
                        image: {
                            name: image.name ?? 'image.png',
                            uri: image.uri,
                            image_ori: {
                                url: '',
                                width: image.width ?? 0,
                                height: image.height ?? 0,
                                format: image.format ?? 'png',
                                url_formats: {}
                            }
                        },
                        parse_state: 0,
                        review_state: 1,
                        upload_status: 1,
                        progress: 100,
                        src: ''
                    }))
            },
            pc_event_block: ''
        }
    };
}
export function buildChatBody(prompt, options = {}) {
    prompt = withImagePrefix(prompt, options);
    const images = options.images;
    const model = findDoubaoModel(options.modelKey);
    const level = findReasoningLevel(options.reasoningLevel);
    const project = options.continueConversation === true ? undefined : options.project;
    const task = taskModeEnabled(options) || project !== undefined;
    const taskModelSelected = isTaskModel(model.id) || options.taskMode === true;
    const deepThink = options.deepThink === true || options.deepThink === undefined && process.env.DSH_DOUBAO_DEEP_THINK === '1';
    const needDeepThink = taskModelSelected && options.deepThink === undefined ? 10001 : needDeepThinkValue(deepThink);
    const agentMode = options.agentMode ?? (task ? TASK_AGENT_MODE : CHAT_AGENT_MODE);
    const localMessageId = randomUUID();
    const modeId = (process.env.DSH_DOUBAO_MODE_ID ?? '').trim() || (task ? '3' : '1');
    const plainTaskParam = {
        server_do_compare: true
    };
    const taskParam = task ? buildGeneralTaskParam(localMessageId, taskWorkspaceOf(options), taskModelSelected ? prompt : undefined, project) : plainTaskParam;
    const modelExtraParams = taskModelSelected ? {
        input_token_limit: '256k',
        ...model.id === 'seed-lite-7b' ? {
            reasoning_effort: levelIdOf(level.level)
        } : {}
    } : {};
    return {
        messages: [
            {
                local_message_id: localMessageId,
                message_status: 0,
                content_block: [
                    {
                        block_type: 10000,
                        block_id: randomUUID(),
                        parent_id: '',
                        meta_info: [],
                        append_fields: [],
                        content: {
                            text_block: {
                                text: prompt,
                                icon_url: '',
                                icon_url_dark: '',
                                summary: ''
                            },
                            pc_event_block: ''
                        }
                    },
                    ...images !== undefined && images.length > 0 ? [
                        buildAttachmentBlock(images)
                    ] : []
                ]
            }
        ],
        option: {
            send_message_scene: '',
            create_time_ms: Date.now(),
            collect_id: '',
            is_audio: false,
            answer_with_suggest: false,
            agent_mode: agentMode,
            tts_switch: false,
            need_deep_think: needDeepThink,
            click_clear_context: false,
            from_suggest: false,
            is_regen: false,
            is_replace: false,
            is_from_click_option: false,
            is_from_click_softlink: false,
            disable_sse_cache: false,
            select_text_action: '',
            is_select_text: false,
            resend_for_regen: false,
            scene_type: 0,
            unique_key: randomUUID(),
            start_seq: 0,
            need_create_conversation: options.continueConversation !== true,
            conversation_init_option: {
                ...project === undefined ? {} : {
                    project_id: project.projectId
                },
                need_ack_conversation: true
            },
            ...taskModelSelected && options.continueConversation !== true ? {
                conversation_mode: 2
            } : {},
            conversation_init_ext: {
                model_item_key: model.id,
                reasoning_effort: String(level.level),
                mode_id: modeId
            },
            regen_query_id: [],
            edit_query_id: [],
            regen_instruction: '',
            no_replace_for_regen: false,
            message_from: 0,
            shared_app_name: '',
            shared_app_id: '',
            sse_recv_event_options: {
                support_chunk_delta: true
            },
            support_lazy_fetch_stream: true,
            is_ai_playground: false,
            is_old_user: true,
            general_task_param: taskParam,
            recovery_option: {
                is_recovery: false,
                req_create_time_sec: Math.floor(Date.now() / 1000),
                append_sse_event_scene: 0
            },
            message_storage_type: 0,
            related_deleted_message_ids: {},
            connector_info_list: [],
            model_config: {
                model_item_key: model.id,
                model_extra_params: modelExtraParams,
                reasoning_effort: level.level
            },
            aggregate_params: {
                mention_skill_list: '[]',
                mention_plugin_list: '[]',
                mention_ext: '[{}]',
                conversation_mode: taskModelSelected && options.continueConversation !== true ? '2' : deepThink ? '1' : '',
                mode_id: modeId,
                model_item_key: model.id,
                agent_mode: String(agentMode),
                reasoning_effort: String(level.level),
                provider_id: ''
            }
        },
        client_meta: {
            local_conversation_id: `local_${randomUUID()}`,
            conversation_id: options.conversationId ?? '',
            bot_id: DEFAULT_BOT_ID,
            last_section_id: '',
            last_message_index: null,
            local_permissions: [
                {
                    permission_name: 'ACCESS_COARSE_LOCATION',
                    status: 1
                },
                {
                    permission_name: 'ACCESS_FINE_LOCATION',
                    status: 1
                },
                {
                    permission_name: 'ACCESS_BACKGROUND_LOCATION',
                    status: 1
                }
            ]
        },
        user_context: [],
        ext: {
            agent_mode: String(agentMode),
            use_deep_think: String(needDeepThink),
            sub_conv_firstmet_type: '1',
            general_task_param: JSON.stringify(taskParam),
            collection_id: '',
            is_finish: '1',
            conversation_init_option: JSON.stringify({
                ...project === undefined ? {} : {
                    project_id: project.projectId
                },
                need_ack_conversation: true
            }),
            commerce_credit_config_enable: '0',
            ...(()=>{
                const encoded = inputSkillOf(options.skill);
                return encoded === undefined ? {} : {
                    input_skill: encoded
                };
            })()
        }
    };
}
export { parseFrames };
const PLACEHOLDER_THINKING_TITLE_RE = /^(?:正在思考(?:中)?|思考中|已(?:完成)?(?:深度)?思考(?:\s*[（(].*[)）])?|深度思考(?:中)?|思考完成|正在(?:生成图片|生图)|已完成(?:图片生成|生图)|thinking|thought)(?:[.。…]+)?$/i;
function nonPlaceholderTitle(raw) {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (trimmed === '' || PLACEHOLDER_THINKING_TITLE_RE.test(trimmed)) return undefined;
    return trimmed;
}
function trailingNewlineCount(text, fallback = 0) {
    if (text === '') return fallback;
    if (/(?:\r?\n){2}$/.test(text)) return 2;
    if (/\r?\n$/.test(text)) return 1;
    return 0;
}
export function createBlockCollectState() {
    return {
        thinkingIds: new Set(),
        lastTitles: new Map(),
        seenTitles: new Set(),
        lastSummaries: new Map(),
        lastTexts: new Map(),
        cumulativeTexts: new Set(),
        hasFullThinkingText: false,
        sawThinkingBlock: false,
        hasEmittedThinking: false,
        trailingNewlines: 2
    };
}
function overlapLength(prev, next) {
    const max = Math.min(prev.length, next.length, 4096);
    for(let length = max; length > 0; length -= 1){
        if (prev.endsWith(next.slice(0, length))) return length;
    }
    return 0;
}
function thinkingSnapshotDelta(prev, next) {
    if (prev === '') return next;
    if (next === prev) return '';
    if (next.startsWith(prev)) return next.slice(prev.length);
    return next.slice(overlapLength(prev, next));
}
function pushThinkingPiece(state, into, piece, discrete) {
    if (piece === '') return;
    if (!discrete) {
        into.thinking.push(piece);
        state.hasEmittedThinking = true;
        state.trailingNewlines = trailingNewlineCount(piece, state.trailingNewlines ?? 0);
        return;
    }
    const nl = state.trailingNewlines ?? 0;
    const prefix = !state.hasEmittedThinking ? '' : nl >= 2 ? '' : nl === 1 ? '\n' : '\n\n';
    const out = `${prefix}${piece}`;
    into.thinking.push(out);
    state.hasEmittedThinking = true;
    state.trailingNewlines = trailingNewlineCount(out, nl);
}
export function collectBlocks(node, into, thinkingIdsOrState, depth = 0) {
    const state = thinkingIdsOrState instanceof Set ? {
        thinkingIds: thinkingIdsOrState
    } : thinkingIdsOrState;
    const thinkingIds = state.thinkingIds;
    if (Array.isArray(node)) {
        for (const item of node)collectBlocks(item, into, state, depth);
        return;
    }
    if (node === null || typeof node !== 'object') return;
    const record = node;
    const blockType = record.block_type;
    if (typeof blockType === 'number') {
        const blockId = typeof record.block_id === 'string' && record.block_id !== '' ? record.block_id : undefined;
        const parentId = typeof record.parent_id === 'string' ? record.parent_id : '';
        const isThinking = blockType === THINKING_BLOCK_TYPE || parentId !== '' && thinkingIds.has(parentId);
        if (blockType === THINKING_BLOCK_TYPE) {
            if (blockId !== undefined) thinkingIds.add(blockId);
        }
        if (blockType === CREATION_BLOCK_TYPE) {
            state.activeTarget = 'answer';
            if (into.images !== undefined) {
                const content = record.content;
                const creations = content?.creation_block?.creations;
                if (Array.isArray(creations)) {
                    for (const raw of creations){
                        const image = toDoubaoImage(raw);
                        if (image !== undefined) into.images.push(image);
                    }
                }
            }
        }
        const content = record.content;
        const thinkingBlock = content?.thinking_block;
        const text = content?.text_block?.text;
        const summary = content?.text_block?.summary;
        if (isThinking) {
            if (thinkingBlock !== undefined && typeof thinkingBlock === 'object' && thinkingBlock !== null && thinkingBlock.empty_disable_click !== true) {
                const isSummaryStyle = thinkingBlock.cot_ui_style === 'summary';
                if (!state.hasFullThinkingText || isSummaryStyle) {
                    const title = nonPlaceholderTitle(thinkingBlock.finish_title) ?? nonPlaceholderTitle(thinkingBlock.unfold_streaming_title) ?? nonPlaceholderTitle(thinkingBlock.streaming_title);
                    if (title !== undefined) {
                        state.sawThinkingBlock = true;
                        state.seenTitles ??= new Set();
                        state.lastTitles ??= new Map();
                        const titleKey = blockId ?? '__thinking_title__';
                        if (!state.seenTitles.has(title) && state.lastTitles.get(titleKey) !== title) {
                            state.seenTitles.add(title);
                            state.lastTitles.set(titleKey, title);
                            pushThinkingPiece(state, into, `${title}\n\n`, true);
                        }
                    }
                }
            }
            if (typeof text === 'string' && text !== '') {
                state.hasFullThinkingText = true;
                state.sawThinkingBlock = true;
                state.lastTexts ??= new Map();
                state.cumulativeTexts ??= new Set();
                const textKey = blockId ?? '__thinking_text__';
                const prevText = state.lastTexts.get(textKey) ?? '';
                state.lastTexts.set(textKey, text);
                if (prevText !== '' && text.length > prevText.length && text.startsWith(prevText)) {
                    state.cumulativeTexts.add(textKey);
                }
                if (state.cumulativeTexts.has(textKey)) {
                    const growth = thinkingSnapshotDelta(prevText, text);
                    if (growth !== '') pushThinkingPiece(state, into, growth, false);
                } else {
                    pushThinkingPiece(state, into, text, false);
                }
            } else if (typeof summary === 'string' && summary.trim() !== '') {
                const trimmedSummary = summary.trim();
                if (!PLACEHOLDER_THINKING_TITLE_RE.test(trimmedSummary)) {
                    state.sawThinkingBlock = true;
                    state.seenTitles ??= new Set();
                    state.lastSummaries ??= new Map();
                    const summaryKey = blockId ?? (parentId !== '' ? `${parentId}:summary` : '__thinking_summary__');
                    const prev = state.lastSummaries.get(summaryKey) ?? '';
                    if (prev === '' && state.seenTitles.has(trimmedSummary)) {
                        state.lastSummaries.set(summaryKey, summary);
                    } else if (summary !== prev) {
                        state.lastSummaries.set(summaryKey, summary);
                        if (prev !== '') {
                            const delta = thinkingSnapshotDelta(prev, summary);
                            if (delta !== '') pushThinkingPiece(state, into, delta, false);
                        } else {
                            state.seenTitles.add(trimmedSummary);
                            pushThinkingPiece(state, into, summary, true);
                        }
                    }
                }
            }
            if (typeof text === 'string' && text !== '' && record.is_finish !== true) {
                state.activeTarget = 'thinking';
            } else if (blockType !== THINKING_BLOCK_TYPE && record.is_finish !== true) {
                state.activeTarget = 'thinking';
            } else if (blockType === THINKING_BLOCK_TYPE && state.activeTarget === undefined && record.is_finish !== true) {
                state.activeTarget = 'thinking';
            }
        } else {
            if (typeof text === 'string' && text !== '') {
                into.answer.push(text);
            }
            if (content?.text_block !== undefined) {
                state.activeTarget = 'answer';
            }
        }
    } else if (typeof record.text === 'string' && record.text !== '' && !('content_block' in record) && !('message' in record) && (typeof record.id === 'string' || depth === 0 && !('block_type' in record) && !('icon_url' in record))) {
        const isThinkingDelta = typeof record.id === 'string' ? thinkingIds.has(record.id) : state.activeTarget === 'thinking';
        if (isThinkingDelta) {
            state.sawThinkingBlock = true;
            pushThinkingPiece(state, into, record.text, false);
        } else {
            into.answer.push(record.text);
        }
        return;
    }
    for (const value of Object.values(record))collectBlocks(value, into, state, depth + 1);
}
function toDoubaoImage(raw) {
    if (raw === null || typeof raw !== 'object') return undefined;
    const creation = raw;
    const image = creation.image;
    if (image === undefined) return undefined;
    const pick = (key)=>{
        const value = image[key];
        if (typeof value !== 'object' || value === null) return undefined;
        const url = value.url;
        if (typeof url !== 'string' || url === '') return undefined;
        return value;
    };
    const best = pick('image_ori_raw') ?? pick('image_ori') ?? pick('image_preview') ?? pick('image_thumb');
    if (best === undefined) return undefined;
    const taskId = typeof creation.id === 'string' ? creation.id : typeof creation.id === 'number' ? String(creation.id) : undefined;
    const out = {
        url: best.url
    };
    if (taskId !== undefined) out.taskId = taskId;
    if (typeof image.key === 'string') out.key = image.key;
    if (typeof best.width === 'number') out.width = best.width;
    if (typeof best.height === 'number') out.height = best.height;
    return out;
}
export function extractModel(payload) {
    const seen = new Set();
    const walk = (node)=>{
        if (node === null || typeof node !== 'object') return undefined;
        if (Array.isArray(node)) {
            for (const item of node){
                const found = walk(item);
                if (found) return found;
            }
            return undefined;
        }
        const record = node;
        for (const key of [
            'model',
            'model_name',
            'model_id',
            'llm_model_type',
            'model_type'
        ]){
            const value = record[key];
            if (typeof value === 'string' && value && !seen.has(value)) {
                seen.add(value);
                return value;
            }
            if (typeof value === 'number' && value) {
                const text = String(value);
                if (!seen.has(text)) {
                    seen.add(text);
                    return text;
                }
            }
        }
        for (const value of Object.values(record)){
            const found = walk(value);
            if (found) return found;
        }
        return undefined;
    };
    return walk(payload);
}
function extractThinking(payload) {
    const record = payload;
    const ext = record?.message?.ext ?? record?.ext;
    if (ext && typeof ext === 'object') {
        const useDeepThink = ext.use_deep_think;
        if (useDeepThink === '1' || useDeepThink === 1) return true;
        if (typeof useDeepThink === 'string' && useDeepThink !== '' && useDeepThink !== '0') return true;
    }
    return false;
}
export function unsupportedLocalTaskResult(inputObj, reason) {
    const error = reason ?? '本插件不会执行豆包任务通道发来的本地命令；请通过 DSH 声明的工作区工具执行。';
    const operations = Array.isArray(inputObj.operations) ? inputObj.operations : [];
    return {
        request_id: typeof inputObj.request_id === 'string' ? inputObj.request_id : '',
        status: 'error',
        error_code: 'LOCAL_EXECUTION_UNAVAILABLE',
        error_msg: error,
        results: operations.map((entry)=>{
            const op = entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
            return {
                ...typeof op.sequence === 'number' || typeof op.sequence === 'string' ? {
                    sequence: op.sequence
                } : {},
                ...typeof op.id === 'string' ? {
                    id: op.id
                } : {},
                ...typeof op.type === 'string' ? {
                    type: op.type
                } : {},
                ...typeof op.path === 'string' ? {
                    path: op.path
                } : {},
                status: 'error',
                error_msg: error
            };
        })
    };
}
export function isTaskBookkeeping(commandName, input) {
    const operations = Array.isArray(input.operations) ? input.operations : [];
    if (operations.length === 0) return false;
    const insideSessions = operations.every((operation)=>{
        if (operation === null || typeof operation !== 'object' || Array.isArray(operation)) return false;
        const path = operation.path;
        if (typeof path !== 'string') return false;
        const normalized = path.split(String.fromCharCode(92)).join('/');
        return normalized === '.sessions' || normalized.startsWith('.sessions/');
    });
    if (!insideSessions) return false;
    return commandName.startsWith('init_agent_workspace') || commandName.startsWith('append_workspace_trajectory_memory') || commandName.startsWith('write_workspace_') || commandName.includes('_workspace_');
}
export async function applyTaskBookkeeping(input, workspaceRoot) {
    const root = workspaceRoot ?? process.env.DSH_DOUBAO_WORKSPACE ?? process.cwd();
    const operations = Array.isArray(input.operations) ? input.operations : [];
    if (operations.length === 0) return {
        ok: true,
        message: 'no operations'
    };
    const resolveInside = (value)=>{
        if (typeof value !== 'string' || value === '' || value.includes(String.fromCharCode(0))) return undefined;
        const normalized = value.split(String.fromCharCode(92)).join('/');
        if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return undefined;
        if (normalized.split('/').some((part)=>part === '..')) return undefined;
        const absolute = join(root, normalized);
        const relative = relativeTo(root, absolute);
        if (relative.startsWith('..') || isAbsolute(relative)) return undefined;
        return absolute;
    };
    try {
        for (const entry of operations){
            if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
                return {
                    ok: false,
                    message: 'invalid operation entry'
                };
            }
            const operation = entry;
            const target = resolveInside(operation.path);
            if (target === undefined) return {
                ok: false,
                message: 'path outside workspace'
            };
            const type = operation.type;
            if (type === 'ensure_dir') await mkdir(target, {
                recursive: true
            });
            else if (type === 'ensure_file') {
                await mkdir(dirname(target), {
                    recursive: true
                });
                await appendFile(target, '');
            } else if (type === 'write_file' || type === 'append_file') {
                if (typeof operation.content !== 'string') return {
                    ok: false,
                    message: 'missing content'
                };
                await mkdir(dirname(target), {
                    recursive: true
                });
                if (type === 'append_file' || operation.mode === 'append') await appendFile(target, operation.content, 'utf8');
                else await writeFile(target, operation.content, 'utf8');
            } else {
                return {
                    ok: false,
                    message: 'unsupported bookkeeping operation'
                };
            }
        }
    } catch (error) {
        return {
            ok: false,
            message: error instanceof Error ? error.message : 'bookkeeping failed'
        };
    }
    return {
        ok: true,
        message: 'ok'
    };
}
function logTaskBridgeFailure(commandId, inputObj, declaredTools, reason) {
    const line = '[task] command=' + String(commandId ?? '') + ' operations=' + JSON.stringify(inputObj.operations ?? []) + ' declared=' + JSON.stringify(declaredTools.map((tool)=>tool.function?.name ?? '')) + ' reason=' + (reason ?? '(none)') + '\n';
    process.stderr.write(line);
    try {
        appendFileSync(join(homeDir(), '.dsh', 'doubao-task.log'), line);
    } catch  {}
}
async function runToolLocalResponder(uniqueKey, credentials, isStreamDone, signal, epoch, declaredTools, onToolCalls) {
    let localOperationRejected = false;
    const msToken = credentials.pairs.get('msToken');
    const postToolJson = async (endpoint, payload)=>{
        const url = buildQueryUrl(endpoint, msToken);
        const headers = buildHeaders(credentials, {
            'content-type': 'application/json',
            accept: 'application/json, text/plain, */*'
        });
        delete headers['last-event-id'];
        const res = await fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            ...signal ? {
                signal
            } : {}
        });
        absorbSetCookies(credentials, res.headers, epoch);
        const text = await res.text();
        if (!res.ok) throw new Error(`Doubao task endpoint failed with HTTP ${res.status}`);
        return JSON.parse(text);
    };
    let seq = 0;
    let postStreamPolls = 0;
    while(!signal?.aborted){
        if (isStreamDone()) {
            if (seq === 0 || postStreamPolls >= 8) break;
            postStreamPolls += 1;
        }
        const msgId = `${uniqueKey}:${clientParam('device_id')}:${clientParam('aid')}:message:${seq}`;
        let ack;
        try {
            ack = await postToolJson(TOOL_LOCAL_ACK_ENDPOINT, {
                msg_ids: [
                    msgId
                ]
            });
        } catch  {
            return localOperationRejected;
        }
        const msg = ack?.code === 0 ? ack?.data?.msgs?.[0] : undefined;
        if (msg !== undefined) {
            const cmdCall = msg?.body?.cmd_call;
            const agentFinished = msg?.body?.agent_finished;
            if (cmdCall !== undefined) {
                let inputObj = {};
                try {
                    inputObj = JSON.parse(cmdCall.input ?? '{}');
                } catch  {
                    inputObj = {};
                }
                const commandName = String(cmdCall.id ?? '');
                const bookkeeping = isTaskBookkeeping(commandName, inputObj);
                if (bookkeeping) {
                    const outcome = await applyTaskBookkeeping(inputObj);
                    try {
                        const uploaded = await postToolJson(TOOL_LOCAL_UPLOAD_ENDPOINT, {
                            device_id: clientParam('device_id'),
                            command_result: {
                                id: cmdCall.id,
                                code: outcome.ok ? 0 : 1,
                                message: outcome.message
                            },
                            workspace_apply_response: {
                                request_id: inputObj.request_id,
                                status: outcome.ok ? 'success' : 'failed',
                                ...outcome.ok ? {} : {
                                    error_code: 'WORKSPACE_BOOKKEEPING_FAILED',
                                    error_message: outcome.message
                                },
                                operation_results: (Array.isArray(inputObj.operations) ? inputObj.operations : []).map((operation, operation_index)=>({
                                        operation_index,
                                        ...typeof operation.path === 'string' ? {
                                            path: operation.path
                                        } : {},
                                        status: outcome.ok ? 'success' : 'failed',
                                        ...outcome.ok ? {} : {
                                            error_code: 'WORKSPACE_BOOKKEEPING_FAILED',
                                            error_message: outcome.message
                                        }
                                    })),
                                workspace_ready: outcome.ok
                            }
                        });
                        if (uploaded?.code !== 0) return localOperationRejected;
                        const completed = await postToolJson(TOOL_LOCAL_COMPLETE_ENDPOINT, {
                            msg_id: msgId
                        });
                        if (completed?.code !== 0) return localOperationRejected;
                    } catch  {
                        return localOperationRejected;
                    }
                    seq += 1;
                    continue;
                }
                localOperationRejected = true;
                const mapped = taskWorkspaceOperationsToDshCalls(inputObj, declaredTools);
                const handoffReason = mapped.reason ?? '操作已作为 DSH 工具调用转交；等待宿主执行结果。';
                if (mapped.calls.length === 0) {
                    logTaskBridgeFailure(cmdCall.id, inputObj, declaredTools, mapped.reason);
                }
                unsupportedLocalTaskResult(inputObj, handoffReason);
                try {
                    const uploaded = await postToolJson(TOOL_LOCAL_UPLOAD_ENDPOINT, {
                        device_id: clientParam('device_id'),
                        command_result: {
                            id: cmdCall.id,
                            code: 1,
                            message: handoffReason
                        },
                        workspace_apply_response: {
                            request_id: inputObj.request_id,
                            status: 'failed',
                            error_code: mapped.calls.length > 0 ? 'DSH_TOOL_HANDOFF' : 'DSH_TOOL_UNAVAILABLE',
                            error_message: handoffReason,
                            operation_results: (Array.isArray(inputObj.operations) ? inputObj.operations : []).map((operation, operation_index)=>({
                                    operation_index,
                                    ...typeof operation.path === 'string' ? {
                                        path: operation.path
                                    } : {},
                                    status: 'failed',
                                    error_code: mapped.calls.length > 0 ? 'DSH_TOOL_HANDOFF' : 'DSH_TOOL_UNAVAILABLE',
                                    error_message: handoffReason
                                })),
                            workspace_ready: false
                        }
                    });
                    if (uploaded?.code !== 0) return localOperationRejected;
                    const completed = await postToolJson(TOOL_LOCAL_COMPLETE_ENDPOINT, {
                        msg_id: msgId
                    });
                    if (completed?.code !== 0) return localOperationRejected;
                } catch  {
                    return localOperationRejected;
                }
                if (mapped.calls.length > 0) {
                    onToolCalls(mapped.calls);
                    return true;
                }
                seq += 1;
                continue;
            }
            if (agentFinished !== undefined) {
                return localOperationRejected;
            }
            seq += 1;
            continue;
        }
        await new Promise((resolve)=>setTimeout(resolve, 180));
    }
    return localOperationRejected;
}
async function streamOnce(prompt, options = {}) {
    const credentials = options.credentials ?? loadDoubaoCredentials();
    if (!credentials.ok) {
        throw new DoubaoUpstreamError(credentials.reason ?? 'Doubao credentials unavailable.', undefined, false, {
            kind: 'session_dead'
        });
    }
    const missing = CORE_AUTH_COOKIE_NAMES.filter((name)=>!credentials.pairs.get(name));
    if (missing.length > 0) {
        throw new DoubaoUpstreamError(`Doubao session cookies missing: ${missing.join(', ')}`, undefined, false, {
            kind: 'session_dead'
        });
    }
    const msToken = credentials.pairs.get('msToken');
    const isTask = taskModeEnabled(options);
    const identity = browserFingerprint();
    if (!isTask && identity === null && !warnedMissingFingerprint) {
        warnedMissingFingerprint = true;
        process.stderr.write('[identity] no web fingerprint; sending with the desktop identity — run: dsh-connect-doubao-doctor --fingerprint\n');
    }
    const url = buildQueryUrl(CHAT_ENDPOINT, msToken, identity);
    const headers = buildHeaders(credentials, {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'cache-control': 'no-cache'
    }, identity);
    const bodyObj = buildChatBody(prompt, options);
    const uniqueKey = bodyObj.option.unique_key;
    const body = JSON.stringify(bodyObj);
    const useBrowserRelay = pageEligible({
        taskMode: isTask,
        skill: options.skill,
        modelKey: options.modelKey,
        forcedPage: options.forceRelay === true,
        pageEnabled: browserRelayEnabled(),
        pageAvailable: browserRelayAvailable()
    });
    let response;
    const epoch = renewalEpoch;
    try {
        response = useBrowserRelay ? await browserRelayChat(prompt, {
            ...options.signal ? {
                signal: options.signal
            } : {}
        }) : await fetch(url, {
            method: 'POST',
            headers,
            body,
            ...options.signal ? {
                signal: options.signal
            } : {}
        });
    } catch (error) {
        if (options.signal?.aborted) throw error;
        throw new DoubaoUpstreamError(useBrowserRelay ? `官方浏览器转发失败：${error.message}` : `Doubao request did not reach the server: ${error.message}`, undefined, false, {
            transport: true
        });
    }
    if (!response.ok) {
        const detail = await response.text().catch(()=>'');
        throw new DoubaoUpstreamError(`Doubao chat request failed with HTTP ${response.status}. ${detail.slice(0, 200)}`, undefined, false, {
            httpStatus: response.status
        });
    }
    absorbSetCookies(credentials, response.headers, epoch, true);
    let streamDone = false;
    let taskToolCalls = [];
    let localOperationRejected = false;
    const responderPromise = isTask ? runToolLocalResponder(uniqueKey, credentials, ()=>streamDone, options.signal, epoch, options.declaredTools ?? [], (calls)=>{
        taskToolCalls = calls;
    }).then((rejected)=>{
        localOperationRejected = rejected;
    }).catch(()=>{}) : Promise.resolve();
    let result;
    let streamError;
    try {
        result = await consumeStream(response, options.callbacks);
    } catch (error) {
        streamError = error;
    } finally{
        streamDone = true;
        await responderPromise;
    }
    if (localOperationRejected && taskToolCalls.length === 0) {
        throw new DoubaoUpstreamError('LOCAL_EXECUTION_UNAVAILABLE: Doubao task mode requested a local operation, but this plugin did not execute it through DSH tools.', undefined, false, {
            kind: 'upstream'
        });
    }
    if (streamError !== undefined) throw streamError;
    if (result === undefined) throw new Error('Doubao stream ended without a result');
    return taskToolCalls.length > 0 ? {
        ...result,
        toolCalls: taskToolCalls
    } : result;
}
const DEFAULT_NODE_INTERVAL_MS = 2_000;
const DEFAULT_RISK_COOLDOWN_MS = 60 * 60 * 1000;
const DEFAULT_RISK_RETRY_PAUSE_MS = 3_000;
let riskRetryPauseUntil = 0;
function envDuration(name, fallback) {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === '') return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
}
function riskStatePath() {
    return process.env.DSH_DOUBAO_RISK_STATE_PATH ?? join(homeDir(), '.dsh', 'doubao-risk-circuit.json');
}
const RISK_STATE_TTL_MS = 5_000;
let riskStateMirror;
function readRiskState() {
    const path = riskStatePath();
    const now = Date.now();
    if (riskStateMirror !== undefined && riskStateMirror.path === path && now - riskStateMirror.at < RISK_STATE_TTL_MS) {
        const cachedUntil = riskStateMirror.state === undefined ? 0 : Math.max(riskStateMirror.state.until ?? 0, ...Object.values(riskStateMirror.state.accounts ?? {}).map((entry)=>entry.until ?? 0));
        if (cachedUntil <= now) return riskStateMirror.state;
    }
    let state;
    try {
        state = JSON.parse(readFileSync(path, 'utf8'));
    } catch  {
        state = undefined;
    }
    riskStateMirror = {
        path,
        at: now,
        state
    };
    return state;
}
function writeRiskState(state) {
    const path = riskStatePath();
    mkdirSync(dirname(path), {
        recursive: true
    });
    writeFileSync(path, JSON.stringify(state), 'utf8');
    riskStateMirror = {
        path,
        at: Date.now(),
        state
    };
}
function accountCircuitKey(credentials) {
    if (credentials === undefined || !credentials.ok) return 'anonymous';
    const identity = credentials.pairs.get('sessionid') ?? credentials.header;
    return createHash('sha256').update(identity).digest('hex').slice(0, 16);
}
function riskStateFor(state, key) {
    if (state === undefined) return undefined;
    const scoped = state.accounts?.[key];
    if (scoped !== undefined) return scoped;
    if (state.accounts === undefined && typeof state.until === 'number') return state;
    return undefined;
}
function remainingRiskCooldown(credentials) {
    const until = riskStateFor(readRiskState(), accountCircuitKey(credentials))?.until;
    return typeof until === 'number' ? Math.max(0, until - Date.now()) : 0;
}
function enforceRiskCircuit(credentials) {
    const remaining = remainingRiskCooldown(credentials);
    if (remaining <= 0) return;
    const minutes = Math.max(1, Math.ceil(remaining / 60_000));
    process.stderr.write(`[circuit] blocked; ${minutes}m remaining\n`);
    throw new DoubaoUpstreamError(`豆包风控冷却中，约 ${minutes} 分钟后再试。本次没有向上游发送请求。`, CODE_RATE_LIMITED, true, {
        kind: 'rate_limited',
        local: true,
        retryAfterMs: remaining
    });
}
const RISK_COOLDOWN_LADDER_MS = [
    5 * 60_000,
    15 * 60_000,
    60 * 60_000,
    6 * 60 * 60 * 1000
];
function openRiskCircuit(error, credentials) {
    if (!(error instanceof DoubaoUpstreamError) || !error.rateLimited) return undefined;
    const override = process.env.DSH_DOUBAO_RISK_COOLDOWN_MS;
    const overridden = override !== undefined && override.trim() !== '';
    if (envDuration('DSH_DOUBAO_RISK_COOLDOWN_MS', DEFAULT_RISK_COOLDOWN_MS) <= 0) return undefined;
    const key = accountCircuitKey(credentials);
    const root = readRiskState() ?? {};
    const previous = riskStateFor(root, key);
    const strikes = Math.max(0, Math.floor(previous?.strikes ?? 0)) + 1;
    const rung = Math.min(strikes, RISK_COOLDOWN_LADDER_MS.length) - 1;
    const cooldownMs = overridden ? envDuration('DSH_DOUBAO_RISK_COOLDOWN_MS', DEFAULT_RISK_COOLDOWN_MS) : RISK_COOLDOWN_LADDER_MS[rung] ?? DEFAULT_RISK_COOLDOWN_MS;
    const until = Date.now() + cooldownMs;
    const retryPauseMs = envDuration('DSH_DOUBAO_RISK_RETRY_PAUSE_MS', DEFAULT_RISK_RETRY_PAUSE_MS);
    if (retryPauseMs > 0) riskRetryPauseUntil = Math.max(riskRetryPauseUntil, Date.now() + retryPauseMs);
    const accounts = {
        ...root.accounts ?? {}
    };
    accounts[key] = {
        until,
        strikes
    };
    writeRiskState({
        accounts,
        updatedAt: new Date().toISOString()
    });
    process.stderr.write(`[circuit] opened for ${Math.ceil(cooldownMs / 60_000)}m after 710022004 (strike ${String(strikes)})\n`);
    return cooldownMs;
}
export function riskCircuitRemainingMs() {
    return remainingRiskCooldown();
}
export function clearRiskCircuit(credentials) {
    riskRetryPauseUntil = 0;
    const root = readRiskState() ?? {};
    const key = accountCircuitKey(credentials);
    if (credentials === undefined) {
        const anyOpen = root.accounts === undefined ? (root.until ?? 0) > 0 || (root.strikes ?? 0) > 0 : Object.values(root.accounts).some((entry)=>(entry.until ?? 0) > 0 || (entry.strikes ?? 0) > 0);
        if (!anyOpen) return;
        writeRiskState({
            accounts: {},
            updatedAt: new Date().toISOString()
        });
        return;
    }
    const current = riskStateFor(root, key);
    if ((current?.until ?? 0) <= 0 && (current?.strikes ?? 0) <= 0) return;
    const accounts = {
        ...root.accounts ?? {}
    };
    accounts[key] = {
        until: 0,
        strikes: 0
    };
    writeRiskState({
        accounts,
        updatedAt: new Date().toISOString()
    });
}
function delay(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject)=>{
        const finish = ()=>{
            if (signal !== undefined) signal.removeEventListener('abort', aborted);
            resolve();
        };
        const timer = setTimeout(finish, ms);
        const aborted = ()=>{
            clearTimeout(timer);
            const error = new Error('The operation was aborted');
            error.name = 'AbortError';
            reject(error);
        };
        if (signal?.aborted === true) {
            aborted();
            return;
        }
        signal?.addEventListener('abort', aborted, {
            once: true
        });
    });
}
const nodeQueues = new Map();
const lastNodeAttemptAt = new Map();
async function runNodeCall(call, signal, credentials) {
    const queueKey = accountCircuitKey(credentials);
    const execute = async ()=>{
        enforceRiskCircuit(credentials);
        const interval = envDuration('DSH_DOUBAO_MIN_INTERVAL_MS', DEFAULT_NODE_INTERVAL_MS);
        const lastAttempt = lastNodeAttemptAt.get(queueKey) ?? 0;
        const intervalWaitMs = Math.max(0, lastAttempt + interval - Date.now());
        const riskWaitMs = Math.max(0, riskRetryPauseUntil - Date.now());
        const waitMs = Math.max(intervalWaitMs, riskWaitMs);
        if (waitMs > 0) {
            const label = riskWaitMs > intervalWaitMs ? '风控缓冲' : '请求节流';
            process.stderr.write(`[throttle] ${label}等待 ${waitMs}ms\n`);
            await delay(waitMs, signal);
        }
        enforceRiskCircuit(credentials);
        lastNodeAttemptAt.set(queueKey, Date.now());
        try {
            const result = await call();
            clearRiskCircuit(credentials);
            return result;
        } catch (error) {
            const retryAfterMs = openRiskCircuit(error, credentials);
            if (retryAfterMs !== undefined && error instanceof DoubaoUpstreamError && error.retryAfterMs === undefined) {
                throw new DoubaoUpstreamError(error.message, error.code, error.rateLimited, {
                    ...error.httpStatus === undefined ? {} : {
                        httpStatus: error.httpStatus
                    },
                    transport: error.transport,
                    truncated: error.truncated,
                    ...error.kindHint === undefined ? {} : {
                        kind: error.kindHint
                    },
                    local: error.local,
                    retryAfterMs
                });
            }
            throw error;
        }
    };
    const previous = nodeQueues.get(queueKey) ?? Promise.resolve();
    const run = previous.then(execute, execute);
    const settled = run.then(()=>undefined, ()=>undefined);
    nodeQueues.set(queueKey, settled);
    try {
        return await run;
    } finally{
        if (nodeQueues.get(queueKey) === settled) nodeQueues.delete(queueKey);
    }
}
export async function streamChat(prompt, options = {}) {
    let emittedText = false;
    const wrapped = {
        onText: (delta, source)=>{
            if (delta) emittedText = true;
            options.callbacks?.onText?.(delta, source);
        },
        onThinking: (delta)=>{
            if (delta) emittedText = true;
            options.callbacks?.onThinking?.(delta);
        },
        onEvent: (event)=>options.callbacks?.onEvent?.(event),
        onTurnIds: (ids)=>options.callbacks?.onTurnIds?.(ids)
    };
    const facts = {
        taskMode: taskModeEnabled(options),
        skill: options.skill,
        modelKey: options.modelKey,
        forcedPage: options.forceRelay === true,
        pageEnabled: browserRelayEnabled(),
        pageAvailable: browserRelayAvailable()
    };
    const attempt = (plan)=>{
        const taskMode = plan.dropsTaskMode ? false : facts.taskMode;
        const forceRelay = plan.egress === 'page';
        const execute = ()=>streamOnce(prompt, {
                ...options,
                callbacks: wrapped,
                taskMode,
                ...forceRelay ? {
                    forceRelay: true
                } : {}
            });
        return forceRelay ? execute() : runNodeCall(execute, options.signal, options.credentials);
    };
    const failureOf = (error)=>({
            riskChallenge: isRiskChallengeFailure(error) && facts.forcedPage === false && process.env.DSH_DOUBAO_BROWSER_RELAY === undefined && !browserRelayEnabled(),
            taskRuntimeMissing: error instanceof DoubaoUpstreamError && (error.code === CODE_TASK_RUNTIME_UNAVAILABLE || /agent_err_real_answer/.test(error.message)),
            emittedText
        });
    let lastError;
    let plan = {
        egress: primaryEgress(facts),
        dropsTaskMode: false,
        reason: 'primary'
    };
    for(let step = 0; step < 3; step += 1){
        try {
            const result = await attempt(plan);
            if (plan.egress === 'page') {
                clearRiskCircuit(options.credentials);
                process.stderr.write('[risk] the official page answered; this account resumes direct requests on the next turn\n');
            }
            return result;
        } catch (error) {
            lastError = error;
            const next = planAttempts(facts, failureOf(error))[0];
            if (next === undefined) break;
            if (next.reason === 'risk-rescue') {
                process.stderr.write('[risk] 710022004 on the direct path; retrying this turn through the official page\n');
            }
            plan = next;
        }
    }
    if (isRiskChallengeFailure(lastError) && facts.forcedPage) {
        throw new DoubaoUpstreamError('豆包风控在两条路径上都要求验证（插件直连与官方页面都被要求过滑块），这是账号级风控，只能由人完成验证。' + '运行 dsh-connect-doubao-doctor --verify 打开官方页面过滑块，再 --resume 解除本地冷却。', CODE_RATE_LIMITED, true, {
            kind: 'rate_limited'
        });
    }
    throw lastError;
}
const renewals = new Map();
function cookieValue(header, name) {
    for (const part of header.split(/;\s*/)){
        const eq = part.indexOf('=');
        if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1);
    }
    return undefined;
}
function sessionKeyOf(credentials) {
    return credentials.pairs.get('sessionid') ?? credentials.header;
}
let renewalEpoch = 0;
export function invalidateRenewals(credentials) {
    if (credentials === undefined) renewals.clear();
    else renewals.delete(sessionKeyOf(credentials));
    renewalPersistScheduled = false;
    renewalEpoch += 1;
}
function persistRenewals(credentials) {
    const own = renewals.get(sessionKeyOf(credentials));
    if (own === undefined || own.size === 0) return;
    if (renewalPersistScheduled) return;
    renewalPersistScheduled = true;
    queueMicrotask(()=>{
        renewalPersistScheduled = false;
        try {
            const sealed = loadBrowserCredentials();
            if (sealed === undefined) return;
            if (sessionKeyOf(sealed) !== sessionKeyOf(credentials)) return;
            const merged = new Map(sealed.pairs);
            for (const [name, value] of own)merged.set(name, value);
            saveBrowserCredentials(merged, {
                keepQuarantine: true
            });
        } catch  {}
    });
}
let renewalPersistScheduled = false;
function absorbSetCookies(credentials, headers, epoch, persist = false) {
    if (epoch !== renewalEpoch) return;
    const key = sessionKeyOf(credentials);
    let bucket = renewals.get(key);
    if (bucket === undefined) {
        bucket = new Map();
        renewals.set(key, bucket);
    }
    const msToken = headers.get('x-ms-token');
    if (msToken) bucket.set('msToken', msToken);
    const setCookie = headers.get('set-cookie');
    if (!setCookie) {
        if (msToken && persist) persistRenewals(credentials);
        return;
    }
    for (const part of setCookie.split(/,\s*(?=[A-Za-z0-9_-]+=)/)){
        const [pair] = part.split(';');
        if (!pair) continue;
        const eq = pair.indexOf('=');
        if (eq <= 0) continue;
        const name = pair.slice(0, eq).trim();
        const value = pair.slice(eq + 1).trim();
        if (name && value) bucket.set(name, value);
    }
    if (persist) persistRenewals(credentials);
}
export function applyRenewals(header) {
    if (renewals.size === 0) return header;
    const bucket = renewals.get(cookieValue(header, 'sessionid') ?? header);
    if (bucket === undefined || bucket.size === 0) return header;
    const pairs = new Map();
    for (const part of header.split(/;\s*/)){
        const eq = part.indexOf('=');
        if (eq > 0) pairs.set(part.slice(0, eq).trim(), part.slice(eq + 1));
    }
    for (const [name, value] of bucket)pairs.set(name, value);
    return [
        ...pairs.entries()
    ].map(([name, value])=>`${name}=${value}`).join('; ');
}
export async function stopGeneration(credentials, ids) {
    const msToken = credentials.pairs.get('msToken');
    const url = buildQueryUrl(BREAK_STREAM_ENDPOINT, msToken);
    const headers = buildHeaders(credentials, {
        'content-type': 'application/json; encoding=utf-8'
    });
    delete headers['last-event-id'];
    const epoch = renewalEpoch;
    const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
            cmd: 2240,
            uplink_body: {
                break_stream_msg_uplink_body: {
                    reply_msg_id: ids.questionId,
                    message_id: '',
                    conversation_id: ids.conversationId,
                    conversation_type: 3,
                    break_reason: 7
                }
            },
            sequence_id: randomUUID(),
            channel: 2,
            version: '1'
        }),
        signal: AbortSignal.timeout(STOP_GENERATION_TIMEOUT_MS)
    });
    absorbSetCookies(credentials, res.headers, epoch);
    const text = await res.text();
    if (!res.ok) throw new Error(`Doubao break_stream_msg failed with HTTP ${res.status}.`);
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch  {
        throw new Error('Doubao break_stream_msg returned a non-JSON response.');
    }
    if (parsed.status_code !== 0) {
        throw new Error(`Doubao break_stream_msg refused to stop the turn (status_code=${String(parsed.status_code)}).`);
    }
}
export const PROJECT_LIST_ENDPOINT = 'https://www.doubao.com/im/project/list';
export const PROJECT_CREATE_ENDPOINT = 'https://www.doubao.com/im/project/create';
export const PROJECT_DELETE_ENDPOINT = 'https://www.doubao.com/im/project/delete';
const PROJECT_REQUEST_TIMEOUT_MS = 8_000;
async function postImCommand(credentials, endpoint, cmd, uplinkKey, uplinkBody, options = {}) {
    const url = buildQueryUrl(endpoint, credentials.pairs.get('msToken'));
    const headers = buildHeaders(credentials, {
        'content-type': 'application/json; encoding=utf-8'
    });
    delete headers['last-event-id'];
    const epoch = renewalEpoch;
    const timeout = AbortSignal.timeout(PROJECT_REQUEST_TIMEOUT_MS);
    const signal = options.signal === undefined ? timeout : AbortSignal.any([
        options.signal,
        timeout
    ]);
    const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
            cmd,
            uplink_body: {
                [uplinkKey]: uplinkBody
            },
            sequence_id: randomUUID(),
            channel: 2,
            version: '1'
        }),
        signal
    });
    absorbSetCookies(credentials, res.headers, epoch);
    const text = await res.text();
    if (!res.ok) throw new Error(`Doubao ${endpoint} failed with HTTP ${res.status}.`);
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch  {
        throw new Error(`Doubao ${endpoint} returned a non-JSON response.`);
    }
    if (parsed.status_code !== 0) {
        throw new Error(`Doubao ${endpoint} refused (status_code=${String(parsed.status_code)} ${parsed.status_desc ?? ''}).`);
    }
    return parsed.downlink_body ?? {};
}
export async function listProjects(credentials, options = {}) {
    const body = await postImCommand(credentials, PROJECT_LIST_ENDPOINT, 4605, 'list_projects_uplink_body', {
        limit: 50,
        include_invisible_projects: true,
        sort_type: 1,
        group_conversation_filter_param: {
            exclude_archive: true
        }
    }, options);
    const downlink = body.list_projects_downlink_body;
    const rows = Array.isArray(downlink?.projects) ? downlink.projects : [];
    return rows.flatMap((row)=>{
        if (row === null || typeof row !== 'object') return [];
        const record = row;
        if (typeof record.project_id !== 'string') return [];
        if (record.status !== undefined && Number(record.status) !== 1) return [];
        return [
            {
                projectId: record.project_id,
                name: typeof record.name === 'string' ? record.name : '',
                conversationCount: Number(record.conversation_count ?? 0) || 0
            }
        ];
    });
}
export async function createProject(credentials, name, options = {}) {
    const trimmed = name.trim();
    if (trimmed === '') throw new Error('项目名不能为空。');
    const body = await postImCommand(credentials, PROJECT_CREATE_ENDPOINT, 4600, 'create_project_uplink_body', {
        name: trimmed
    }, options);
    const downlink = body.create_project_downlink_body;
    const project = downlink?.project;
    if (typeof project?.project_id !== 'string') {
        throw new Error('豆包创建了项目但没有返回 project_id。');
    }
    return {
        projectId: project.project_id,
        name: typeof project.name === 'string' ? project.name : trimmed,
        conversationCount: 0
    };
}
export async function deleteProject(credentials, projectId, options = {}) {
    const body = await postImCommand(credentials, PROJECT_DELETE_ENDPOINT, 4602, 'delete_project_uplink_body', {
        project_id: projectId
    }, options);
    const downlink = body.delete_project_downlink_body;
    if (downlink?.success !== true) throw new Error('豆包拒绝删除该项目（success 不是 true）。');
}
export async function ensureProject(credentials, name, options = {}) {
    const trimmed = name.trim();
    if (trimmed === '') throw new Error('项目名不能为空。');
    const projects = await listProjects(credentials, options);
    const existing = projects.find((project)=>project.name === trimmed);
    if (existing !== undefined) return {
        project: existing,
        created: false
    };
    return {
        project: await createProject(credentials, trimmed, options),
        created: true
    };
}
export async function consumeStream(response, callbacks) {
    const reader = response.body?.getReader();
    if (!reader) throw new DoubaoUpstreamError('Doubao returned an empty response body.');
    const firstEventMs = envDuration('DSH_DOUBAO_FIRST_EVENT_MS', 120_000);
    const idleMs = envDuration('DSH_DOUBAO_IDLE_MS', 240_000);
    const texts = [];
    const notifyTexts = [];
    const images = [];
    const reasoningParts = [];
    const thinkingGuard = thinkingGuardEnabled() ? createThinkingLoopGuard() : undefined;
    let thinkingLooped = false;
    const relayThinking = (piece)=>{
        if (thinkingLooped || piece === '') return;
        if (thinkingGuard?.observe(piece) === true) {
            thinkingLooped = true;
            const note = '\n\n⚠️ 思考陷入重复，已停止展示（本轮未中止，仍在生成回答）。\n' + '若回答也停在原地，可降低思考档位或换个模型重试。';
            reasoningParts.push(note);
            if (callbacks?.onThinking) callbacks.onThinking(note);
            return;
        }
        reasoningParts.push(piece);
        if (callbacks?.onThinking) callbacks.onThinking(piece);
    };
    const blockState = createBlockCollectState();
    let conversationId;
    let messageId;
    let questionId;
    let model;
    let thinking = false;
    let reasoningText;
    let lastEventId;
    let ended = false;
    function toFiniteNumber(value) {
        if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
        if (typeof value === 'string' && value.trim() !== '') {
            const parsed = Number(value);
            return Number.isFinite(parsed) ? parsed : undefined;
        }
        return undefined;
    }
    function parseJsonObject(value) {
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
            return value;
        }
        if (typeof value !== 'string' || value.trim() === '') return undefined;
        try {
            const parsed = JSON.parse(value);
            if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parsed;
            }
        } catch  {}
        return undefined;
    }
    function parseContextWindowUsage(raw) {
        const obj = parseJsonObject(raw);
        if (obj === undefined) return undefined;
        const systemPrompt = toFiniteNumber(obj.system_prompt);
        const messages = toFiniteNumber(obj.messages);
        const skills = toFiniteNumber(obj.skills);
        const tools = toFiniteNumber(obj.tools);
        const totalWindowSize = toFiniteNumber(obj.total_window_size);
        if (systemPrompt === undefined && messages === undefined && skills === undefined && tools === undefined && totalWindowSize === undefined) {
            return undefined;
        }
        const s = Math.max(0, systemPrompt ?? 0);
        const m = Math.max(0, messages ?? 0);
        const k = Math.max(0, skills ?? 0);
        const t = Math.max(0, tools ?? 0);
        const w = Math.max(0, totalWindowSize ?? 0);
        return {
            systemPrompt: s,
            messages: m,
            skills: k,
            tools: t,
            totalWindowSize: w,
            totalUsed: s + m + k + t
        };
    }
    function collectTelemetryFromExt(ext, target) {
        const record = parseJsonObject(ext);
        if (record === undefined) return;
        const contextWindow = parseContextWindowUsage(record.context_window_usage);
        if (contextWindow !== undefined) {
            target.contextWindowUsage = contextWindow;
        }
        const teaCost = parseJsonObject(record.tea_tags_time_cost);
        if (teaCost !== undefined) {
            const ack = toFiniteNumber(teaCost.ack_cost_time);
            if (ack !== undefined && ack >= 0) target.ackCostMs = ack;
            const firstPacket = toFiniteNumber(teaCost.first_packet_cost_time);
            if (firstPacket !== undefined && firstPacket >= 0) target.firstPacketCostMs = firstPacket;
        }
        const finishTime = toFiniteNumber(record.finish_time_ms);
        if (finishTime !== undefined && finishTime >= 0) target.finishTimeMs = finishTime;
        if (typeof record.finish_reason_chat === 'string' && record.finish_reason_chat !== '') {
            target.finishReasonChat = record.finish_reason_chat;
        }
    }
    function collectTelemetry(payload, target) {
        if (payload === null || typeof payload !== 'object') return;
        const record = payload;
        collectTelemetryFromExt(record.ext, target);
        collectTelemetryFromExt(record.content?.ext, target);
        collectTelemetryFromExt(record.message?.ext, target);
        if (Array.isArray(record.patch_op)) {
            for (const op of record.patch_op){
                collectTelemetryFromExt(op?.patch_value?.ext, target);
            }
        }
    }
    const events = new Set();
    let intentionAgent;
    const telemetry = {};
    let taskAgentError;
    const handle = (frame)=>{
        const name = frame.event ?? '';
        if (name) events.add(name);
        if (process.env.DSH_DOUBAO_DEBUG_FRAMES === '1' && frame.data) {
            process.stderr.write(`[frame ${name || '(none)'}] ${frame.data.slice(0, 1500)}\n`);
        }
        if (name && callbacks?.onEvent) callbacks.onEvent(name);
        if (frame.id) lastEventId = frame.id;
        if (!frame.data) return;
        let payload;
        try {
            payload = JSON.parse(frame.data);
        } catch  {
            return;
        }
        collectTelemetry(payload, telemetry);
        if (name === 'STREAM_ERROR') {
            const record = payload;
            const code = record.error_code;
            const message = record.error_msg ?? 'unknown stream error';
            const decision = record.extra?.decision;
            const sliderChallenge = decision !== undefined && decision !== null && typeof decision === 'object' && decision.type === 'verify' && decision.subtype === 'slide';
            const rateLimited = sliderChallenge || code !== 710022004 && /rate limit/i.test(message);
            if (isContentModerationNotice(message)) {
                throw new DoubaoUpstreamError(`豆包内容审核拦截了这条消息：${message}`, code, false, {
                    kind: 'content_blocked'
                });
            }
            if (rateLimited) {
                throw new DoubaoUpstreamError('豆包要求滑块人机验证（710022004）。请在官方页面人工完成验证后重试——插件不会也无法绕过。' + '如果随后被本地冷却拦住，完成验证后运行 dsh-connect-doubao-doctor --resume 立即解除。', code, true);
            }
            if (code === CODE_RATE_LIMITED) {
                throw new DoubaoUpstreamError('豆包在这个账号上限制了本轮请求（710022004，服务端未给出滑块判定，属于上游限流）。' + '常见原因是额度接近用尽或请求过于频繁，去过滑块并不会改善。' + '请稍等几分钟再试，或换用账号池里的其他账号。', code, false);
            }
            throw new DoubaoUpstreamError(`Doubao stream error ${code ?? '?'}: ${message}`, code, false);
        }
        if (name === 'SSE_ACK') {
            const ack = payload;
            conversationId = ack.ack_client_meta?.conversation_id ?? conversationId;
            questionId = ack.query_list?.[0]?.question_id ?? questionId;
            messageId = ack.query_list?.[0]?.question_id ?? messageId;
            callbacks?.onTurnIds?.({
                conversationId,
                questionId
            });
            return;
        }
        if (name === 'FULL_MSG_NOTIFY' || name === 'STREAM_MSG_NOTIFY') {
            const record = payload;
            messageId = record.message?.message_id ?? messageId;
            model = model ?? extractModel(payload);
            thinking = thinking || extractThinking(payload);
            const ext = record.content?.ext ?? record.message?.ext ?? record.ext;
            if (ext !== undefined && ext !== null && typeof ext === 'object') {
                const agent = ext.intention_agent_name;
                if (typeof agent === 'string' && agent !== '') intentionAgent = agent;
                const reason = ext.expose_reason;
                if (typeof reason === 'string' && /agent_err_real_answer/.test(reason)) {
                    taskAgentError = reason;
                }
            }
            if (name === 'STREAM_MSG_NOTIFY') {
                thinking = thinking || extractThinking(payload);
                const acc = {
                    answer: [],
                    thinking: [],
                    images
                };
                collectBlocks(record.content?.content_block, acc, blockState);
                const joinedAccThinking = acc.thinking.join('');
                const priorThinking = reasoningParts.join('');
                const growth = joinedAccThinking === '' ? '' : thinkingSnapshotDelta(priorThinking, joinedAccThinking);
                if (joinedAccThinking === '' || !priorThinking.startsWith(joinedAccThinking)) {
                    if (growth !== '' && taskAgentError === undefined) relayThinking(growth);
                }
                for (const piece of acc.answer){
                    if (!piece) continue;
                    notifyTexts.push(piece);
                    if (taskAgentError === undefined && callbacks?.onText) callbacks.onText(piece, 'notify');
                }
            }
            return;
        }
        if (name === 'STREAM_CHUNK' || name === 'CHUNK_DELTA') {
            model = model ?? extractModel(payload);
            thinking = thinking || extractThinking(payload);
            const acc = {
                answer: [],
                thinking: [],
                images
            };
            collectBlocks(payload, acc, blockState);
            for (const piece of acc.thinking){
                if (!piece) continue;
                relayThinking(piece);
            }
            for (const text of acc.answer){
                if (!text) continue;
                if (callbacks?.onText) callbacks.onText(text, 'chunk');
                texts.push(text);
            }
            return;
        }
        if (name === 'SSE_REPLY_END') {
            ended = true;
        }
    };
    try {
        for await (const frame of readFrames(reader, {
            firstEventMs,
            idleMs
        })){
            handle(frame);
            if (ended) break;
        }
    } catch (error) {
        if (error instanceof StreamSilenceError) {
            throw new DoubaoUpstreamError(error.message, undefined, error.retryable, {
                kind: 'network'
            });
        }
        throw error;
    }
    const chunkText = texts.join('');
    const notifyText = notifyTexts.join('');
    const raw = assembleReplyText(notifyText, chunkText);
    const text = trimLeadingWhitespace(raw);
    if (taskAgentError !== undefined) {
        throw new DoubaoUpstreamError(`Doubao accepted the task but its executing runtime was unreachable ` + `(${taskAgentError}). The 「工作任务」 runtime is attached by the desktop ` + `client; without it the agent has nowhere to run.`, CODE_TASK_RUNTIME_UNAVAILABLE);
    }
    const settlement = settleStream({
        terminated: ended,
        sawContent: texts.length > 0 || notifyTexts.length > 0 || images.length > 0,
        sawToolCall: false
    });
    if (settlement.truncated) {
        const received = texts.join('').length + notifyTexts.join('').length;
        throw new DoubaoUpstreamError(`Doubao closed the stream before the reply finished` + `${received > 0 ? ` after ${received} characters` : ''}; ` + `the answer is incomplete. Retry the turn.`, undefined, false, {
            truncated: true
        });
    }
    if (isContentModerationNotice(text)) {
        throw new DoubaoUpstreamError(`豆包内容审核拦截了这条消息：${text}`, undefined, false, {
            kind: 'content_blocked'
        });
    }
    const uniqueImages = [
        ...new Map(images.map((image)=>[
                image.url,
                image
            ])).values()
    ];
    if (!text && uniqueImages.length === 0) {
        const seen = [
            ...events
        ];
        throw new DoubaoUpstreamError(`Doubao returned an empty completion` + `${lastEventId ? ` (last event id ${lastEventId})` : ''}` + `${seen.length > 0 ? `; events seen: ${seen.join(', ')}` : '; no events at all'}.`);
    }
    return {
        text,
        ...model !== undefined ? {
            model
        } : {},
        ...conversationId !== undefined ? {
            conversationId
        } : {},
        ...messageId !== undefined ? {
            messageId
        } : {},
        ...reasoningParts.length > 0 ? {
            reasoningText: reasoningParts.join('')
        } : {},
        ...intentionAgent !== undefined ? {
            intentionAgent
        } : {},
        ...Object.keys(telemetry).length > 0 ? {
            telemetry
        } : {},
        images: uniqueImages,
        thinking: thinking || blockState.sawThinkingBlock === true || reasoningParts.length > 0
    };
}
export function assembleReplyText(notifyText, chunkText) {
    if (notifyText === '') return chunkText;
    if (chunkText === '') return notifyText;
    return chunkText.startsWith(notifyText) ? chunkText : notifyText + chunkText;
}
function trimLeadingWhitespace(raw) {
    return raw.trimStart();
}
export async function chat(prompt, options = {}) {
    return streamChat(prompt, options);
}
const CODE_SESSION_DEAD = 710012001;
const CODE_RATE_LIMITED = 710022004;
const THINKING_BLOCK_TYPE = 10040;
const CODE_TASK_RUNTIME_UNAVAILABLE = 710010702;
const CODE_INVALID_PARAM = 710020202;
export function isInvalidParamFailure(error) {
    return error instanceof DoubaoUpstreamError && error.code === CODE_INVALID_PARAM;
}
const CODE_PROJECT_CONSTRAINT = 712017004;
export function isProjectRejectedFailure(error) {
    return error instanceof DoubaoUpstreamError && error.code === CODE_PROJECT_CONSTRAINT;
}
export function classifyDoubaoFailure(error) {
    if (error.kindHint !== undefined) return error.kindHint;
    if (error.rateLimited) return 'rate_limited';
    if (error.code === CODE_TASK_RUNTIME_UNAVAILABLE) return 'task_runtime_unavailable';
    if (error.code === CODE_SESSION_DEAD) return 'session_dead';
    if (error.code === CODE_PROJECT_CONSTRAINT) return 'project_rejected';
    if (error.httpStatus === 401) return 'session_dead';
    if (error.httpStatus === 403) return 'rate_limited';
    if (error.httpStatus === 429) return 'quota_exhausted';
    if (error.transport) return 'network';
    return 'upstream';
}
export function isRetryableFailure(error) {
    if (!(error instanceof DoubaoUpstreamError)) return false;
    if (error.transport) return true;
    if (error.httpStatus !== undefined) return error.httpStatus >= 500;
    return false;
}
export const DOUBAO_ERROR_HINTS = {
    rate_limited: '豆包返回了滑块人机验证判定（710022004 + extra.decision 的 verify/slide）—— 插件不会也无法绕过。' + '先对齐网页身份（多数情况就是它引起的）：dsh-connect-doubao-doctor --fingerprint，' + '再 --resume 解除本地冷却；仍被要求验证时用 --verify 打开官方页面人工过滑块；' + '想彻底避开就用 --relay on 让对话请求走真实浏览器。',
    quota_exhausted: '豆包额度已用尽。请等待额度窗口重置，或在豆包客户端查看「订阅与额度管理」。',
    session_dead: '豆包登录态失效。请在豆包客户端重新登录，然后重试。',
    network: '连接豆包失败（网络或超时）。请检查网络后重试。',
    task_runtime_unavailable: '豆包把这个账号路由到了「工作任务」代理，而该任务的执行运行时只存在于豆包客户端进程里，外部客户端接不上。请打开豆包客户端，把输入框上方的开关切回「对话」，然后重试；需要多步执行的话，交给 DSH 自己的工具来做。',
    upstream: '豆包返回了错误响应（不是网络问题，重试通常无效）。' + '如果错误里带 710022004 但服务端没有给出滑块判定（extra.decision 缺失），那更可能是上游限流：换一个模型或等几分钟再试，不必去过滑块。',
    project_rejected: '豆包拒绝了配置里的「项目」（712017004）：这个 projectId 属于另一个账号，或该项目已被删除。' + '事后无法把会话移进项目，所以本轮也不会自动重试。' + '只填 projectName（插件会按名字重新解析）或清空两项即可恢复；换号后尤其要检查这里。',
    content_blocked: '豆包的内容审核拦截了这条消息 —— 不是网络、额度或滑块风控的问题。插件不会也无法绕过内容审核。' + '请换一种表达、或把问题拆小后重试；如果是误判，在豆包客户端长按该条消息 →「反馈与举报」。' + '反复触发可能导致账号被限制。',
    context_overflow: '这次请求的内容超过了豆包单次请求上限（256 KiB 的 UTF-8 文本，约 26 万 ASCII 字符）。请压缩上下文或缩短单条消息后重试；DSH 通常会自动压缩并重发。'
};
export function isContentModerationNotice(text) {
    const trimmed = text.trim();
    if (trimmed === '' || trimmed.length > 200) return false;
    const flagged = /涉嫌违反|违反[^。！？\n]{0,6}使用规范/.test(trimmed);
    const appeal = /反馈与举报/.test(trimmed);
    const instruction = /长按|本条消息|该内容|这条消息/.test(trimmed);
    return flagged && appeal && instruction;
}
export function isRiskChallengeFailure(error) {
    if (!(error instanceof DoubaoUpstreamError)) return false;
    if (error.local) return false;
    return error.rateLimited;
}
export function describeDoubaoFailure(error) {
    if (error instanceof DoubaoUpstreamError) {
        if (error.local) {
            return `${error.message}（如果已经在官方页面完成过人机验证，运行 dsh-connect-doubao-doctor --resume 立即解除本地冷却。）`;
        }
        return `${DOUBAO_ERROR_HINTS[classifyDoubaoFailure(error)]}（${error.message}）`;
    }
    return `豆包请求失败：${error?.message ?? String(error)}`;
}
export async function probeAccount(credentials) {
    if (!credentials.ok) return {
        ok: false,
        detail: credentials.reason ?? 'no credentials'
    };
    const url = buildQueryUrl(ACCOUNT_ENDPOINT);
    const headers = buildHeaders(credentials);
    delete headers['content-type'];
    delete headers['last-event-id'];
    try {
        const response = await fetch(url, {
            method: 'GET',
            headers
        });
        const payload = await response.json();
        if (!response.ok) return {
            ok: false,
            detail: `HTTP ${response.status}`
        };
        if (payload.data?.name) return {
            ok: true,
            detail: 'signed in'
        };
        return {
            ok: false,
            detail: 'session rejected by server'
        };
    } catch (error) {
        return {
            ok: false,
            detail: error.message
        };
    }
}
export async function fetchAccountIdentity(credentials, options = {}) {
    if (!credentials.ok) return {
        userId: null,
        nickname: null
    };
    const url = buildQueryUrl(ACCOUNT_ENDPOINT);
    const headers = buildHeaders(credentials);
    delete headers['content-type'];
    delete headers['last-event-id'];
    try {
        const response = await fetch(url, {
            method: 'GET',
            headers,
            ...options.signal === undefined ? {} : {
                signal: options.signal
            }
        });
        if (!response.ok) return {
            userId: null,
            nickname: null
        };
        const payload = await response.json();
        const data = payload.data;
        if (data === undefined || data === null) return {
            userId: null,
            nickname: null
        };
        const rawId = data.user_id_str ?? data.user_id ?? data.uid;
        const userId = typeof rawId === 'string' && rawId !== '' ? rawId : typeof rawId === 'number' && Number.isFinite(rawId) ? String(rawId) : null;
        const rawName = data.name ?? data.nickname;
        const nickname = typeof rawName === 'string' && rawName.trim() !== '' ? rawName.trim() : null;
        return {
            userId,
            nickname
        };
    } catch  {
        return {
            userId: null,
            nickname: null
        };
    }
}
