/**
 * ============================================================================
 * 📦 資料集服務
 * ============================================================================
 *
 * 每個資料集 = 網址 + 快取策略 + 解析器。
 * 同一資料集內的多個請求（例如 6 種關係、5 個主力區間、14 份全市場清單）一律並行，
 * 部分失敗時回傳可用的部分並記錄失敗數，全部失敗才拋出錯誤。
 */

import type { DatasetMap, DatasetName, Meta } from "../shared/messages";
import type { AlertSummary, Announcement, MajorPeriod, MarketSnapshot, Relations } from "../shared/types";
import { ALERT_STALE_MS, API, BLOCKED_TTL_MS, MAJOR_PERIODS, MARKET_LISTS, RELATION_TYPES, STALE_IF_ERROR_MS, TTL } from "../shared/constants";
import type { FinmindDataset, MarketListId, OptionalFeatureId, RelationKey } from "../shared/constants";
import { parseBasic, parseCapacity, parseEtfHoldings, parseNames, parseRatings, parseRelations } from "../core/esun";
import { parseDividends, parseMargin, parseQuarterly, parseRevenue, parseValuation } from "../core/finmind";
import { parseFinmindVolumes, summarizeMajor, toMajorPeriod, volumeForPeriod } from "../core/major";
import type { DailyVolume, MajorRaw } from "../core/major";
import { buildMarketSnapshot, indexMarketList } from "../core/market";
import type { MarketIndex } from "../core/market";
import { parseAnnouncements, parseTpexAttention, parseTpexDisposals, parseTwseAttention, parseTwseDisposals, pickDisposal } from "../core/official";
import { taipeiDate, taipeiParts } from "../core/session";
import { pad2 } from "../utils/format";
import { PermissionError } from "./cache";
import type { CacheResult, FetchPolicy, JsonCache, LoadOptions } from "./cache";
import { isSendableToken } from "./finmindToken";
import type { HoldersService } from "./holders";

export interface DatasetDeps {
    cache: JsonCache;
    now: () => number;
    /** 讀取使用者設定的 FinMind Token（可為空字串） */
    getFinmindToken: () => Promise<string>;
    /** 使用者是否已授權選用功能所需的網站 */
    hasPermission: (feature: OptionalFeatureId) => Promise<boolean>;
    holders: Pick<HoldersService, "get">;
}

export interface DatasetResult<T> {
    data: T;
    meta: Meta;
}

/** 合併多個結果的 meta：取最舊的取得時間，任一過期即標記 stale */
function mergeMeta(results: ReadonlyArray<CacheResult<unknown>>, now: number): Meta {
    if (results.length === 0) return { fetchedAt: now, stale: false };
    return {
        fetchedAt: Math.min(...results.map((r) => r.fetchedAt)),
        stale: results.some((r) => r.stale),
    };
}

function fulfilled<T>(settled: ReadonlyArray<PromiseSettledResult<T>>): T[] {
    return settled.filter((s): s is PromiseFulfilledResult<T> => s.status === "fulfilled").map((s) => s.value);
}

function firstError(settled: ReadonlyArray<PromiseSettledResult<unknown>>): unknown {
    return settled.find((s): s is PromiseRejectedResult => s.status === "rejected")?.reason ?? new Error("載入失敗");
}

