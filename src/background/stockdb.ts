/**
 * ============================================================================
 * 📚 股票資料庫服務（background）
 * ============================================================================
 *
 * 載入策略（快且可離線）：
 * 1. 比較「上次下載的遠端版本」與「擴充功能內建版本」的 generatedAt，採用較新的一份；
 *    沒有 generatedAt 視為最舊，兩者相同時採用遠端版本
 * 2. 距離上次下載超過 TTL 時，於背景下載遠端版本並替換目前的索引
 *
 * 📌 只看快取會讓剛升級的使用者繼續使用舊快取，因此一定要與內建版本比較。
 * 📌 遠端版本必須通過格式驗證才會被採用，載入失敗不會被永久記住（下次呼叫會重試）。
 */

import { StockIndex, isStockDatabase } from "../core/stockIndex";
import type { StockDbStatus } from "../shared/types";
import { settleWithin } from "../utils/timing";
import { PERSIST_TIMEOUT_MS } from "./cache";

/** 股票資料庫專用的 Cache Storage 名稱：與一般資料快取分開，不受 JsonCache 的清除與過期清理影響 */
export const STOCK_DB_CACHE_NAME = "fugle-integrator-stockdb";

/** 下載失敗後，getIndex() 至少隔多久才再次於背景嘗試（避免離線時每次查詢都送出請求） */
const RETRY_AFTER_MS = 30 * 60 * 1000;

export interface StockDbDeps {
    fetch: (input: string, init?: RequestInit) => Promise<globalThis.Response>;
    caches: CacheStorage | null;
    now: () => number;
    bundledUrl: string;
    remoteUrl: string;
    ttlMs: number;
    /** 預設 STOCK_DB_CACHE_NAME */
    cacheName?: string;
    timeoutMs: number;
    /** 背景更新遠端版本前的延遲（避免與頁面首次請求搶資源） */
    refreshDelayMs?: number;
    /** Cache Storage 單次操作上限（預設 PERSIST_TIMEOUT_MS） */
    persistTimeoutMs?: number;
}

const AT_HEADER = "x-fi-fetched-at";

/** 已解析的資料庫檔案 */
interface Candidate {
    json: unknown;
    generatedAt: string | null;
    categoriesAt: string | null;
    /** generatedAt 的毫秒數；沒有或無法解析時為 0（最舊） */
    time: number;
    /** 下載時間；內建版本為 null */
    fetchedAt: number | null;
}

interface Loaded {
    index: StockIndex;
    generatedAt: string | null;
    categoriesAt: string | null;
    fetchedAt: number | null;
}

/** 可解析的時間字串；其他值一律視為沒有記錄 */
const validTime = (value: unknown): string | null => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null);

function parseCandidate(text: string, fetchedAt: number | null): Candidate {
    const json: unknown = JSON.parse(text);
    if (!isStockDatabase(json)) throw new Error("股票資料庫格式錯誤");
    const generatedAt = validTime(json.generatedAt);
    return { json, generatedAt, categoriesAt: validTime(json.categoriesAt), time: generatedAt ? Date.parse(generatedAt) : 0, fetchedAt };
}

export class StockDbService {
    private current: Loaded | null = null;
    private loading: Promise<StockIndex> | null = null;
    private refreshing: Promise<boolean> | null = null;
    private refreshAbort: AbortController | null = null;
    private refreshTimer: ReturnType<typeof setTimeout> | null = null;
    private resetting: Promise<void> | null = null;
    /** reset() 時遞增；較早開始的載入與下載不得再寫入結果 */
    private generation = 0;
    /** 上次成功取得遠端版本的時間（即使內建版本較新而未採用） */
    private checkedAt = 0;
    private lastAttemptAt = -Infinity;
    /** 內建版本的產生時間：下載到比它更舊的遠端版本時不採用 */
    private bundledTime = 0;

    constructor(private readonly deps: StockDbDeps) {}

    /** 取得索引（首次呼叫時載入；超過 TTL 時先回傳現有版本，並於背景更新） */
    getIndex(): Promise<StockIndex> {
        if (this.current) {
            this.refreshIfDue();
            return Promise.resolve(this.current.index);
        }
        if (!this.loading) {
            const loading = this.load().finally(() => {
                if (this.loading === loading) this.loading = null;
            });
            this.loading = loading;
        }
        return this.loading;
    }

