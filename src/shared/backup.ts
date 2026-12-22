/**
 * ============================================================================
 * 💾 設定與使用者資料的備份（純函式）
 * ============================================================================
 *
 * - 匯出：以白名單組出內容。FinMind Token 屬於機密，任何情況都不會寫入備份檔
 * - 匯入：檔案視為不可信輸入。限制大小、只接受白名單欄位，並沿用既有的正規化函式
 *
 * 讀寫 chrome.storage 與確認流程在設定頁（src/options/backup.ts）。
 */

import type { UiSettings } from "./types";
import { LIMITS, LOCAL_KEYS, NOTE_KEY_PREFIX, STOCK_ID_PATTERN, SYNC_KEYS } from "./constants";
import { normalizeIdList, normalizePosition, normalizeSections, normalizeTheme, settingsFromStorage } from "./settings";
import { normalizeNote, normalizeStockRefs } from "./userdata";
import type { StockRef } from "./userdata";
import { isUsableShortcut, normalizeShortcut } from "../utils/shortcut";

export const BACKUP_APP = "fugle-integrator";
/** 檔案格式版本；格式不相容時遞增 */
export const BACKUP_VERSION = 1;
/**
 * 匯入檔案大小上限。
 * 📌 chrome.storage.local 最多約 10 MB，上限需略大於此，自己匯出的檔案才一定能再匯入。
 */
export const BACKUP_MAX_BYTES = 12 * 1024 * 1024;

/** 清單類設定最多保留幾項（實際區塊與連結遠少於此，避免惡意檔案塞入大量內容） */
const MAX_SETTING_ITEMS = 100;

type Stored = Record<string, unknown>;

export interface BackupFile {
    app: typeof BACKUP_APP;
    version: number;
    /** 匯出時間（ISO 字串） */
    exportedAt: string;
    settings: UiSettings;
    watchlist: StockRef[];
    recentStocks: StockRef[];
    /** 股票代碼 → 筆記內容 */
    notes: Record<string, string>;
}

/** 通過驗證的匯入內容；檔案中沒有的部分為 undefined（匯入時不更動） */
export interface BackupData {
    exportedAt: string | null;
    settings: Partial<UiSettings>;
    watchlist?: StockRef[];
    recentStocks?: StockRef[];
    notes?: Record<string, string>;
    /** 因無法辨識或格式不符而略過的項目數 */
    ignored: number;
}

export type ParseResult = { ok: true; data: BackupData } | { ok: false; error: string };

/** replace：以檔案內容取代所有筆記；merge：保留目前的筆記，只加入還沒有筆記的個股 */
export type NotesMode = "replace" | "merge";

const isRecord = (v: unknown): v is Stored => typeof v === "object" && v !== null && !Array.isArray(v);

/** 由 chrome.storage.local 的內容取出所有筆記 */
function notesFromStorage(local: Stored): Record<string, string> {
    const notes: Record<string, string> = {};
    for (const key of Object.keys(local).sort()) {
        if (!key.startsWith(NOTE_KEY_PREFIX)) continue;
        const code = key.slice(NOTE_KEY_PREFIX.length);
        const note = normalizeNote(local[key]);
        if (STOCK_ID_PATTERN.test(code) && note) notes[code] = note;
    }
    return notes;
}

// ============================================================================
// 📤 匯出
// ============================================================================

export function buildBackup(local: Stored, sync: Stored, now: Date): BackupFile {
    return {
        app: BACKUP_APP,
        version: BACKUP_VERSION,
        exportedAt: now.toISOString(),
        settings: settingsFromStorage(local, sync, SYNC_KEYS.shortcut),
        watchlist: normalizeStockRefs(local[LOCAL_KEYS.watchlist], LIMITS.watchlist),
        recentStocks: normalizeStockRefs(local[LOCAL_KEYS.recentStocks], LIMITS.recentStocks),
        notes: notesFromStorage(local),
    };
}

// ============================================================================
// 📥 匯入
// ============================================================================

/** 正規化函式遇到不合法的值會回傳預設值；匯入時改為略過，避免壞掉的檔案把設定重設 */
const exact =
    <T>(normalize: (value: unknown) => T) =>
    (value: unknown): T | undefined => {
        const normalized = normalize(value);
        return normalized === value ? normalized : undefined;
    };

const bool = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);
const idList = (value: unknown): string[] | undefined => (Array.isArray(value) ? normalizeIdList(value).slice(0, MAX_SETTING_ITEMS) : undefined);

/** 可匯入的設定（白名單）；回傳 undefined 代表略過 */
const SETTING_PARSERS: { [K in keyof UiSettings]: (value: unknown) => UiSettings[K] | undefined } = {
    position: exact(normalizePosition),
    visible: bool,
    collapsed: bool,
    sections: (value) => (isRecord(value) ? Object.fromEntries(Object.entries(normalizeSections(value)).slice(0, MAX_SETTING_ITEMS)) : undefined),
    theme: exact(normalizeTheme),
    shortcut: (value) => (typeof value === "string" && value.length <= 50 && isUsableShortcut(value) ? (normalizeShortcut(value) ?? undefined) : undefined),
    hiddenLinks: idList,
    sectionOrder: idList,
    hiddenSections: idList,
    autoRefresh: bool,
};

const TOP_LEVEL_KEYS = new Set(["app", "version", "exportedAt", "settings", "watchlist", "recentStocks", "notes"]);

/**
 * 解析並驗證備份檔內容。
 * @param rejectShortcut 不接受的快捷鍵（例如瀏覽器保留的組合）
 */
