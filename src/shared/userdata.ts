/**
 * ============================================================================
 * ⭐ 使用者資料：自選清單、個股筆記、最近瀏覽
 * ============================================================================
 *
 * 全部只存在本機的 chrome.storage.local，不會送往任何伺服器。
 * 富果頁面、彈出視窗、設定頁共用；其他分頁的變更以 onUserDataChanged 通知。
 */

import { LIMITS, LOCAL_KEYS, NOTE_KEY_PREFIX, STOCK_ID_PATTERN } from "./constants";

export interface StockRef {
    code: string;
    name: string;
}

/** 變更通知；note 為筆記有變動的股票代碼 */
export interface UserDataChange {
    watchlist: boolean;
    recentStocks: boolean;
    notes: string[];
}

const noteKey = (code: string): string => `${NOTE_KEY_PREFIX}${code}`;

/** 驗證並正規化個股清單：去除重複、格式不符與超過上限者 */
export function normalizeStockRefs(value: unknown, limit: number): StockRef[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const out: StockRef[] = [];
    for (const item of value) {
        if (typeof item !== "object" || item === null) continue;
        const { code, name } = item as Record<string, unknown>;
        if (typeof code !== "string" || !STOCK_ID_PATTERN.test(code) || seen.has(code)) continue;
        seen.add(code);
        out.push({ code, name: typeof name === "string" && name.trim() ? name.trim().slice(0, 40) : code });
        if (out.length >= limit) break;
    }
    return out;
}

export const normalizeNote = (value: unknown): string => (typeof value === "string" ? value.trim().slice(0, LIMITS.noteLength) : "");

/** 讀取→修改→寫入期間鎖定，避免多個分頁同時修改時遺失其中一筆 */
async function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const locks = globalThis.navigator?.locks;
    return locks ? ((await locks.request("fi-userdata", fn)) as T) : fn();
}

async function readRefs(key: string, limit: number): Promise<StockRef[]> {
    const stored = await chrome.storage.local.get(key);
    return normalizeStockRefs(stored[key], limit);
}

export const loadWatchlist = (): Promise<StockRef[]> => readRefs(LOCAL_KEYS.watchlist, LIMITS.watchlist);

/** 加入或移除自選，回傳操作後是否在自選中；清單已滿時拋出錯誤 */
export function setWatched(stock: StockRef, watched: boolean): Promise<boolean> {
    return exclusive(async () => {
        const list = await loadWatchlist();
        const exists = list.some((s) => s.code === stock.code);
        if (exists === watched) return watched;
        if (watched && list.length >= LIMITS.watchlist) throw new Error(`自選最多 ${LIMITS.watchlist} 檔`);
        const next = watched ? [...list, { code: stock.code, name: stock.name }] : list.filter((s) => s.code !== stock.code);
        await chrome.storage.local.set({ [LOCAL_KEYS.watchlist]: next });
        return watched;
    });
}

export const loadRecentStocks = (): Promise<StockRef[]> => readRefs(LOCAL_KEYS.recentStocks, LIMITS.recentStocks);

/** 記錄瀏覽過的個股（最新的在最前面） */
export function addRecentStock(stock: StockRef): Promise<void> {
    return exclusive(async () => {
        const list = await loadRecentStocks();
        if (list[0]?.code === stock.code && list[0].name === stock.name) return;
        const next = [{ code: stock.code, name: stock.name }, ...list.filter((s) => s.code !== stock.code)].slice(0, LIMITS.recentStocks);
        await chrome.storage.local.set({ [LOCAL_KEYS.recentStocks]: next });
    });
}

export const clearRecentStocks = (): Promise<void> => exclusive(() => chrome.storage.local.remove(LOCAL_KEYS.recentStocks));

export async function loadNote(code: string): Promise<string> {
    const stored = await chrome.storage.local.get(noteKey(code));
    return normalizeNote(stored[noteKey(code)]);
}

/** 儲存筆記；內容為空時刪除 */
export async function saveNote(code: string, text: string): Promise<void> {
    if (!STOCK_ID_PATTERN.test(code)) return;
    const note = normalizeNote(text);
    if (note) await chrome.storage.local.set({ [noteKey(code)]: note });
    else await chrome.storage.local.remove(noteKey(code));
}

/** 監聽使用者資料變更（含本分頁自己的寫入），回傳取消監聽的函式 */
export function onUserDataChanged(listener: (change: UserDataChange) => void): () => void {
    const handler = (changes: Record<string, chrome.storage.StorageChange>, area: string): void => {
        if (area !== "local") return;
        const keys = Object.keys(changes);
        const change: UserDataChange = {
            watchlist: keys.includes(LOCAL_KEYS.watchlist),
            recentStocks: keys.includes(LOCAL_KEYS.recentStocks),
            notes: keys.filter((k) => k.startsWith(NOTE_KEY_PREFIX)).map((k) => k.slice(NOTE_KEY_PREFIX.length)),
        };
        if (change.watchlist || change.recentStocks || change.notes.length > 0) listener(change);
    };
    chrome.storage.onChanged.addListener(handler);
    return () => chrome.storage.onChanged.removeListener(handler);
}
