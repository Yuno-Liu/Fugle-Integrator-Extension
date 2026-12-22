/**
 * ============================================================================
 * 📡 content script / options ↔ background 訊息協定
 * ============================================================================
 *
 * content script 只能指定「要哪一份資料、哪一檔股票」，
 * 實際網址、快取策略與 Token 一律由 background 決定，
 * background 因此不會成為任意網址的代理，Token 也不會進入網頁環境。
 */

import type { AlertSummary, Announcement, BasicInfo, CapacityItem, CategoryType, CompareItem, DividendItem, EtfHolding, HoldersSummary, MajorSummary, MarginDay, MarketSnapshot, QuarterItem, RatingItem, RelatedGroups, RelatedStock, Relations, RevenueMonth, SearchResults, StockDbStatus, ValuationHistory } from "./types";
import { LIMITS, STOCK_ID_PATTERN } from "./constants";

/** 各資料集的回傳型別 */
export interface DatasetMap {
    basic: BasicInfo | null;
    industry: string[];
    concept: string[];
    group: string[];
    relations: Relations;
    ratings: RatingItem[];
    etf: EtfHolding[];
    capacity: CapacityItem[];
    major: MajorSummary;
    market: MarketSnapshot;
    revenue: RevenueMonth[];
    dividends: DividendItem[];
    margin: MarginDay[];
    /** 近 5 年沒有任何估值資料時為 null */
    valuation: ValuationHistory | null;
    quarterly: QuarterItem[];
    /** 以下三項需使用者授權；未授權時錯誤代碼為 "permission" */
    alerts: AlertSummary;
    holders: HoldersSummary | null;
    announcements: Announcement[];
}

export type DatasetName = keyof DatasetMap;

export const DATASET_NAMES: readonly DatasetName[] = ["basic", "industry", "concept", "group", "relations", "ratings", "etf", "capacity", "major", "market", "revenue", "dividends", "margin", "valuation", "quarterly", "alerts", "holders", "announcements"];

export type Request =
    | { type: "dataset"; name: DatasetName; stockId: string; force?: boolean; freshAfter?: number }
    | { type: "related"; stockId: string; extra: Partial<Record<CategoryType, string[]>>; limit: number }
    | { type: "category"; categoryType: CategoryType; name: string; exclude?: string }
    | { type: "search"; query: string }
    /** 查詢多檔個股的名稱（自選、最近瀏覽）；查無者略過 */
    | { type: "stocks"; codes: string[] }
    /** 多檔並排比較 */
    | { type: "compare"; codes: string[] }
    | { type: "dbStatus" }
    /** 立即從 GitHub 下載最新的股票資料庫 */
    | { type: "refreshDb" }
    | { type: "clearCache" }
    /** 確認已儲存的 FinMind Token 是否有效（Token 由 background 自行讀取，不放在訊息中） */
    | { type: "checkToken" }
    | { type: "openOptions" }
    | { type: "ping" };

/** 資料附帶的快取資訊 */
export interface Meta {
    /** 資料取得時間（epoch ms） */
    fetchedAt: number;
    /** 是否因網路失敗而回傳過期快取 */
    stale: boolean;
}

export interface ResponseMap {
    dataset: { data: unknown; meta: Meta };
    related: RelatedGroups;
    category: RelatedStock[];
    search: SearchResults;
    stocks: RelatedStock[];
    compare: CompareItem[];
    dbStatus: StockDbStatus;
    /** updated：是否成功取得遠端版本 */
    refreshDb: { updated: boolean; status: StockDbStatus };
    clearCache: { cleared: true };
    /** 無法判斷（連線失敗、額度用盡）時以錯誤回報 */
    checkToken: { valid: boolean };
    openOptions: { opened: true };
    ping: { version: string };
}

/**
 * 回應格式。失敗時 code 為機器可判讀的錯誤類型：
 * http-<狀態碼>、timeout、payload、network、permission（選用功能未授權）、invalid、unknown
 */
export type Response<T> = { ok: true; data: T } | { ok: false; error: string; code?: string };

const CATEGORY_SET = new Set<string>(["概念", "產業", "集團"]);

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 500 && v.every((s) => typeof s === "string" && s.length <= 100);

/**
 * 驗證收到的訊息格式（background 端使用）。
 * 不合法時回傳 null。
 */
export function parseRequest(value: unknown): Request | null {
    if (typeof value !== "object" || value === null) return null;
    const v = value as Record<string, unknown>;
    const stockOk = (s: unknown): s is string => typeof s === "string" && STOCK_ID_PATTERN.test(s);

    switch (v.type) {
        case "dataset":
            if (!stockOk(v.stockId) || typeof v.name !== "string" || !(DATASET_NAMES as readonly string[]).includes(v.name)) return null;
            return { type: "dataset", name: v.name as DatasetName, stockId: v.stockId, force: v.force === true, ...(typeof v.freshAfter === "number" && Number.isFinite(v.freshAfter) ? { freshAfter: v.freshAfter } : {}) };
        case "related": {
            if (!stockOk(v.stockId) || typeof v.limit !== "number" || !Number.isFinite(v.limit) || v.limit < 1 || v.limit > 500) return null;
            const extraIn = (typeof v.extra === "object" && v.extra !== null ? v.extra : {}) as Record<string, unknown>;
            const extra: Partial<Record<CategoryType, string[]>> = {};
            for (const [k, list] of Object.entries(extraIn)) {
                if (CATEGORY_SET.has(k) && isStringArray(list)) extra[k as CategoryType] = list;
            }
            return { type: "related", stockId: v.stockId, extra, limit: Math.floor(v.limit) };
        }
        case "category":
            if (typeof v.categoryType !== "string" || !CATEGORY_SET.has(v.categoryType) || typeof v.name !== "string" || v.name.length > 100) return null;
            return { type: "category", categoryType: v.categoryType as CategoryType, name: v.name, exclude: stockOk(v.exclude) ? v.exclude : undefined };
        case "search":
            if (typeof v.query !== "string" || v.query.length > 100) return null;
            return { type: "search", query: v.query };
        case "stocks":
            if (!Array.isArray(v.codes) || v.codes.length > LIMITS.watchlist || !v.codes.every(stockOk)) return null;
            return { type: "stocks", codes: v.codes };
        case "compare":
            if (!Array.isArray(v.codes) || v.codes.length < 1 || v.codes.length > LIMITS.compare || !v.codes.every(stockOk)) return null;
            return { type: "compare", codes: [...new Set(v.codes)] };
        case "dbStatus":
        case "refreshDb":
        case "clearCache":
        case "checkToken":
        case "openOptions":
        case "ping":
            return { type: v.type };
        default:
            return null;
    }
}
