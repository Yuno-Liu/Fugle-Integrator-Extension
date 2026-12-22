/**
 * ============================================================================
 * 📈 FinMind 資料解析（月營收、股利、信用交易、估值、季財報）
 * ============================================================================
 *
 * 所有解析函式皆為純函式：輸入 JSON（unknown），輸出正規化資料。
 * 結構不符時拋出 PayloadError（不會被快取）；該股票沒有資料時回傳空陣列 / null。
 */

import type { DividendItem, MarginDay, QuarterItem, RevenueMonth, ValuationHistory, ValuationRange } from "../shared/types";
import { pad2, roundHalfAway, toNumber } from "../utils/format";
import { PayloadError } from "./esun";
import { normalizeDate } from "./session";

/** 各資料集最多回傳的筆數 */
export const FINMIND_LIMITS = {
    revenueMonths: 24,
    marginDays: 20,
    quarters: 8,
} as const;

type Row = Record<string, unknown>;

/** 取出 FinMind 標準回應的 data 陣列 */
function finmindRows(json: unknown): Row[] {
    const data = typeof json === "object" && json !== null ? (json as { data?: unknown }).data : undefined;
    if (!Array.isArray(data)) throw new PayloadError("FinMind 回應缺少 data 陣列");
    return data.filter((r): r is Row => typeof r === "object" && r !== null && !Array.isArray(r));
}

/**
 * 有資料列卻沒有任何一列能解析，代表來源改了格式。
 * 拋錯讓畫面顯示「資料格式錯誤」，不可當成「沒有資料」並快取。
 */
function assertParsed(rows: readonly Row[], parsed: number): void {
    if (rows.length > 0 && parsed === 0) throw new PayloadError("FinMind 欄位格式不符");
}

const dateOf = (value: unknown): string | null => normalizeDate(typeof value === "string" ? value : null);

/** 四捨五入到指定小數位（正負對稱） */
export function roundTo(value: number, digits: number): number {
    const scale = 10 ** digits;
    return roundHalfAway(value * scale) / scale;
}

/** 百分比變化；基期缺漏或不為正數（金融業營收可能為負）時沒有意義，回傳 null */
function growth(current: number, base: number | undefined): number | null {
    return base === undefined || base <= 0 ? null : roundTo((current / base - 1) * 100, 2);
}

/** 比率（%）；分母不為正數時回傳 null */
function percentOf(part: number | null, whole: number | null): number | null {
    return part === null || whole === null || whole <= 0 ? null : roundTo((part / whole) * 100, 2);
}

// ============================================================================
// 月營收（TaiwanStockMonthRevenue）
// ============================================================================

/**
 * 解析月營收，回傳最近 limit 個月（遞增排序）。
 * 📌 date 是公布月份，營收所屬月份必須用 revenue_year / revenue_month。
 */
export function parseRevenue(json: unknown, limit: number = FINMIND_LIMITS.revenueMonths): RevenueMonth[] {
    const rows = finmindRows(json);
    /** 月序號（年 × 12 + 月 − 1）→ 營收；同月重複時以較後面的（更正後）為準 */
    const byMonth = new Map<number, number>();
    for (const r of rows) {
        const year = toNumber(r.revenue_year);
        const month = toNumber(r.revenue_month);
        const revenue = toNumber(r.revenue);
        if (year === null || month === null || revenue === null) continue;
        if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) continue;
        byMonth.set(year * 12 + month - 1, revenue);
    }
    assertParsed(rows, byMonth.size);

    /** 當年 1 月累計到該月；缺任一月份時為 undefined */
    const yearToDate = (index: number): number | undefined => {
        let total = 0;
        for (let i = index - (index % 12); i <= index; i++) {
            const revenue = byMonth.get(i);
            if (revenue === undefined) return undefined;
            total += revenue;
        }
        return total;
    };

    return [...byMonth.keys()]
        .sort((a, b) => a - b)
        .slice(-limit)
        .map((index) => {
            const revenue = byMonth.get(index) ?? 0;
            const ytd = yearToDate(index);
            return {
                month: `${Math.floor(index / 12)}-${pad2((index % 12) + 1)}`,
                revenue,
                mom: growth(revenue, byMonth.get(index - 1)),
                yoy: growth(revenue, byMonth.get(index - 12)),
                ytdYoy: ytd === undefined ? null : growth(ytd, yearToDate(index - 12)),
            };
        });
}

