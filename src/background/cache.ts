/**
 * ============================================================================
 * 🗄️ JSON 快取（記憶體 + Cache Storage）
 * ============================================================================
 *
 * 讀取順序：
 * 1. 記憶體快取（已解析、已正規化的資料）
 * 2. Cache Storage（Service Worker 重啟後仍保留的原始文字）
 * 3. 網路請求（含逾時中止、同網址併發去重）
 *
 * 網路失敗時，若存在未超過 staleIfErrorMs 的舊資料，回傳舊資料並標記 stale。
 * 只有「通過解析驗證」的回應才會寫入快取，避免快取到 Cloudflare 挑戰頁等錯誤內容。
 */

import { PayloadError } from "../core/esun";
import { log } from "../utils/log";
import { settleWithin } from "../utils/timing";

/**
 * 持久快取（Cache Storage）單次操作的時間上限。
 * 📌 全新的瀏覽器設定檔或磁碟忙碌時，Cache Storage 初始化偶爾會卡住數十秒；
 *    快取只是加速手段，逾時就直接走網路，不能讓它擋住資料請求。
 */
export const PERSIST_TIMEOUT_MS = 400;

export interface CacheDeps {
    fetch: (input: string, init?: RequestInit) => Promise<globalThis.Response>;
    /** Cache Storage；測試或不支援時可為 null（僅使用記憶體） */
    caches: CacheStorage | null;
    now: () => number;
}

export interface CacheOptions {
    cacheName: string;
    memoryLimit: number;
    /** 允許連線的主機；未設定則不限制 */
    allowedHosts?: readonly string[];
    defaultTimeoutMs: number;
    /** 持久快取單次操作上限（預設 PERSIST_TIMEOUT_MS） */
    persistTimeoutMs?: number;
}

export interface FetchPolicy {
    ttlMs: number;
    force?: boolean;
    headers?: Record<string, string>;
    credentials?: RequestCredentials;
    timeoutMs?: number;
    staleIfErrorMs?: number;
    /**
     * 快取鍵（預設為網址）。網址含日期等變動參數時，可指定固定的鍵，
     * 讓跨日後網路失敗仍能回退到最近一次成功的資料。必須是 https 網址。
     */
    cacheKey?: string;
    /**
     * 搭配 force：取得時間不早於此時刻的快取視為最新。
     * 訊息逾時重送時，已完成的項目不必再抓一次，只等尚未完成的。
     */
    freshAfter?: number;
    /** 回應格式：text 會把原始字串直接交給 transform（預設 json） */
    format?: "json" | "text";
    /**
     * 來源以 403 / 503 阻擋時，這段時間內對同一主機不再送出請求、直接回報相同錯誤（force 時略過）。
     * 📌 以主機為單位：Cloudflare 阻擋的是整個來源，逐檔重試必定失敗，還會把瀏覽的股票送給第三方。
     */
    failureTtlMs?: number;
    /** 帶 Authorization 的請求被拒絕（400 / 401 / 403）時，改以不帶 Authorization 的方式重試一次 */
    anonymousRetry?: boolean;
}

/** 載入選項（由訊息帶入） */
export interface LoadOptions {
    force?: boolean;
    freshAfter?: number;
}

export interface CacheResult<T> {
    value: T;
    fetchedAt: number;
    stale: boolean;
}

export class HttpError extends Error {
    constructor(
        readonly status: number,
        /** 來源主機，用於判斷 FinMind 額度等來源專屬的錯誤 */
        readonly host: string = ""
    ) {
        super(`HTTP ${status}`);
        this.name = "HttpError";
    }
}

export class TimeoutError extends Error {
    constructor() {
        super("連線逾時");
        this.name = "TimeoutError";
    }
}

const AT_HEADER = "x-fi-fetched-at";

interface MemoryEntry {
    at: number;
    value: unknown;
}

/** 選用功能尚未由使用者授權 */
export class PermissionError extends Error {
    constructor() {
        super("此功能尚未啟用，請到設定頁授權");
        this.name = "PermissionError";
    }
}