export function parseBackup(text: string, rejectShortcut: (shortcut: string) => boolean = () => false): ParseResult {
    if (text.length > BACKUP_MAX_BYTES) return { ok: false, error: "檔案過大，不是有效的備份檔" };
    let raw: unknown;
    try {
        raw = JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch {
        return { ok: false, error: "檔案內容不是有效的 JSON" };
    }
    if (!isRecord(raw) || raw.app !== BACKUP_APP) return { ok: false, error: "這不是富果整合器的備份檔" };
    if (typeof raw.version !== "number" || !Number.isInteger(raw.version) || raw.version < 1) return { ok: false, error: "備份檔缺少版本資訊" };
    if (raw.version > BACKUP_VERSION) return { ok: false, error: "此備份檔由較新版本的擴充功能建立，請先更新擴充功能" };

    let ignored = Object.keys(raw).filter((key) => !TOP_LEVEL_KEYS.has(key)).length;

    const settings: Partial<UiSettings> = {};
    const assign = <K extends keyof UiSettings>(key: K, value: unknown): void => {
        const parsed = SETTING_PARSERS[key](value);
        if (parsed === undefined || (key === "shortcut" && rejectShortcut(parsed as string))) ignored++;
        else settings[key] = parsed;
    };
    if (isRecord(raw.settings)) {
        for (const [key, value] of Object.entries(raw.settings)) {
            if (Object.hasOwn(SETTING_PARSERS, key)) assign(key as keyof UiSettings, value);
            else ignored++;
        }
    } else if (raw.settings !== undefined) ignored++;

    const stockRefs = (value: unknown, limit: number): StockRef[] | undefined => {
        if (value === undefined) return undefined;
        if (!Array.isArray(value)) {
            ignored++;
            return undefined;
        }
        const refs = normalizeStockRefs(value, limit);
        ignored += value.length - refs.length;
        return refs;
    };
    const watchlist = stockRefs(raw.watchlist, LIMITS.watchlist);
    const recentStocks = stockRefs(raw.recentStocks, LIMITS.recentStocks);

    let notes: Record<string, string> | undefined;
    if (isRecord(raw.notes)) {
        notes = {};
        for (const [code, value] of Object.entries(raw.notes)) {
            const note = normalizeNote(value);
            // 代碼格式只允許英數字，"__proto__" 等特殊鍵也會在此排除
            if (STOCK_ID_PATTERN.test(code) && note) notes[code] = note;
            else ignored++;
        }
    } else if (raw.notes !== undefined) ignored++;

    if (Object.keys(settings).length === 0 && !watchlist && !recentStocks && !notes) return { ok: false, error: "備份檔中沒有可匯入的內容" };

    const exportedAt = typeof raw.exportedAt === "string" && Number.isFinite(Date.parse(raw.exportedAt)) ? raw.exportedAt : null;
    return { ok: true, data: { exportedAt, settings, ...(watchlist ? { watchlist } : {}), ...(recentStocks ? { recentStocks } : {}), ...(notes ? { notes } : {}), ignored } };
}

export interface BackupSummary {
    settings: number;
    /** null：檔案中沒有這個部分，不會更動 */
    watchlist: { incoming: number; current: number } | null;
    recentStocks: { incoming: number; current: number } | null;
    notes: { incoming: number; current: number; /** 兩邊都有、內容不同 */ conflicts: number } | null;
    ignored: number;
}

/** 匯入前的摘要：檔案內容與目前資料的比較 */
export function summarizeBackup(data: BackupData, local: Stored): BackupSummary {
    const count = (incoming: StockRef[] | undefined, key: string, limit: number): BackupSummary["watchlist"] => (incoming ? { incoming: incoming.length, current: normalizeStockRefs(local[key], limit).length } : null);
    const currentNotes = notesFromStorage(local);
    return {
        settings: Object.keys(data.settings).length,
        watchlist: count(data.watchlist, LOCAL_KEYS.watchlist, LIMITS.watchlist),
        recentStocks: count(data.recentStocks, LOCAL_KEYS.recentStocks, LIMITS.recentStocks),
        notes: data.notes
            ? {
                  incoming: Object.keys(data.notes).length,
                  current: Object.keys(currentNotes).length,
                  conflicts: Object.entries(data.notes).filter(([code, note]) => currentNotes[code] !== undefined && currentNotes[code] !== note).length,
              }
            : null,
        ignored: data.ignored,
    };
}

export interface RestorePlan {
    /** 寫入 chrome.storage.local */
    local: Stored;
    /** 從 chrome.storage.local 刪除（只會是筆記） */
    remove: string[];
    /** 寫入 chrome.storage.sync */
    sync: Stored;
}

/** 計算匯入要寫入與刪除的內容；檔案中沒有的部分不更動 */
export function planRestore(data: BackupData, local: Stored, notesMode: NotesMode): RestorePlan {
    const plan: RestorePlan = { local: {}, remove: [], sync: {} };
    for (const [key, value] of Object.entries(data.settings) as Array<[keyof UiSettings, unknown]>) {
        if (key === "shortcut") plan.sync[SYNC_KEYS.shortcut] = value;
        else plan.local[LOCAL_KEYS[key]] = value;
    }
    if (data.watchlist) plan.local[LOCAL_KEYS.watchlist] = data.watchlist;
    if (data.recentStocks) plan.local[LOCAL_KEYS.recentStocks] = data.recentStocks;
    if (data.notes) {
        const incoming = data.notes;
        const current = notesFromStorage(local);
        for (const [code, note] of Object.entries(incoming)) {
            if (notesMode === "replace" || current[code] === undefined) plan.local[`${NOTE_KEY_PREFIX}${code}`] = note;
        }
        if (notesMode === "replace") plan.remove = Object.keys(current).filter((code) => incoming[code] === undefined).map((code) => `${NOTE_KEY_PREFIX}${code}`);
    }
    return plan;
}
