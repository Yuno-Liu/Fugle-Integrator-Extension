/**
 * ============================================================================
 * 🧩 資訊卡區塊定義
 * ============================================================================
 *
 * 每個區塊獨立載入、獨立顯示（不必等全部資料到齊），失敗時可單獨重試。
 * 區塊 id 與預設展開狀態沿用舊版，使用者先前的折疊偏好會被保留。
 */

import type { DatasetMap, DatasetName } from "../shared/messages";
import type { CategoryType, RelatedGroups } from "../shared/types";
import { LIMITS } from "../shared/constants";
import type { OptionalFeatureId } from "../shared/constants";
import { epochDayMonthsAgo, taipeiParts } from "../core/session";
import {
    announcementsContent,
    basicContent,
    capacityContent,
    continuousContent,
    continuousMeta,
    dividendContent,
    dividendMeta,
    emptyBlock,
    etfContent,
    etfUnavailable,
    financeContent,
    holdersContent,
    holdersMeta,
    investContent,
    majorContent,
    majorMeta,
    marginContent,
    marginMeta,
    ratingContent,
    ratingMeta,
    relatedContent,
    relationContent,
    relationMeta,
    revenueContent,
    revenueMeta,
    valuationContent,
    valuationMeta,
} from "../ui/components";
import type { SafeHtml } from "../utils/html";
import { fmtPercent } from "../utils/format";
import { ApiError } from "./api";

export interface SectionLoadContext {
    stockId: string;
    data<K extends DatasetName>(name: K): Promise<DatasetMap[K]>;
    related(extra: Partial<Record<CategoryType, string[]>>): Promise<RelatedGroups>;
    /** 目前股價（即時從頁面讀取） */
    price(): number | null;
    now(): Date;
}

export interface SectionView {
    content: SafeHtml | null;
    meta?: string;
    /** 部分失敗的資料集：內容仍會顯示，區塊底部另外提示並提供重試（重試時會重抓這些資料集） */
    failed?: DatasetName[];
}

export interface SectionDef {
    id: string;
    title: string;
    icon: string;
    defaultOpen: boolean;
    /** 無資料時的提示；未設定則整個區塊隱藏 */
    emptyText?: string;
    /** 內容依目前股價計算（股價出現或變動時會重新渲染） */
    usesPrice?: boolean;
    /** 收合時不載入資料，第一次展開才載入（節省請求、不把瀏覽的股票送給第三方） */
    lazy?: boolean;
    /** 需要授權的選用功能；未授權（錯誤代碼 "permission"）時整個區塊隱藏 */
    feature?: OptionalFeatureId;
    load(c: SectionLoadContext): Promise<SectionView>;
}

/**
 * 平行載入多個資料集：成功的放入 data，失敗的名稱列在 failed。
 * 全部失敗時拋出第一個錯誤（整個區塊顯示錯誤與重試）。
 */
async function loadParts<K extends DatasetName>(c: SectionLoadContext, names: readonly K[]): Promise<{ data: Partial<Pick<DatasetMap, K>>; failed: DatasetName[] }> {
    const settled = await Promise.allSettled(names.map((name) => c.data(name)));
    const data: Partial<Pick<DatasetMap, K>> = {};
    const failed: DatasetName[] = [];
    let firstError: unknown;
    settled.forEach((result, i) => {
        const name = names[i] as K;
        if (result.status === "fulfilled") data[name] = result.value;
        else {
            if (failed.length === 0) firstError = result.reason;
            failed.push(name);
        }
    });
    if (failed.length === names.length) throw firstError;
    return { data, failed };
}

/** 附上部分失敗的資料集。📌 有來源失敗時不可讓區塊因「沒有內容」而整個隱藏，否則看起來像沒有資料 */
function withFailed(view: SectionView, failed: readonly DatasetName[]): SectionView {
    if (failed.length === 0) return view;
    return { ...view, content: view.content ?? emptyBlock("部分來源載入失敗，目前沒有可顯示的內容"), failed: [...failed] };
}

/** ETF、ETN、REITs 等代碼皆以 0 開頭（一般股票為 1～9），沒有月營收等公司資料 */
const isFundCode = (stockId: string): boolean => stockId.startsWith("0");