export function createDatasetService(deps: DatasetDeps) {
    const { cache } = deps;

    const policy = (ttlMs: number, options: LoadOptions, extra: Partial<FetchPolicy> = {}): FetchPolicy => ({
        ttlMs,
        force: options.force === true,
        ...(options.freshAfter === undefined ? {} : { freshAfter: options.freshAfter }),
        staleIfErrorMs: STALE_IF_ERROR_MS,
        ...extra,
    });

    const single = async <T>(url: string, ttl: number, options: LoadOptions, parse: (json: unknown) => T, extra?: Partial<FetchPolicy>): Promise<DatasetResult<T>> => {
        const r = await cache.get(url, policy(ttl, options, extra), parse);
        return { data: r.value, meta: { fetchedAt: r.fetchedAt, stale: r.stale } };
    };

    async function relations(stockId: string, options: LoadOptions): Promise<DatasetResult<Relations>> {
        const keys = Object.keys(RELATION_TYPES) as RelationKey[];
        const settled = await Promise.allSettled(keys.map((k) => cache.get(API.relation(stockId, RELATION_TYPES[k]), policy(TTL.profile, options), parseRelations)));
        const ok = fulfilled(settled);
        if (ok.length === 0) throw firstError(settled);
        const data: Relations = { suppliers: [], customers: [], rivals: [], alliances: [], investOuts: [], investIns: [], failed: keys.length - ok.length };
        keys.forEach((k, i) => {
            const s = settled[i];
            if (s?.status === "fulfilled") data[k] = s.value.value;
        });
        return { data, meta: mergeMeta(ok, deps.now()) };
    }

    /** Token 選填；無效時不帶 Token 仍可取得資料，因此被拒絕時改為不帶 Token 重試 */
    async function finmindAuth(): Promise<Pick<FetchPolicy, "headers" | "anonymousRetry">> {
        const token = (await deps.getFinmindToken()).trim();
        return { headers: { accept: "application/json", ...(isSendableToken(token) ? { Authorization: `Bearer ${token}` } : {}) }, anonymousRetry: true };
    }

    async function finmindSeries(stockId: string, options: LoadOptions): Promise<DailyVolume[]> {
        const now = new Date(deps.now());
        const start = taipeiDate(new Date(now.getTime() - 60 * 86_400_000), "-");
        const end = taipeiDate(now, "-");
        const r = await cache.get(API.finmindVolume(stockId, start, end), policy(TTL.finmind, options, await finmindAuth()), parseFinmindVolumes);
        return r.value;
    }

    /** FinMind 個股資料集：起始日每天不同，因此以固定的鍵儲存，離線時仍可回退到先前的資料 */
    async function finmind<T>(dataset: FinmindDataset, stockId: string, startDate: string, ttl: number, options: LoadOptions, parse: (json: unknown) => T): Promise<DatasetResult<T>> {
        return single(API.finmind(dataset, stockId, startDate), ttl, options, parse, { ...(await finmindAuth()), cacheKey: API.finmind(dataset, stockId, "latest") });
    }

    /** 台北時間往前 months 個月的 1 日（YYYY-MM-DD） */
    const monthsAgo = (months: number): string => {
        const p = taipeiParts(new Date(deps.now()));
        const index = p.year * 12 + (p.month - 1) - months;
        return `${Math.floor(index / 12)}-${pad2((index % 12) + 1)}-01`;
    };
    const dayOffset = (days: number, sep: string): string => taipeiDate(new Date(deps.now() + days * 86_400_000), sep);

    async function major(stockId: string, options: LoadOptions): Promise<DatasetResult<DatasetMap["major"]>> {
        const settled = await Promise.allSettled(MAJOR_PERIODS.map((d) => cache.get(API.major(stockId, d), policy(TTL.chip, options), summarizeMajor)));
        const ok = fulfilled(settled);
        if (ok.length === 0) throw firstError(settled);

        const raws: Array<MajorRaw | null> = settled.map((s) => (s.status === "fulfilled" ? s.value.value : null));
        const periods: Array<MajorPeriod | null> = raws.map((raw, i) => (raw ? toMajorPeriod(raw, MAJOR_PERIODS[i] ?? 1) : null));

        const failedDays = new Set<number>(MAJOR_PERIODS.filter((_, i) => settled[i]?.status === "rejected"));

        // 玉山資料缺少區間成交量（V7）時，才以 FinMind 每日成交量作為備援
        const needFallback = raws.some((raw, i) => raw !== null && periods[i] === null);
        if (needFallback) {
            try {
                const series = await finmindSeries(stockId, options);
                raws.forEach((raw, i) => {
                    if (!raw || periods[i]) return;
                    const days = MAJOR_PERIODS[i] ?? 1;
                    periods[i] = toMajorPeriod(raw, days, volumeForPeriod(series, raw.date, days));
                });
            } catch {
                // 備援失敗：這些區間是「載入失敗」而不是沒有資料
                raws.forEach((raw, i) => {
                    if (raw && !periods[i]) failedDays.add(MAJOR_PERIODS[i] ?? 1);
                });
            }
        }
        return { data: { periods, failedDays: MAJOR_PERIODS.filter((d) => failedDays.has(d)) }, meta: mergeMeta(ok, deps.now()) };
    }

    /** 載入全市場清單的索引；清單已快取時不會送出請求，多檔比較共用同一次載入 */
    async function marketIndexes(options: LoadOptions): Promise<{ indexes: Record<MarketListId, MarketIndex | undefined>; meta: Meta }> {
        const date = taipeiDate(new Date(deps.now()));
        const ids = Object.keys(MARKET_LISTS) as MarketListId[];
        const settled = await Promise.allSettled(
            ids.map((id) => {
                const def = MARKET_LISTS[id];
                // 帶日期的清單以固定的快取鍵儲存：跨日後網路失敗仍可回退到最近一次成功的資料
                return cache.get(def.url(date), policy(def.ttl, options, { cacheKey: def.url("latest") }), (json) => indexMarketList(json, def.keyField));
            })
        );
        const ok = fulfilled(settled);
        if (ok.length === 0) throw firstError(settled);
        const indexes = {} as Record<MarketListId, MarketIndex | undefined>;
        ids.forEach((id, i) => {
            const s = settled[i];
            indexes[id] = s?.status === "fulfilled" ? s.value.value : undefined;
        });
        return { indexes, meta: mergeMeta(ok, deps.now()) };
    }

    async function market(stockId: string, options: LoadOptions): Promise<DatasetResult<MarketSnapshot>> {
        const { indexes, meta } = await marketIndexes(options);
        return { data: buildMarketSnapshot(stockId, indexes), meta };
    }

    /** 未授權時直接回報，不送出任何請求（也不使用先前授權時留下的快取） */
    async function requirePermission(feature: OptionalFeatureId): Promise<void> {
        if (!(await deps.hasPermission(feature))) throw new PermissionError();
    }

    /** 注意 / 處置：上市與上櫃各兩個來源，任一失敗都計入 failed */
    async function alerts(stockId: string, options: LoadOptions): Promise<DatasetResult<AlertSummary>> {
        await requirePermission("alerts");
        const p = policy(TTL.alerts, options, { staleIfErrorMs: ALERT_STALE_MS });
        const today = dayOffset(0, "");
        // 處置查詢往後 14 天以涵蓋即將開始者；注意股票往前 14 天以跨過春節等長假
        const [twseDisposal, tpexDisposal, twseAttention, tpexAttention] = await Promise.allSettled([
            cache.get(API.twseDisposal(today, dayOffset(14, "")), p, parseTwseDisposals),
            cache.get(API.tpexDisposal, p, parseTpexDisposals),
            cache.get(API.twseAttention(dayOffset(-14, ""), today), p, parseTwseAttention),
            cache.get(API.tpexAttention, p, parseTpexAttention),
        ]);
        const all = [twseDisposal, tpexDisposal, twseAttention, tpexAttention];
        const ok = fulfilled<CacheResult<unknown>>(all);
        if (ok.length === 0) throw firstError(all);
        const disposals = fulfilled([twseDisposal, tpexDisposal]).flatMap((r) => r.value.get(stockId) ?? []);
        const attention = fulfilled([twseAttention, tpexAttention]).map((r) => r.value.get(stockId)).find((a) => a !== undefined);
        const data: AlertSummary = {
            disposal: pickDisposal(disposals, dayOffset(0, "-")),
            attention: attention ?? null,
            disposalFailed: twseDisposal.status === "rejected" || tpexDisposal.status === "rejected",
            failed: all.length - ok.length,
        };
        return { data, meta: mergeMeta(ok, deps.now()) };
    }

    /** 重大訊息：一檔股票只會出現在上市或上櫃其中一份 */
    async function announcements(stockId: string, options: LoadOptions): Promise<DatasetResult<Announcement[]>> {
        await requirePermission("announcements");
        const settled = await Promise.allSettled([API.twseAnnouncements, API.tpexAnnouncements].map((url) => cache.get(url, policy(TTL.announcements, options), parseAnnouncements)));
        const ok = fulfilled(settled);
        const data = ok.flatMap((r) => r.value.get(stockId) ?? []);
        // 找不到且有來源失敗時無法判斷是否真的沒有公告，回報錯誤而不是空清單
        if (data.length === 0 && ok.length < settled.length) throw firstError(settled);
        // 過期的清單會漏掉之後的公告，找不到時同樣無法判斷
        if (data.length === 0 && ok.some((r) => r.stale)) throw new Error("來源暫時無法連線，無法確認是否有重大訊息");
        return { data, meta: mergeMeta(ok, deps.now()) };
    }

    async function holders(stockId: string, options: LoadOptions): Promise<DatasetResult<DatasetMap["holders"]>> {
        await requirePermission("holders");
        return deps.holders.get(stockId, options);
    }

    const handlers: { [K in DatasetName]: (stockId: string, options: LoadOptions) => Promise<DatasetResult<DatasetMap[K]>> } = {
        basic: (s, f) => single(API.basic(s), TTL.profile, f, parseBasic),
        industry: (s, f) => single(API.industry(s), TTL.profile, f, parseNames),
        concept: (s, f) => single(API.concept(s), TTL.profile, f, parseNames),
        group: (s, f) => single(API.group(s), TTL.profile, f, parseNames),
        relations,
        ratings: (s, f) => single(API.ratings(s), TTL.ratings, f, parseRatings),
        // 不附帶使用者在 FindBillion 的 Cookie（隱私）；被 Cloudflare 擋下時由畫面提供前往原站的連結
        etf: (s, f) => single(API.etfHolding(s), TTL.etf, f, parseEtfHoldings, { failureTtlMs: BLOCKED_TTL_MS }),
        capacity: (s, f) => single(API.capacity(s), TTL.profile, f, parseCapacity),
        major,
        market,
        // 顯示 24 個月；最早一個月的累計年增需要前一年 1 月起的資料，最多往前 48 個月
        revenue: (s, f) => finmind("TaiwanStockMonthRevenue", s, monthsAgo(48), TTL.revenue, f, parseRevenue),
        dividends: (s, f) => finmind("TaiwanStockDividend", s, monthsAgo(120), TTL.dividends, f, parseDividends),
        // 20 個交易日；往前 45 天以跨過春節長假
        margin: (s, f) => finmind("TaiwanStockMarginPurchaseShortSale", s, dayOffset(-45, "-"), TTL.margin, f, parseMargin),
        valuation: (s, f) => finmind("TaiwanStockPER", s, monthsAgo(60), TTL.valuation, f, parseValuation),
        // 8 季；最新一季最晚於季末後 3 個月公布
        quarterly: (s, f) => finmind("TaiwanStockFinancialStatements", s, monthsAgo(30), TTL.quarterly, f, parseQuarterly),
        alerts,
        holders,
        announcements,
    };

    return {
        get<K extends DatasetName>(name: K, stockId: string, options: LoadOptions = {}): Promise<DatasetResult<DatasetMap[K]>> {
            return handlers[name](stockId, options);
        },
        /** 多檔的市場快照（順序與輸入相同）；全市場清單只載入一次 */
        async snapshots(stockIds: readonly string[]): Promise<MarketSnapshot[]> {
            const { indexes } = await marketIndexes({});
            return stockIds.map((id) => buildMarketSnapshot(id, indexes));
        },
    };
}

export type DatasetService = ReturnType<typeof createDatasetService>;