    /** 目前使用中的資料庫版本與筆數 */
    async status(): Promise<StockDbStatus> {
        const index = await this.getIndex();
        const { generatedAt, categoriesAt, fetchedAt } = this.current ?? { generatedAt: null, categoriesAt: null, fetchedAt: null };
        return { generatedAt, categoriesAt, fetchedAt, source: fetchedAt === null ? "bundled" : "remote", stocks: index.stockCount, categories: index.categoryCount };
    }

    /**
     * 立即下載遠端版本；已有下載進行中時共用同一次。
     * @returns 是否取得有效的遠端版本（遠端比內建版本舊時仍為 true，但會繼續使用內建版本）
     */
    async refresh(): Promise<boolean> {
        // 先載入現有版本，才知道內建版本的時間；載入失敗不影響下載
        await this.getIndex().catch(() => undefined);
        return this.download();
    }

    /** 清除記憶體與已下載的版本；下次使用時從內建版本重新開始並下載遠端版本 */
    reset(): Promise<void> {
        this.generation++;
        this.current = null;
        this.loading = null;
        this.checkedAt = 0;
        this.lastAttemptAt = -Infinity;
        this.clearTimer();
        this.refreshAbort?.abort();
        // 等進行中的下載結束後才刪除，避免它在刪除之後又寫回快取
        const inFlight = this.refreshing;
        this.refreshing = null;
        const previous = this.resetting;
        const limit = this.deps.persistTimeoutMs ?? PERSIST_TIMEOUT_MS;
        const resetting = (async () => {
            await previous;
            await inFlight;
            try {
                if (this.deps.caches) await settleWithin(this.deps.caches.delete(this.cacheName), limit);
            } catch {
                // Cache Storage 無法使用：沒有可清除的內容
            }
        })().finally(() => {
            if (this.resetting === resetting) this.resetting = null;
        });
        this.resetting = resetting;
        return resetting;
    }

    /** 等待背景更新完成（測試用） */
    async settled(): Promise<void> {
        await this.refreshing;
    }

    private get cacheName(): string {
        return this.deps.cacheName ?? STOCK_DB_CACHE_NAME;
    }

    private async load(): Promise<StockIndex> {
        const generation = this.generation;
        // 清除尚未完成時先等待，否則會讀到即將刪除的舊版本
        await this.resetting;
        const [cached, bundled] = await Promise.all([this.readCachedRemote(), this.readBundled()]);
        if (generation === this.generation) {
            this.checkedAt = Math.max(this.checkedAt, cached?.fetchedAt ?? 0);
            this.bundledTime = bundled?.time ?? 0;
        }

        const candidates = [cached, bundled].filter((c) => c !== null);
        if (cached && bundled && bundled.time > cached.time) candidates.reverse();
        for (const candidate of candidates) {
            try {
                const index = this.adopt(candidate, generation);
                if (generation === this.generation) this.refreshIfDue();
                return index;
            } catch {
                // 內容損壞：改用另一份
            }
        }

        // 兩份都無法使用（理論上不會發生）：直接等待遠端版本
        if (generation === this.generation) await this.download();
        const loaded = this.current as Loaded | null;
        if (loaded) return loaded.index;
        throw new Error("股票資料庫載入失敗");
    }

    /** 建立索引；reset() 之後才完成的舊載入只回傳給原本的呼叫者，不影響目前狀態 */
    private adopt(candidate: Candidate, generation: number): StockIndex {
        if (!isStockDatabase(candidate.json)) throw new Error("股票資料庫格式錯誤");
        const index = new StockIndex(candidate.json);
        if (generation === this.generation) this.current = { index, generatedAt: candidate.generatedAt, categoriesAt: candidate.categoriesAt, fetchedAt: candidate.fetchedAt };
        return index;
    }