/** 授權可能無效的狀態碼。📌 FinMind 對無效的 Token 回應 400，與參數錯誤相同 */
export const isAuthRejected = (status: number): boolean => status === 400 || status === 401 || status === 403;

const isBlocked = (status: number): boolean => status === 403 || status === 503;

const hostOf = (url: string): string => {
    try {
        return new URL(url).hostname;
    } catch {
        return "";
    }
};

/** 阻擋紀錄在持久快取中的鍵（與一般項目一起清除） */
const failureKey = (host: string): string => `https://${host}/.fi-blocked`;

export class JsonCache {
    private readonly memory = new Map<string, MemoryEntry>();
    private readonly inflight = new Map<string, Promise<CacheResult<unknown>>>();
    private storePromise: Promise<Cache | null> | null = null;
    /** 主機 → 最近一次被阻擋的時間與狀態碼 */
    private readonly failures = new Map<string, { at: number; status: number }>();

    constructor(
        private readonly deps: CacheDeps,
        private readonly options: CacheOptions
    ) {}

    /** 取得 JSON 並以 transform 正規化（transform 拋錯代表資料無效，不會被快取） */
    async get<T>(url: string, policy: FetchPolicy, transform: (json: unknown) => T): Promise<CacheResult<T>> {
        this.assertAllowed(url);
        const key = policy.cacheKey ?? url;
        if (key !== url) this.assertAllowed(key);
        const started = this.deps.now();

        if (!policy.force || policy.freshAfter !== undefined) {
            const fresh = await this.readFresh(key, policy, transform);
            log.debug("cache", fresh ? "hit" : "miss", this.deps.now() - started, "ms", url);
            if (fresh) return fresh;
        }

        let pending = this.inflight.get(key) as Promise<CacheResult<T>> | undefined;
        if (!pending) {
            pending = this.fetchUnlessBlocked(url, key, policy, transform);
            this.inflight.set(key, pending);
            const clear = (): void => {
                if (this.inflight.get(key) === pending) this.inflight.delete(key);
            };
            pending.then(clear, clear);
        }

        try {
            const result = await pending;
            log.debug("fetched", this.deps.now() - started, "ms", url);
            return result;
        } catch (error) {
            log.debug("fetch failed", this.deps.now() - started, "ms", url, error);
            const stale = await this.readStale(key, policy, transform);
            if (stale) return stale;
            throw error;
        }
    }

    /** 清除全部快取 */
    async clear(): Promise<void> {
        this.memory.clear();
        this.failures.clear();
        if (this.deps.caches) {
            await this.deps.caches.delete(this.options.cacheName);
            this.storePromise = null;
        }
    }

    /** 刪除超過 maxAgeMs 的持久快取，回傳刪除筆數 */
    async purge(maxAgeMs: number): Promise<number> {
        const store = await this.store();
        if (!store) return 0;
        const now = this.deps.now();
        let removed = 0;
        for (const request of await store.keys()) {
            const res = await store.match(request);
            const at = Number(res?.headers.get(AT_HEADER));
            if (!res || !Number.isFinite(at) || now - at > maxAgeMs) {
                await store.delete(request);
                removed++;
            }
        }
        return removed;
    }

    // ------------------------------------------------------------------------

    /** 只允許 https 與白名單主機 */
    private isAllowed(url: string): boolean {
        const hosts = this.options.allowedHosts;
        if (!hosts) return true;
        try {
            const parsed = new URL(url);
            return parsed.protocol === "https:" && hosts.includes(parsed.hostname);
        } catch {
            return false;
        }
    }

    private assertAllowed(url: string): void {
        if (!this.isAllowed(url)) throw new Error(`不允許的網址：${url}`);
    }

    private remember(url: string, at: number, value: unknown): void {
        this.memory.delete(url);
        this.memory.set(url, { at, value });
        while (this.memory.size > this.options.memoryLimit) {
            const oldest = this.memory.keys().next().value;
            if (oldest === undefined) break;
            this.memory.delete(oldest);
        }
    }