/** 沒有資料時：一般股票說明原因；ETF 等不適用的標的隱藏整個區塊 */
const emptyForStock = (stockId: string, message: string): SafeHtml | null => (isFundCode(stockId) ? null : emptyBlock(message));

const ratingCutoff = (now: Date): number => epochDayMonthsAgo(taipeiParts(now), LIMITS.ratingMonths);

/**
 * 預設順序：基本資料 → 籌碼（主力、連續買賣超、融資融券）→ 財務（指標、營收、估值、股利）→ 大戶持股 → 公告與評等 → 關係企業 → 參考清單。
 * 📌 lazy 區塊都設定 emptyText：展開後若沒有資料要說明原因，不可讓使用者點開的區塊直接消失。
 */
export const SECTIONS: readonly SectionDef[] = [
    {
        id: "basic",
        title: "基本資料",
        icon: "📝",
        defaultOpen: true,
        async load(c) {
            const { data, failed } = await loadParts(c, ["basic", "industry", "concept"]);
            return withFailed({ content: basicContent(data.basic ?? null, data.industry ?? [], data.concept ?? []), meta: (data.industry ?? []).join("、") }, failed);
        },
    },
    {
        id: "major",
        title: "主力買賣",
        icon: "💼",
        defaultOpen: true,
        emptyText: "暫無主力買賣資料",
        async load(c) {
            const major = await c.data("major");
            return withFailed({ content: majorContent(major), meta: majorMeta(major) }, major.failedDays?.length ? ["major"] : []);
        },
    },
    {
        id: "continuous",
        title: "連續買賣超",
        icon: "🏛️",
        defaultOpen: true,
        async load(c) {
            const market = await c.data("market");
            return withFailed({ content: continuousContent(market), meta: continuousMeta(market) }, market.failed > 0 ? ["market"] : []);
        },
    },
    {
        id: "margin",
        title: "融資融券",
        icon: "🏦",
        defaultOpen: true,
        async load(c) {
            const margin = await c.data("margin");
            return { content: marginContent(margin) ?? emptyForStock(c.stockId, "來源沒有融資融券資料，此標的可能不適用信用交易"), meta: marginMeta(margin) };
        },
    },
    {
        id: "finance",
        title: "財務指標",
        icon: "💹",
        defaultOpen: true,
        usesPrice: true,
        async load(c) {
            const { data, failed } = await loadParts(c, ["market", "basic"]);
            const market = data.market ?? null;
            const pe = market?.pe.value;
            const dy = market?.dividendYield.value;
            // 玉山以 0 表示本益比不適用（近四季虧損），不顯示
            const meta = [pe !== null && pe !== undefined && pe > 0 ? `PE ${pe.toFixed(2)}` : null, dy !== null && dy !== undefined ? `殖利率 ${fmtPercent(dy, 2)}` : null].filter(Boolean).join(" · ");
            if (market && market.failed > 0) failed.push("market");
            return withFailed({ content: financeContent(market, data.basic ?? null, c.price()), meta }, failed);
        },
    },
    {
        id: "revenue",
        title: "月營收",
        icon: "📈",
        defaultOpen: true,
        async load(c) {
            const revenue = await c.data("revenue");
            return { content: revenueContent(revenue) ?? emptyForStock(c.stockId, "來源沒有近期的月營收資料"), meta: revenueMeta(revenue) };
        },
    },
    {
        id: "valuation",
        title: "估值區間與季度趨勢",
        icon: "📐",
        defaultOpen: false,
        lazy: true,
        emptyText: "來源沒有估值與季度財報資料（ETF 等標的不適用）",
        async load(c) {
            const { data, failed } = await loadParts(c, ["valuation", "quarterly"]);
            return withFailed({ content: valuationContent(data.valuation, data.quarterly), meta: valuationMeta(data.valuation) }, failed);
        },
    },
    {
        id: "dividend",
        title: "股利與除權息",
        icon: "💰",
        defaultOpen: false,
        lazy: true,
        emptyText: "來源沒有股利資料",
        async load(c) {
            const dividends = await c.data("dividends");
            return { content: dividendContent(dividends, c.now()), meta: dividendMeta(dividends, c.now()) };
        },
    },
    {
        id: "holders",
        title: "大戶 / 散戶持股",
        icon: "👥",
        defaultOpen: true,
        feature: "holders",
        emptyText: "集保結算所的股權分散表沒有此標的",
        async load(c) {
            const holders = await c.data("holders");
            return { content: holdersContent(holders), meta: holdersMeta(holders) };
        },
    },
    {
        id: "announcements",
        title: "重大訊息",
        icon: "📢",
        defaultOpen: false,
        lazy: true,
        feature: "announcements",
        emptyText: "最近一日沒有此公司的重大訊息。來源只提供最近一日的公告，較早的訊息請至公開資訊觀測站查詢",
        async load(c) {
            const list = await c.data("announcements");
            return { content: announcementsContent(list), meta: list.length ? `${list.length} 則` : "" };
        },
    },
    {
        id: "rating",
        title: "機構評等",
        icon: "🎯",
        defaultOpen: true,
        usesPrice: true,
        async load(c) {
            const ratings = await c.data("ratings");
            const cutoff = ratingCutoff(c.now());
            return { content: ratingContent(ratings, c.price(), cutoff, LIMITS.ratingMonths), meta: ratingMeta(ratings, c.price(), cutoff) };
        },
    },
    {
        id: "relation",
        title: "關係企業",
        icon: "🔗",
        defaultOpen: true,
        async load(c) {
            const { data, failed } = await loadParts(c, ["group", "relations"]);
            const relations = data.relations ?? null;
            if (relations && relations.failed > 0) failed.push("relations");
            return withFailed({ content: relationContent(data.group ?? [], relations, c.stockId), meta: relationMeta(relations) }, failed);
        },
    },
    {
        id: "invest",
        title: "投資佈局",
        icon: "💸",
        defaultOpen: false,
        async load(c) {
            const relations = await c.data("relations");
            const n = relations.investOuts.length + relations.investIns.length;
            return withFailed({ content: investContent(relations), meta: n ? `${n} 家` : "" }, relations.failed > 0 ? ["relations"] : []);
        },
    },
    {
        id: "etf",
        title: "ETF 持股",
        icon: "📦",
        defaultOpen: false,
        lazy: true,
        emptyText: "來源沒有持有此標的的 ETF 資料",
        async load(c) {
            try {
                const failed: DatasetName[] = [];
                const [etf, basic] = await Promise.all([
                    c.data("etf"),
                    c.data("basic").catch(() => {
                        failed.push("basic");
                        return null;
                    }),
                ]);
                // 基本資料只用來計算「占發行股數」；沒有 ETF 資料時失敗與否不影響內容
                return withFailed({ content: etfContent(etf, basic), meta: etf.length ? `${etf.length} 檔` : "" }, etf.length ? failed : []);
            } catch (error) {
                // FindBillion 受 Cloudflare 保護時常回 403：這是來源限制而非故障，改顯示說明與連結
                if (error instanceof ApiError && (error.code === "http-403" || error.code === "http-503" || error.code === "payload")) {
                    return { content: etfUnavailable(c.stockId), meta: "需至來源網站查看" };
                }
                throw error;
            }
        },
    },
    {
        id: "capacity",
        title: "產能分析",
        icon: "🏭",
        defaultOpen: false,
        lazy: true,
        emptyText: "來源沒有此公司的產能資料",
        async load(c) {
            const capacity = await c.data("capacity");
            return { content: capacityContent(capacity), meta: capacity.length ? `${capacity.length} 項` : "" };
        },
    },
    {
        id: "related",
        title: "相關個股",
        icon: "🔍",
        // 展開時占整張卡近一半高度，並帶來上百個 Tab 停駐點，因此預設收合（使用者先前的展開設定仍會保留）
        defaultOpen: false,
        async load(c) {
            // API 分類失敗時仍可只用本地資料庫的分類
            const failed: DatasetName[] = [];
            const names = (name: "industry" | "concept" | "group"): Promise<string[]> =>
                c.data(name).catch(() => {
                    failed.push(name);
                    return [];
                });
            const [industry, concept, group] = await Promise.all([names("industry"), names("concept"), names("group")]);
            const groups = await c.related({ 產業: industry, 概念: concept, 集團: group });
            const n = groups.產業.length + groups.概念.length + groups.集團.length;
            return withFailed({ content: relatedContent(groups), meta: n ? `${n} 個分類` : "" }, failed);
        },
    },
];