// ============================================================================
// 股利（TaiwanStockDividend）
// ============================================================================

const QUARTER_NUMBERS: Record<string, string> = { 一: "1", 二: "2", 三: "3", 四: "4" };

/**
 * 股利所屬期間：民國年轉為西元年。
 * 來源格式不一：「107年」「108」「115年第2季」「109年前半年度」「107年度及108年上半年度」「不適用」。
 */
export function dividendPeriod(value: unknown): string {
    const text = String(value ?? "").replace(/\s+/g, "");
    return text.replace(/(\d{2,3})(?!\d)(?:年度?)?(?:第?([1-4一二三四])季度?|([前上後下])半年度?)?/g, (_, year: string, quarter?: string, half?: string) => {
        const suffix = quarter ? `Q${QUARTER_NUMBERS[quarter] ?? quarter}` : half ? `H${half === "前" || half === "上" ? 1 : 2}` : "";
        return `${Number(year) + 1911}${suffix}`;
    });
}

/**
 * 解析股利分派（新到舊，未公告除息 / 除權日者排最前）。
 * 每股金額 = 盈餘分配 + 公積分配；來源帶有浮點尾數（7.00000137），取到小數 4 位。
 * 沒有現金也沒有股票股利的列（例如現金增資的除權）略過。
 */
export function parseDividends(json: unknown): DividendItem[] {
    const rows = finmindRows(json);
    const items: DividendItem[] = [];
    let recognized = 0;
    for (const r of rows) {
        const parts = [r.CashEarningsDistribution, r.CashStatutorySurplus, r.StockEarningsDistribution, r.StockStatutorySurplus].map(toNumber);
        if (parts.every((p) => p === null)) continue;
        recognized++;
        const [cashEarnings, cashSurplus, stockEarnings, stockSurplus] = parts.map((p) => p ?? 0) as [number, number, number, number];
        const cash = roundTo(cashEarnings + cashSurplus, 4);
        const stock = roundTo(stockEarnings + stockSurplus, 4);
        if (cash <= 0 && stock <= 0) continue;
        items.push({
            period: dividendPeriod(r.year),
            cash,
            stock,
            exDate: dateOf(r.CashExDividendTradingDate),
            exRightDate: dateOf(r.StockExDividendTradingDate),
            payDate: dateOf(r.CashDividendPaymentDate),
        });
    }
    assertParsed(rows, recognized);
    const sortKey = (d: DividendItem): string => d.exDate ?? d.exRightDate ?? "9999";
    return items.sort((a, b) => sortKey(b).localeCompare(sortKey(a)));
}

// ============================================================================
// 融資融券（TaiwanStockMarginPurchaseShortSale）
// ============================================================================

/**
 * 解析融資融券，回傳最近 limit 個交易日（遞增排序）。
 * 📌 不可信用交易的股票，來源仍會逐日給出「限額與餘額全為 0」的列；這種情況回傳空陣列。
 */
export function parseMargin(json: unknown, limit: number = FINMIND_LIMITS.marginDays): MarginDay[] {
    const rows = finmindRows(json);
    const days: MarginDay[] = [];
    let eligible = false;
    for (const r of rows) {
        const date = dateOf(r.date);
        const marginBalance = toNumber(r.MarginPurchaseTodayBalance);
        const shortBalance = toNumber(r.ShortSaleTodayBalance);
        if (!date || marginBalance === null || shortBalance === null) continue;
        const marginLimit = toNumber(r.MarginPurchaseLimit);
        if (marginBalance > 0 || shortBalance > 0 || (marginLimit ?? 0) > 0 || (toNumber(r.ShortSaleLimit) ?? 0) > 0) eligible = true;
        days.push({
            date,
            marginBalance,
            marginChange: marginBalance - (toNumber(r.MarginPurchaseYesterdayBalance) ?? marginBalance),
            marginUsage: percentOf(marginBalance, marginLimit),
            shortBalance,
            shortChange: shortBalance - (toNumber(r.ShortSaleYesterdayBalance) ?? shortBalance),
            shortRatio: percentOf(shortBalance, marginBalance),
        });
    }
    assertParsed(rows, days.length);
    return eligible ? days.sort((a, b) => a.date.localeCompare(b.date)).slice(-limit) : [];
}

// ============================================================================
// 估值區間（TaiwanStockPER）
// ============================================================================