    /** 超過 TTL 且最近沒有嘗試過時，安排一次背景下載 */
    private refreshIfDue(): void {
        if (this.refreshing || this.refreshTimer !== null) return;
        const now = this.deps.now();
        if (now - this.checkedAt <= this.deps.ttlMs) return;
        if (now - this.lastAttemptAt < Math.min(RETRY_AFTER_MS, this.deps.ttlMs)) return;
        const delay = this.deps.refreshDelayMs ?? 0;
        if (delay <= 0) void this.download();
        else this.refreshTimer = setTimeout(() => void this.download(), delay);
    }

    private clearTimer(): void {
        if (this.refreshTimer !== null) clearTimeout(this.refreshTimer);
        this.refreshTimer = null;
    }

    /** 下載遠端版本；成功後替換目前索引並寫入快取。不拋錯，回傳是否取得有效版本 */
    private download(): Promise<boolean> {
        if (this.refreshing) return this.refreshing;
        this.clearTimer();
        this.lastAttemptAt = this.deps.now();
        const controller = new AbortController();
        this.refreshAbort = controller;
        const refreshing = this.fetchRemote(controller).finally(() => {
            if (this.refreshing === refreshing) this.refreshing = null;
        });
        this.refreshing = refreshing;
        return refreshing;
    }

    private async fetchRemote(controller: AbortController): Promise<boolean> {
        const generation = this.generation;
        const timer = setTimeout(() => controller.abort(), this.deps.timeoutMs);
        try {
            const res = await this.deps.fetch(this.deps.remoteUrl, { signal: controller.signal, cache: "no-cache" });
            if (!res.ok) return false;
            // 被重新導向到其他主機的內容不採用
            if (res.redirected && new URL(res.url).hostname !== new URL(this.deps.remoteUrl).hostname) return false;
            const text = await res.text();
            clearTimeout(timer);
            if (generation !== this.generation) return false;

            const at = this.deps.now();
            const remote = parseCandidate(text, at); // 驗證失敗會拋錯，不會採用也不會寫入快取
            // 遠端比內建版本舊（例如剛升級、main 尚未更新）：保留內建版本，但仍記錄已檢查過
            if (!this.current || remote.time >= this.bundledTime) this.adopt(remote, generation);
            this.checkedAt = at;
            await this.writeCachedRemote(text, at);
            return true;
        } catch {
            // 遠端更新失敗不影響目前使用的版本
            return false;
        } finally {
            clearTimeout(timer);
        }
    }

    private async readBundled(): Promise<Candidate | null> {
        try {
            const res = await this.deps.fetch(this.deps.bundledUrl);
            return res.ok ? parseCandidate(await res.text(), null) : null;
        } catch {
            return null;
        }
    }

    /**
     * 寫入快取供下次使用。Cache Storage 卡住時不再等待（寫入仍可能在背景完成），
     * 否則 refreshing 不會被清除，之後的更新、以及內建版失敗時的載入都會一直等待。
     */
    private async writeCachedRemote(text: string, at: number): Promise<void> {
        if (!this.deps.caches) return;
        const limit = this.deps.persistTimeoutMs ?? PERSIST_TIMEOUT_MS;
        try {
            const store = await settleWithin(this.deps.caches.open(this.cacheName), limit);
            if (!store) return;
            const res = new Response(text, { headers: { "content-type": "application/json", [AT_HEADER]: String(at) } });
            // 約 2MB，與讀取相同給較寬裕的時間
            await settleWithin(store.put(this.deps.remoteUrl, res), limit * 5);
        } catch {
            // 無法寫入快取：這次仍使用已下載的版本
        }
    }

    /** 讀取快取的遠端版本；Cache Storage 卡住或內容損壞時直接放棄（改用內建版本），不阻塞查詢 */
    private async readCachedRemote(): Promise<Candidate | null> {
        const limit = this.deps.persistTimeoutMs ?? PERSIST_TIMEOUT_MS;
        try {
            if (!this.deps.caches) return null;
            const store = await settleWithin(this.deps.caches.open(this.cacheName), limit);
            const res = store ? await settleWithin(store.match(this.deps.remoteUrl), limit) : null;
            if (!res) return null;
            const at = Number(res.headers.get(AT_HEADER));
            // 2MB 文字讀取給較寬裕的時間
            const text = await settleWithin(res.text(), limit * 5);
            return text === null ? null : parseCandidate(text, Number.isFinite(at) ? at : 0);
        } catch {
            return null;
        }
    }
}