    private async readFresh<T>(url: string, policy: FetchPolicy, transform: (json: unknown) => T): Promise<CacheResult<T> | null> {
        const now = this.deps.now();
        const notBefore = policy.force ? (policy.freshAfter ?? Infinity) : -Infinity;
        const isFresh = (at: number): boolean => now - at < policy.ttlMs && at >= notBefore;
        const mem = this.memory.get(url);
        if (mem && isFresh(mem.at)) {
            this.remember(url, mem.at, mem.value); // LRU：移到最新
            return { value: mem.value as T, fetchedAt: mem.at, stale: false };
        }
        const stored = await this.readPersistent(url);
        if (stored && isFresh(stored.at)) {
            try {
                const value = transform(decode(stored.text, policy));
                this.remember(url, stored.at, value);
                return { value, fetchedAt: stored.at, stale: false };
            } catch {
                // 持久快取內容損壞：改走網路
            }
        }
        return null;
    }

    private async readStale<T>(url: string, policy: FetchPolicy, transform: (json: unknown) => T): Promise<CacheResult<T> | null> {
        const maxStaleMs = policy.staleIfErrorMs ?? 0;
        if (maxStaleMs <= 0) return null;
        const now = this.deps.now();
        const mem = this.memory.get(url);
        if (mem && now - mem.at <= maxStaleMs) return { value: mem.value as T, fetchedAt: mem.at, stale: true };
        const stored = await this.readPersistent(url);
        if (stored && now - stored.at <= maxStaleMs) {
            try {
                return { value: transform(decode(stored.text, policy)), fetchedAt: stored.at, stale: true };
            } catch {
                return null;
            }
        }
        return null;
    }

    /** 來源近期已阻擋時直接回報相同錯誤；否則送出請求，並記錄 / 清除阻擋狀態 */
    private async fetchUnlessBlocked<T>(url: string, key: string, policy: FetchPolicy, transform: (json: unknown) => T): Promise<CacheResult<T>> {
        if (!policy.failureTtlMs) return this.fetchAndStore(url, key, policy, transform);
        const host = hostOf(url);
        if (!policy.force) {
            const failure = await this.readFailure(host);
            if (failure && this.deps.now() - failure.at < policy.failureTtlMs) throw new HttpError(failure.status, host);
        }
        try {
            const result = await this.fetchAndStore(url, key, policy, transform);
            this.failures.delete(host);
            void this.deletePersistent(failureKey(host));
            return result;
        } catch (error) {
            if (error instanceof HttpError && isBlocked(error.status)) {
                const at = this.deps.now();
                this.failures.set(host, { at, status: error.status });
                // Service Worker 閒置約 30 秒就會停止，只記在記憶體幾乎沒有作用
                void this.writePersistent(failureKey(host), String(error.status), at);
            }
            throw error;
        }
    }

    private async readFailure(host: string): Promise<{ at: number; status: number } | null> {
        const known = this.failures.get(host);
        if (known) return known;
        const stored = await this.readPersistent(failureKey(host));
        const status = Number(stored?.text);
        if (!stored || !isBlocked(status)) return null;
        const failure = { at: stored.at, status };
        this.failures.set(host, failure);
        return failure;
    }

    private async fetchAndStore<T>(url: string, key: string, policy: FetchPolicy, transform: (json: unknown) => T): Promise<CacheResult<T>> {
        const text = await this.fetchText(url, policy);
        const value = transform(decode(text, policy));
        const at = this.deps.now();
        this.remember(key, at, value);
        void this.writePersistent(key, text, at);
        return { value, fetchedAt: at, stale: false };
    }

    private async fetchText(url: string, policy: FetchPolicy): Promise<string> {
        try {
            return await this.request(url, policy);
        } catch (error) {
            const { Authorization, ...headers } = policy.headers ?? {};
            if (!policy.anonymousRetry || !Authorization || !(error instanceof HttpError) || !isAuthRejected(error.status)) throw error;
            log.debug("retry without token", error.status, url);
            return this.request(url, { ...policy, headers });
        }
    }