/**
 * 計算目前值在歷史區間中的位置。
 * 百分位 = 低於目前值的比例（同值取中間），最低為 0、最高為 100。
 */
export function valuationRange(values: readonly number[], current: number | null): ValuationRange | null {
    if (current === null || values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const n = sorted.length;
    const at = (i: number): number => sorted[i] ?? 0;
    const mid = Math.floor(n / 2);
    const below = sorted.filter((v) => v < current).length;
    const equal = sorted.filter((v) => v === current).length;
    return {
        current,
        min: at(0),
        median: n % 2 === 1 ? at(mid) : roundTo((at(mid - 1) + at(mid)) / 2, 2),
        max: at(n - 1),
        percentile: n === 1 ? 50 : roundTo(((below + Math.max(0, equal - 1) / 2) / (n - 1)) * 100, 1),
        samples: n,
    };
}

/**
 * 解析每日本益比 / 淨值比 / 殖利率。
 * 📌 虧損期的本益比在來源是 0，必須排除；最新一日為 0（目前虧損）時沒有「目前位置」可言，該項為 null。
 *    殖利率 0 代表沒有配息，是有效值；但整段期間都是 0 時沒有比較意義，視為無資料。
 */
export function parseValuation(json: unknown): ValuationHistory | null {
    const rows = finmindRows(json);
    const days: Array<{ date: string; row: Row }> = [];
    for (const row of rows) {
        const date = dateOf(row.date);
        if (date && ("PER" in row || "PBR" in row || "dividend_yield" in row)) days.push({ date, row });
    }
    assertParsed(rows, days.length);
    days.sort((a, b) => a.date.localeCompare(b.date));
    const first = days[0];
    const last = days[days.length - 1];
    if (!first || !last) return null;

    const range = (field: string, valid: (v: number) => boolean): ValuationRange | null => {
        const read = (row: Row): number | null => {
            const v = toNumber(row[field]);
            return v !== null && valid(v) ? v : null;
        };
        const values = days.map((d) => read(d.row)).filter((v): v is number => v !== null);
        return values.some((v) => v > 0) ? valuationRange(values, read(last.row)) : null;
    };
    const positive = (v: number): boolean => v > 0;
    const pe = range("PER", positive);
    const pb = range("PBR", positive);
    const dividendYield = range("dividend_yield", (v) => v >= 0);
    return pe || pb || dividendYield ? { from: first.date, to: last.date, pe, pb, dividendYield } : null;
}

// ============================================================================
// 季財報（TaiwanStockFinancialStatements）
// ============================================================================

const QUARTER_FIELDS = new Set(["Revenue", "GrossProfit", "OperatingIncome", "EPS"]);

/**
 * 解析綜合損益表（長表轉寬表），回傳最近 limit 季（遞增排序）。
 * 📌 來源各季皆為「單季」數值，第四季也不是全年累計
 *    （2330 於 2025 年四季 EPS 為 13.95 / 15.36 / 17.44 / 19.51；2317、6488 亦同），可直接使用。
 * 📌 銀行沒有營收、毛利與營業利益科目，金控沒有毛利與營業利益科目，這些欄位為 null。
 */
export function parseQuarterly(json: unknown, limit: number = FINMIND_LIMITS.quarters): QuarterItem[] {
    const rows = finmindRows(json);
    const byQuarter = new Map<string, Map<string, number>>();
    for (const r of rows) {
        const date = dateOf(r.date);
        const type = typeof r.type === "string" ? r.type : "";
        const value = toNumber(r.value);
        if (!date || value === null || !QUARTER_FIELDS.has(type)) continue;
        const quarter = `${date.slice(0, 4)}Q${Math.ceil(Number(date.slice(5, 7)) / 3)}`;
        let fields = byQuarter.get(quarter);
        if (!fields) byQuarter.set(quarter, (fields = new Map()));
        fields.set(type, value);
    }
    assertParsed(rows, byQuarter.size);
    return [...byQuarter]
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(-limit)
        .map(([quarter, fields]) => {
            const revenue = fields.get("Revenue") ?? null;
            return {
                quarter,
                revenue,
                grossMargin: percentOf(fields.get("GrossProfit") ?? null, revenue),
                operatingMargin: percentOf(fields.get("OperatingIncome") ?? null, revenue),
                eps: fields.get("EPS") ?? null,
            };
        });
}
