import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homeDir } from './doubao-profile.js';
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_MAX_ENTRIES = 256;
export const SESSION_BINDINGS_FILENAME = 'doubao-conversation-bindings.json';
export function conversationBindingsPath() {
    return join(homeDir(), '.dsh', SESSION_BINDINGS_FILENAME);
}
const MAX_BINDINGS_FILE_BYTES = 2_000_000;
function prefixHashOf(messages, count) {
    if (!Array.isArray(messages) || count <= 0) return undefined;
    const hash = createHash('sha256');
    const end = Math.min(count, messages.length);
    for(let index = 0; index < end; index += 1){
        const message = messages[index];
        const text = typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content ?? '');
        hash.update(`${message?.role ?? ''}\u0000${text}\u0000`);
    }
    return hash.digest('hex');
}
export function sessionKeyOf(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return undefined;
    const opening = messages.find((message)=>message?.role === 'user') ?? messages[0];
    const text = typeof opening?.content === 'string' ? opening.content : JSON.stringify(opening?.content ?? '');
    if (!text) return undefined;
    return createHash('sha256').update(`${opening?.role ?? 'user'}\u0000${text}`).digest('hex').slice(0, 32);
}
export function isContinuation(messages, state) {
    if (state === undefined) return false;
    if (!Array.isArray(messages)) return false;
    return messages.length > state.messageCount;
}
export function continuationDelta(messages, state) {
    const from = Math.min(Math.max(state.messageCount, 0), messages.length);
    return messages.slice(from);
}
export class ConversationStore {
    ttlMs;
    maxEntries;
    filePath;
    entries = new Map();
    persistTimer;
    persistFailed = false;
    constructor(ttlMs = SESSION_TTL_MS, maxEntries = SESSION_MAX_ENTRIES, filePath = undefined){
        this.ttlMs = ttlMs;
        this.maxEntries = maxEntries;
        this.filePath = filePath;
        this.load();
    }
    get(key, now = Date.now(), messages) {
        if (key === undefined) return undefined;
        const state = this.entries.get(key);
        if (state === undefined) return undefined;
        if (now - state.at > this.ttlMs) {
            this.entries.delete(key);
            this.persistSoon();
            return undefined;
        }
        if (state.prefixHash !== undefined && state.hashedCount !== undefined && Array.isArray(messages)) {
            if (messages.length < state.hashedCount || prefixHashOf(messages, state.hashedCount) !== state.prefixHash) {
                this.entries.delete(key);
                this.persistSoon();
                return undefined;
            }
        }
        return state;
    }
    remember(key, conversationId, messageCount, now = Date.now(), messages) {
        if (key === undefined || conversationId === '') return;
        const hashedCount = Array.isArray(messages) ? Math.min(Math.max(messageCount, 0), messages.length) : 0;
        const prefixHash = hashedCount > 0 ? prefixHashOf(messages, hashedCount) : undefined;
        this.entries.delete(key);
        this.entries.set(key, {
            conversationId,
            messageCount,
            at: now,
            ...prefixHash !== undefined && hashedCount > 0 ? {
                prefixHash,
                hashedCount
            } : {}
        });
        if (this.entries.size > this.maxEntries) {
            for (const oldest of this.entries.keys()){
                this.entries.delete(oldest);
                if (this.entries.size <= this.maxEntries) break;
            }
        }
        this.persistSoon();
    }
    forget(key) {
        if (key === undefined) return;
        if (this.entries.delete(key)) this.persistSoon();
    }
    get size() {
        return this.entries.size;
    }
    flush() {
        if (this.persistTimer !== undefined) {
            clearTimeout(this.persistTimer);
            this.persistTimer = undefined;
        }
        this.persist();
    }
    persistSoon() {
        if (this.filePath === undefined || this.persistTimer !== undefined) return;
        this.persistTimer = setTimeout(()=>{
            this.persistTimer = undefined;
            this.persist();
        }, 250);
        this.persistTimer.unref?.();
    }
    persist() {
        if (this.filePath === undefined) return;
        try {
            const bindings = [
                ...this.entries.entries()
            ].map(([key, state])=>({
                    key,
                    conversationId: state.conversationId,
                    messageCount: state.messageCount,
                    at: state.at,
                    ...state.prefixHash !== undefined ? {
                        prefixHash: state.prefixHash
                    } : {},
                    ...state.hashedCount !== undefined ? {
                        hashedCount: state.hashedCount
                    } : {}
                }));
            const path = this.filePath;
            mkdirSync(dirname(path), {
                recursive: true
            });
            const tmp = `${path}.${process.pid}.tmp`;
            writeFileSync(tmp, `${JSON.stringify({
                version: 1,
                bindings
            }, null, 2)}\n`, {
                encoding: 'utf8',
                mode: 0o600
            });
            renameSync(tmp, path);
            this.persistFailed = false;
        } catch (error) {
            try {
                rmSync(`${this.filePath}.${process.pid}.tmp`, {
                    force: true
                });
            } catch  {}
            if (!this.persistFailed) {
                this.persistFailed = true;
                process.stderr.write(`[sessions] bindings not persisted: ${error.message}\n`);
            }
        }
    }
    load() {
        const path = this.filePath;
        if (path === undefined || !existsSync(path)) return;
        try {
            if (statSync(path).size > MAX_BINDINGS_FILE_BYTES) throw new Error('bindings file exceeds the size cap');
            const parsed = JSON.parse(readFileSync(path, 'utf8'));
            if (parsed.version !== 1 || !Array.isArray(parsed.bindings)) throw new Error('unexpected bindings shape');
            const now = Date.now();
            for (const raw of parsed.bindings.slice(0, this.maxEntries)){
                if (raw === null || typeof raw !== 'object') continue;
                const row = raw;
                const key = row.key;
                const conversationId = row.conversationId;
                const messageCount = row.messageCount;
                const at = row.at;
                if (typeof key !== 'string' || !/^[a-f0-9]{32}$/.test(key)) continue;
                if (typeof conversationId !== 'string' || conversationId === '' || conversationId.length > 256) continue;
                if (typeof messageCount !== 'number' || !Number.isSafeInteger(messageCount) || messageCount < 0) continue;
                if (typeof at !== 'number' || !Number.isFinite(at) || now - at > this.ttlMs) continue;
                const prefixHash = row.prefixHash;
                const hashedCount = row.hashedCount;
                const validHash = typeof prefixHash === 'string' && /^[a-f0-9]{64}$/.test(prefixHash) && typeof hashedCount === 'number' && Number.isSafeInteger(hashedCount) && hashedCount >= 0 && hashedCount <= messageCount;
                this.entries.set(key, {
                    conversationId,
                    messageCount,
                    at,
                    ...validHash ? {
                        prefixHash: prefixHash,
                        hashedCount: hashedCount
                    } : {}
                });
            }
        } catch (error) {
            this.entries.clear();
            process.stderr.write(`[sessions] bindings discarded: ${error.message}\n`);
        }
    }
}