    private async request(url: string, policy: FetchPolicy): Promise<string> {
        const controller = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, policy.timeoutMs ?? this.options.defaultTimeoutMs);
        try {
            const res = await this.deps.fetch(url, {
                headers: policy.headers,
                credentials: policy.credentials ?? "omit",
                signal: controller.signal,
                cache: policy.force ? "no-cache" : "default",
            });
            // 被重新導向到白名單以外的主機時拒絕使用（防止成為任意網址代理）
            if (res.redirected && !this.isAllowed(res.url)) throw new Error("不允許的重新導向");
            if (!res.ok) throw new HttpError(res.status, hostOf(url));
            return await res.text();
        } catch (error) {
            if (timedOut) throw new TimeoutError();
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }

    private store(): Promise<Cache | null> {
        if (!this.deps.caches) return Promise.resolve(null);
        this.storePromise ??= this.deps.caches.open(this.options.cacheName).catch(() => null);
        return this.storePromise;
    }

    /** 預先開啟持久快取（Service Worker 啟動時呼叫，讓第一個請求不必等待） */
    warm(): void {
        void this.store();
    }

    /** 讀取持久快取；任何一步逾時或失敗都視為沒有快取 */
    private async readPersistent(url: string): Promise<{ text: string; at: number } | null> {
        const limit = this.options.persistTimeoutMs ?? PERSIST_TIMEOUT_MS;
        try {
            const store = await settleWithin(this.store(), limit);
            if (!store) return null;
            const res = await settleWithin(store.match(url), limit);
            if (!res) return null;
            const at = Number(res.headers.get(AT_HEADER));
            if (!Number.isFinite(at)) return null;
            const text = await settleWithin(res.text(), limit);
            return text === null ? null : { text, at };
        } catch {
            return null;
        }
    }

    private async deletePersistent(url: string): Promise<void> {
        try {
            await (await this.store())?.delete(url);
        } catch {
            // 刪除失敗：最多維持到阻擋紀錄過期
        }
    }

    private async writePersistent(url: string, text: string, at: number): Promise<void> {
        try {
            const store = await this.store();
            await store?.put(url, new Response(text, { headers: { "content-type": "application/json", [AT_HEADER]: String(at) } }));
        } catch {
            // 配額不足等錯誤：忽略，僅使用記憶體快取
        }
    }
}

/** 依格式解碼快取或網路取得的文字 */
function decode(text: string, policy: FetchPolicy): unknown {
    if (policy.format === "text") return text;
    try {
        return JSON.parse(text);
    } catch {
        throw new PayloadError("回應不是有效的 JSON");
    }
}

/** 錯誤類型代碼（供 content script 判斷，例如 FindBillion 的 http-403） */
export function errorCode(error: unknown): string {
    if (error instanceof HttpError) return `http-${error.status}`;
    if (error instanceof TimeoutError) return "timeout";
    if (error instanceof PayloadError) return "payload";
    if (error instanceof PermissionError) return "permission";
    if (error instanceof TypeError) return "network";
    return "unknown";
}

const FINMIND_HOST = "api.finmindtrade.com";

/** 將錯誤轉為給使用者看的簡短訊息 */
export function describeError(error: unknown): string {
    if (error instanceof HttpError && error.host === FINMIND_HOST && (error.status === 402 || error.status === 429)) return "FinMind 請求次數已達上限，稍後再試，或在設定頁填入免費 Token";
    if (error instanceof HttpError) return error.status === 403 ? "來源拒絕存取（HTTP 403）" : `來源錯誤（HTTP ${error.status}）`;
    if (error instanceof TimeoutError) return "連線逾時";
    if (error instanceof PayloadError) return "資料格式錯誤";
    if (error instanceof TypeError) return "網路連線失敗";
    if (error instanceof Error) return error.message;
    return String(error);
}
