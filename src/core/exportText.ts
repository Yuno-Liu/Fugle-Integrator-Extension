/**
 * ============================================================================
 * 📤 匯出：純文字摘要與 CSV（純函式）
 * ============================================================================
 *
 * 只整理資訊卡「已載入」的資料，不另外發送請求。
 * - 每項數值都附上資料日期（或所屬期間）與來源
 * - 未載入、部分失敗與來源沒有資料三種情況分開列出，避免把缺資料看成「沒有」
 * - 內容只有陳述資料，不含任何買賣建議
 */

import { MAJOR_PERIODS } from "../shared/constants";
import type { MarketListId } from "../shared/constants";
import { DATASET_NAMES } from "../shared/messages";
import type { DatasetMap, DatasetName } from "../shared/messages";
import type { ContinuousItem, MetricValue, RelationItem, ValuationRange } from "../shared/types";
import { DATASET_LABELS, peNotApplicable } from "../ui/components";
import { EMPTY, fmtDate, fmtDecimal, fmtHundredMillion, fmtLots, fmtNumber, fmtPercent, fmtSharesAsLots, fmtSigned, fmtThousandTwd, pad2 } from "../utils/format";
import { quarterLabel } from "./market";
import { taipeiDate, taipeiParts } from "./session";

export interface ExportInput {
    stockId: string;
    name: string;
    market: string;
    /** 目前股價；讀不到時為 null */
    price: number | null;
    now: Date;
    /** 已載入的資料集；沒有列出的視為未載入 */
    data: Partial<DatasetMap>;
}

const ESUN = "玉山證券";
const FINMIND = "FinMind";
const EXCHANGE = "證交所 / 櫃買中心";

/** 文字摘要中各清單最多列出的筆數；完整內容在 CSV */
const TEXT_LIMIT = { ratings: 5, dividends: 4, quarters: 4, etf: 5, relations: 10, capacity: 5, announcements: 5 } as const;

const FAILED = "載入失敗";
const NO_DATA = "來源沒有資料";

type Cell = string | number | null | undefined;

/** CSV 的一列；date 為資料日期或所屬期間 */
interface Row {
    item: string;
    value: Cell;
    unit?: string;
    date?: string;
}

/** 一個區塊同時產生文字（lines）與 CSV（rows） */
interface Block {
    title: string;
    source: string;
    lines: string[];
    rows: Row[];
}

const stockLabel = (code: string, name: string): string => (name && name !== code ? `${name}（${code}）` : code);

/** 外部文字可能含換行，摘要一律收成一行 */
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

const monthText = (month: string): string => month.replace("-", "/");

const withDate = (date: string | null | undefined): string => (date ? `（${fmtDate(date)}）` : "");

const twd = (value: number | null): string => fmtThousandTwd(value === null ? null : value / 1000);

/** 最多列出 limit 筆，其餘以總數表示 */
function listText(items: readonly string[], limit: number): string {
    return items.length > limit ? `${items.slice(0, limit).join("、")} 等 ${items.length} 筆` : items.join("、");
}

function exportTime(now: Date): string {
    const p = taipeiParts(now);
    return `${taipeiDate(now)} ${pad2(p.hour)}:${pad2(p.minute)}`;
}

// ============================================================================
// 🧱 各資料集
// ============================================================================

type Data = Partial<DatasetMap>;

function profileBlock(input: ExportInput): Block | null {
    const { basic, industry, concept, group } = input.data;
    if ([basic, industry, concept, group].every((d) => d === undefined)) return null;
    const lines: string[] = [];
    const rows: Row[] = [];
    if (basic === null) {
        lines.push(`公司資料：${NO_DATA}`);
        rows.push({ item: "公司資料", value: NO_DATA });
    } else if (basic) {
        const text = (item: string, value: string): void => {
            if (!value) return;
            lines.push(`${item}：${oneLine(value)}`);
            rows.push({ item, value });
        };
        text("公司名稱", basic.fullName);
        const capital = basic.capitalThousand === null ? null : basic.capitalThousand / 100_000;
        lines.push(`股本：${fmtHundredMillion(capital)}`);
        rows.push({ item: "股本", value: capital, unit: "億元" });
        // 市值以匯出當下的股價計算，沒有股價時不列
        if (basic.sharesThousand !== null && input.price !== null) {
            const cap = (input.price * basic.sharesThousand) / 100_000;
            lines.push(`市值：${fmtHundredMillion(cap)}（以匯出時股價計算）`);
            rows.push({ item: "市值（以匯出時股價計算）", value: cap, unit: "億元", date: exportTime(input.now) });
        }
        text("上市櫃日期", basic.listedDate);
        text("營收比重", basic.revenueMix);
    }
    const names = (item: string, list: readonly string[] | undefined): void => {
        if (!list) return;
        lines.push(`${item}：${list.length ? list.map(oneLine).join("、") : NO_DATA}`);
        rows.push({ item, value: list.length ? list.join("、") : NO_DATA });
    };
    names("產業", industry);
    names("概念", concept);
    names("集團", group);
    return { title: "基本資料", source: ESUN, lines, rows };
}

function streakText(item: ContinuousItem): string {
    const buy = item.direction === "buy";
    const turned = item.turned ? `（前一日為連${buy ? "賣" : "買"} ${item.previousDays} 天）` : "";
    return `連${buy ? "買" : "賣"} ${item.days} 天${turned}`;
}

function financeBlock({ market: m }: Data): Block | null {
    if (!m) return null;
    const unavailable = new Set(m.unavailable);
    const lines: string[] = [];
    const rows: Row[] = [];
    const metric = (item: string, id: MarketListId, v: MetricValue, unit: "" | "%" | "元", quarterly: boolean): void => {
        const date = (quarterly ? quarterLabel(v.date) : v.date) ?? "";
        const missing = v.value === null ? (unavailable.has(id) ? FAILED : null) : id === "pe" ? peNotApplicable(v.value) : null;
        lines.push(`${item}：${missing ?? (unit === "%" ? fmtPercent(v.value, 2) : fmtNumber(v.value, 2))}${withDate(date)}`);
        rows.push({ item, value: missing ?? v.value, unit: missing || v.value === null ? "" : unit, date });
    };
    metric("本益比", "pe", m.pe, "", false);
    metric("股價淨值比", "pb", m.pb, "", false);
    metric("殖利率", "dividendYield", m.dividendYield, "%", false);
    metric("單季 EPS", "eps", m.eps, "元", true);
    metric("每股淨值", "nav", m.nav, "元", true);
    metric("單季毛利率", "grossMargin", m.grossMargin, "%", true);
    metric("單季 ROE（未年化）", "roe", m.roe, "%", true);
    metric("單季 ROA（未年化）", "roa", m.roa, "%", true);
    return { title: "財務指標", source: ESUN, lines, rows };
}

function institutionBlock({ market: m }: Data): Block | null {
    if (!m) return null;
    const unavailable = new Set(m.unavailable);
    const lines: string[] = [];
    const rows: Row[] = [];
    const investor = (label: string, item: ContinuousItem | null, hold: number | null, lists: readonly [MarketListId, MarketListId, MarketListId]): void => {
        if (item) {
            lines.push(`${label}：${streakText(item)}，當日 ${fmtSigned(item.lots)} 張${withDate(item.date)}`);
            rows.push({ item: `${label}連續買賣`, value: streakText(item), date: item.date }, { item: `${label}當日淨買賣`, value: item.lots, unit: "張", date: item.date }, { item: `${label}當日淨買賣金額`, value: item.amountThousand, unit: "千元", date: item.date });
        } else {
            // 連續買賣超排行只收錄股票；清單載入失敗時也不能說成「不在排行中」
            const why = m.isFund ? "來源未提供 ETF 排行" : unavailable.has(lists[0]) || unavailable.has(lists[1]) ? FAILED : "不在連續買賣超排行中";
            lines.push(`${label}：${why}`);
            rows.push({ item: `${label}連續買賣`, value: why });
        }
        const missing = hold === null && unavailable.has(lists[2]) ? FAILED : null;
        lines.push(`${label}持股比：${missing ?? fmtPercent(hold, 2)}${hold === null ? "" : withDate(m.holdDate)}`);
        rows.push({ item: `${label}持股比`, value: missing ?? hold, unit: hold === null ? "" : "%", date: hold === null ? "" : (m.holdDate ?? "") });
    };
    investor("投信", m.trust, m.trustHoldPct, ["trustBuy", "trustSell", "trustHold"]);
    investor("外資", m.foreign, m.foreignHoldPct, ["foreignBuy", "foreignSell", "foreignHold"]);
    return { title: "法人", source: ESUN, lines, rows };
}

function revenueBlock({ revenue }: Data): Block | null {
    if (!revenue) return null;
    const list = [...revenue].sort((a, b) => b.month.localeCompare(a.month));
    const latest = list[0];
    return {
        title: "月營收",
        source: FINMIND,
        lines: latest ? [`${monthText(latest.month)} 營收 ${twd(latest.revenue)}，月增 ${fmtPercent(latest.mom, 2, true)}、年增 ${fmtPercent(latest.yoy, 2, true)}、累計年增 ${fmtPercent(latest.ytdYoy, 2, true)}`] : [],
        rows: list.flatMap((r) => {
            const date = monthText(r.month);
            return [
                { item: "營收", value: r.revenue, unit: "元", date },
                { item: "月增率", value: r.mom, unit: "%", date },
                { item: "年增率", value: r.yoy, unit: "%", date },
                { item: "累計年增率", value: r.ytdYoy, unit: "%", date },
            ];
        }),
    };
}

function valuationBlock({ valuation: v }: Data): Block | null {
    if (v === undefined) return null;
    const lines: string[] = [];
    const rows: Row[] = [];
    if (v) {
        const period = `${fmtDate(v.from)}～${fmtDate(v.to)}`;
        const range = (label: string, r: ValuationRange | null, unit: "" | "%"): void => {
            if (!r) {
                lines.push(`${label}：沒有可用的歷史資料`);
                rows.push({ item: label, value: "沒有可用的歷史資料", date: period });
                return;
            }
            const f = (n: number): string => `${fmtNumber(n, 2)}${unit}`;
            lines.push(`${label}：目前 ${f(r.current)}，最低 ${f(r.min)}、中位數 ${f(r.median)}、最高 ${f(r.max)}，位於第 ${fmtNumber(r.percentile)} 百分位`);
            rows.push(
                { item: `${label} 目前`, value: r.current, unit, date: fmtDate(v.to) },
                { item: `${label} 最低`, value: r.min, unit, date: period },
                { item: `${label} 中位數`, value: r.median, unit, date: period },
                { item: `${label} 最高`, value: r.max, unit, date: period },
                { item: `${label} 百分位`, value: r.percentile, date: period }
            );
        };
        lines.push(`統計期間：${period}`);
        range("本益比", v.pe, "");
        range("股價淨值比", v.pb, "");
        range("殖利率", v.dividendYield, "%");
    }
    return { title: "估值歷史區間", source: FINMIND, lines, rows };
}

function quarterlyBlock({ quarterly }: Data): Block | null {
    if (!quarterly) return null;
    const list = [...quarterly].sort((a, b) => b.quarter.localeCompare(a.quarter));
    return {
        title: "單季財報",
        source: FINMIND,
        lines: list.slice(0, TEXT_LIMIT.quarters).map((q) => `${q.quarter}：營收 ${twd(q.revenue)}、毛利率 ${fmtPercent(q.grossMargin, 2)}、營益率 ${fmtPercent(q.operatingMargin, 2)}、EPS ${fmtNumber(q.eps, 2)}`),
        rows: list.flatMap((q) => [
            { item: "營收", value: q.revenue, unit: "元", date: q.quarter },
            { item: "毛利率", value: q.grossMargin, unit: "%", date: q.quarter },
            { item: "營業利益率", value: q.operatingMargin, unit: "%", date: q.quarter },
            { item: "EPS", value: q.eps, unit: "元", date: q.quarter },
        ]),
    };
}

function dividendBlock({ dividends }: Data): Block | null {
    if (!dividends) return null;
    // 只配現金的個股不會有除權日（反之亦然）：不適用的日期不列出，才不會看起來像尚待公告；來源有日期時一律保留
    const dates = (d: DatasetMap["dividends"][number]): Array<[string, string | null]> => {
        const all: Array<[string, string | null, boolean]> = [
            ["除息日", d.exDate, d.cash > 0],
            ["除權日", d.exRightDate, d.stock > 0],
            ["現金股利發放日", d.payDate, d.cash > 0],
        ];
        return all.filter(([, date, applies]) => date || applies).map(([label, date]) => [label, date]);
    };
    return {
        title: "股利",
        source: FINMIND,
        lines: dividends.slice(0, TEXT_LIMIT.dividends).map((d) => {
            const known = dates(d).filter(([, date]) => date);
            return `${d.period}：現金 ${fmtDecimal(d.cash)} 元、股票 ${fmtDecimal(d.stock)} 元${known.length ? `（${known.map(([label, date]) => `${label} ${fmtDate(date ?? "")}`).join("、")}）` : "（日期未公告）"}`;
        }),
        rows: dividends.flatMap((d) => [
            { item: "現金股利", value: d.cash, unit: "元", date: d.period },
            { item: "股票股利", value: d.stock, unit: "元", date: d.period },
            ...dates(d).map(([item, date]) => ({ item, value: date ? fmtDate(date) : "未公告", date: d.period })),
        ]),
    };
}

function majorBlock({ major }: Data): Block | null {
    if (!major) return null;
    const failed = new Set(major.failedDays);
    if (failed.size === 0 && major.periods.every((p) => p === null)) return { title: "主力買賣", source: ESUN, lines: [], rows: [] };
    const lines: string[] = [];
    const rows: Row[] = [];
    MAJOR_PERIODS.forEach((days, i) => {
        const p = major.periods[i];
        if (!p) {
            const why = failed.has(days) ? FAILED : NO_DATA;
            lines.push(`近 ${days} 日：${why}`);
            rows.push({ item: `近 ${days} 日主力占比`, value: why });
            return;
        }
        const net = p.netBuy - Math.abs(p.netSell);
        lines.push(`近 ${days} 日：淨額 ${net > 0 ? "+" : ""}${fmtLots(net)} 張，占成交量 ${fmtPercent(p.ratio, 2, true)}${withDate(p.date)}`);
        rows.push(
            { item: `近 ${days} 日主力買超`, value: p.netBuy / 1000, unit: "張", date: p.date },
            { item: `近 ${days} 日主力賣超`, value: Math.abs(p.netSell) / 1000, unit: "張", date: p.date },
            { item: `近 ${days} 日成交量`, value: p.volume / 1000, unit: "張", date: p.date },
            { item: `近 ${days} 日主力占比`, value: p.ratio, unit: "%", date: p.date }
        );
    });
    const fallback = major.periods.some((p) => p?.volumeSource === "finmind");
    return { title: "主力買賣", source: fallback ? `${ESUN}（部分成交量取自 ${FINMIND}）` : ESUN, lines, rows };
}

function marginBlock({ margin }: Data): Block | null {
    if (!margin) return null;
    const list = [...margin].sort((a, b) => b.date.localeCompare(a.date));
    const latest = list[0];
    return {
        title: "融資融券",
        source: FINMIND,
        lines: latest
            ? [
                  `融資餘額 ${fmtNumber(latest.marginBalance)} 張（${fmtSigned(latest.marginChange)}），使用率 ${fmtPercent(latest.marginUsage, 2)}`,
                  `融券餘額 ${fmtNumber(latest.shortBalance)} 張（${fmtSigned(latest.shortChange)}），券資比 ${fmtPercent(latest.shortRatio, 2)}`,
                  `資料日 ${fmtDate(latest.date)}`,
              ]
            : [],
        rows: list.flatMap((d) => {
            const date = fmtDate(d.date);
            return [
                { item: "融資餘額", value: d.marginBalance, unit: "張", date },
                { item: "融資增減", value: d.marginChange, unit: "張", date },
                { item: "融資使用率", value: d.marginUsage, unit: "%", date },
                { item: "融券餘額", value: d.shortBalance, unit: "張", date },
                { item: "融券增減", value: d.shortChange, unit: "張", date },
                { item: "券資比", value: d.shortRatio, unit: "%", date },
            ];
        }),
    };
}

function holdersBlock({ holders }: Data): Block | null {
    if (holders === undefined) return null;
    const list = [...(holders?.weeks ?? [])].sort((a, b) => b.date.localeCompare(a.date));
    const latest = list[0];
    return {
        title: "股權分散",
        source: "集保結算所",
        lines: latest ? [`千張以上 ${fmtPercent(latest.over1000Pct, 2)}（${fmtNumber(latest.over1000Count)} 人）、400 張以上 ${fmtPercent(latest.over400Pct, 2)}、50 張以下 ${fmtPercent(latest.retailPct, 2)}、股東 ${fmtNumber(latest.holders)} 人${withDate(latest.date)}`] : [],
        rows: list.flatMap((w) => {
            const date = fmtDate(w.date);
            return [
                { item: "千張以上持股比", value: w.over1000Pct, unit: "%", date },
                { item: "千張以上人數", value: w.over1000Count, unit: "人", date },
                { item: "400 張以上持股比", value: w.over400Pct, unit: "%", date },
                { item: "50 張以下持股比", value: w.retailPct, unit: "%", date },
                { item: "股東人數", value: w.holders, unit: "人", date },
            ];
        }),
    };
}

function alertsBlock({ alerts: a }: Data): Block | null {
    if (!a) return null;
    const lines: string[] = [];
    const rows: Row[] = [];
    if (a.disposal) {
        const period = `${fmtDate(a.disposal.start)}～${fmtDate(a.disposal.end)}`;
        lines.push(`處置期間 ${period}：${[a.disposal.reason, a.disposal.measure].filter(Boolean).map(oneLine).join("；")}`);
        rows.push({ item: "處置原因", value: a.disposal.reason, date: period }, { item: "處置措施", value: a.disposal.measure, date: period });
    }
    if (a.attention) {
        lines.push(`注意股票${withDate(a.attention.date)}：${oneLine(a.attention.reason)}`);
        rows.push({ item: "注意股票", value: a.attention.reason, date: fmtDate(a.attention.date) });
    }
    if (a.disposalFailed && !a.disposal) {
        const text = "處置狀態無法確認（公告載入失敗）";
        lines.push(text);
        rows.push({ item: "狀態", value: text });
    } else if (lines.length === 0) {
        const text = a.failed > 0 ? "無法確認（公告載入失敗）" : "目前查無注意或處置公告";
        lines.push(text);
        rows.push({ item: "狀態", value: text });
    }
    return { title: "注意 / 處置", source: EXCHANGE, lines, rows };
}

function announcementsBlock({ announcements }: Data): Block | null {
    if (!announcements) return null;
    if (announcements.length === 0) return { title: "重大訊息", source: EXCHANGE, lines: ["最近一日沒有公告"], rows: [{ item: "狀態", value: "最近一日沒有公告" }] };
    return {
        title: "重大訊息",
        source: EXCHANGE,
        lines: announcements.slice(0, TEXT_LIMIT.announcements).map((a) => `${fmtDate(a.date)} ${a.time} ${oneLine(a.subject)}`),
        rows: announcements.flatMap((a) => {
            const date = `${fmtDate(a.date)} ${a.time}`.trim();
            return [{ item: "主旨", value: a.subject, date }, ...(a.detail.trim() ? [{ item: "說明", value: a.detail.trim(), date }] : [])];
        }),
    };
}

function ratingsBlock({ ratings }: Data): Block | null {
    if (!ratings) return null;
    const list = [...ratings].sort((a, b) => fmtDate(b.date).localeCompare(fmtDate(a.date)));
    return {
        title: "機構評等",
        source: ESUN,
        lines: list.slice(0, TEXT_LIMIT.ratings).map((r) => `${fmtDate(r.date)} ${oneLine(r.broker)}：${oneLine(r.rating) || EMPTY}，目標價 ${fmtNumber(r.target, 2)}`),
        rows: list.flatMap((r) => [
            { item: `${r.broker} 評等`, value: r.rating, date: fmtDate(r.date) },
            { item: `${r.broker} 目標價`, value: r.target, unit: "元", date: fmtDate(r.date) },
        ]),
    };
}

function etfBlock({ etf }: Data): Block | null {
    if (!etf) return null;
    return {
        title: "ETF 持股",
        source: "FindBillion（來源未標示資料日期）",
        lines: etf.length ? [`共 ${etf.length} 檔 ETF 持有`, ...etf.slice(0, TEXT_LIMIT.etf).map((e) => `${stockLabel(e.symbol, oneLine(e.name))}：權重 ${fmtPercent(e.ratio, 2)}、持有 ${fmtSharesAsLots(e.shares)}`)] : [],
        rows: etf.flatMap((e) => {
            const label = stockLabel(e.symbol, e.name);
            return [
                { item: `${label} 權重`, value: e.ratio, unit: "%" },
                { item: `${label} 持有股數`, value: e.shares, unit: "股" },
            ];
        }),
    };
}

const RELATION_LABELS = { suppliers: "供應商", customers: "客戶", rivals: "競爭對手", alliances: "策略聯盟", investOuts: "轉投資", investIns: "被投資" } as const;

function relationsBlock({ relations }: Data): Block | null {
    if (!relations) return null;
    const label = (r: RelationItem): string => stockLabel(r.exchange && !r.isTaiwan ? `${r.code}.${r.exchange}` : r.code, r.name);
    const groups = (Object.keys(RELATION_LABELS) as Array<keyof typeof RELATION_LABELS>).filter((key) => relations[key].length > 0);
    // 有類別載入失敗時，「沒有列出」不代表「沒有」
    const note = relations.failed > 0 ? [`有 ${relations.failed} 類關係${FAILED}，未列出的類別不代表沒有`] : [];
    return {
        title: "關係企業",
        source: ESUN,
        lines: [...groups.map((key) => `${RELATION_LABELS[key]}：${listText(relations[key].map((r) => oneLine(label(r))), TEXT_LIMIT.relations)}`), ...note],
        rows: [...groups.flatMap((key) => relations[key].map((r) => ({ item: RELATION_LABELS[key], value: label(r) }))), ...note.map((value) => ({ item: "狀態", value }))],
    };
}

function capacityBlock({ capacity }: Data): Block | null {
    if (!capacity) return null;
    const spec = (c: DatasetMap["capacity"][number]): string => [c.location, c.spec].filter(Boolean).join(" ") || "產能";
    return {
        title: "產能資料",
        source: ESUN,
        lines: capacity.slice(0, TEXT_LIMIT.capacity).map((c) => oneLine(`${spec(c)}：${c.quantity || EMPTY} ${c.unit}`)),
        rows: capacity.map((c) => ({ item: spec(c), value: c.quantity, unit: c.unit })),
    };
}

function buildBlocks(input: ExportInput): Block[] {
    const { data } = input;
    return [
        alertsBlock(data),
        profileBlock(input),
        financeBlock(data),
        valuationBlock(data),
        quarterlyBlock(data),
        revenueBlock(data),
        dividendBlock(data),
        majorBlock(data),
        institutionBlock(data),
        marginBlock(data),
        holdersBlock(data),
        announcementsBlock(data),
        ratingsBlock(data),
        relationsBlock(data),
        etfBlock(data),
        capacityBlock(data),
    ].filter((b) => b !== null);
}

/** 沒有資料的資料集（未展開、已隱藏、未授權或載入失敗；匯出時無法再細分） */
const notLoaded = (data: Data): DatasetName[] => DATASET_NAMES.filter((name) => data[name] === undefined);

/** 已載入、但其中部分來源失敗的資料集 */
function partiallyFailed(data: Data): DatasetName[] {
    const out: DatasetName[] = [];
    if ((data.market?.failed ?? 0) > 0) out.push("market");
    if ((data.major?.failedDays.length ?? 0) > 0) out.push("major");
    if ((data.relations?.failed ?? 0) > 0) out.push("relations");
    if ((data.alerts?.failed ?? 0) > 0) out.push("alerts");
    return out;
}

const labels = (names: readonly DatasetName[]): string => names.map((n) => DATASET_LABELS[n]).join("、");

const titleOf = (input: ExportInput): string => `${stockLabel(input.stockId, oneLine(input.name))}${input.market ? ` ${oneLine(input.market)}` : ""}`;

// ============================================================================
// 📝 純文字摘要
// ============================================================================

export function buildSummaryText(input: ExportInput): string {
    const out = [titleOf(input), `股價：${input.price === null ? "未取得" : fmtNumber(input.price, 2)}（來源 富果頁面）`, `匯出時間：${exportTime(input.now)}（台北時間）`];
    for (const block of buildBlocks(input)) {
        out.push("", `【${block.title}】來源 ${block.source}`, ...(block.lines.length ? block.lines : [NO_DATA]));
    }
    const missing = notLoaded(input.data);
    const partial = partiallyFailed(input.data);
    out.push("");
    if (partial.length) out.push(`部分來源載入失敗：${labels(partial)}`);
    if (missing.length) out.push(`未載入（未展開、已隱藏、未授權或載入失敗）：${labels(missing)}`);
    out.push("以上僅為資料整理，非投資建議。");
    return out.join("\n");
}

// ============================================================================
// 📊 CSV
// ============================================================================

const PLAIN_NUMBER = /^[+-]?\d+(\.\d+)?$/;

/** 試算表會當成公式執行的開頭（含全形）；前面有空白也可能被忽略後照樣執行 */
const FORMULA_START = /^[\s\u0000]*[=+\-@＝＋－＠]|^[\t\r\n]/;

/**
 * 單一儲存格。
 * 📌 公司名稱、公告等外部文字若以 = + - @ 開頭，試算表會當成公式執行，因此加上單引號；純數字（例如 -1.5）不受影響。
 */
export function csvCell(value: Cell): string {
    let text: string;
    if (value === null || value === undefined) text = "";
    // 去除浮點誤差；數字一律不加千分位，試算表才能直接計算
    else if (typeof value === "number") text = Number.isFinite(value) ? String(Number(value.toFixed(4))) : "";
    else text = value;
    if (!PLAIN_NUMBER.test(text) && FORMULA_START.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** 長格式 CSV（一列一個數值），含 BOM，Excel 才會以 UTF-8 開啟中文 */
export function buildCsv(input: ExportInput): string {
    const time = exportTime(input.now);
    const rows: Cell[][] = [
        ["類別", "項目", "數值", "單位", "資料日期 / 期間", "來源"],
        ["匯出資訊", "股票", titleOf(input), "", "", ""],
        ["匯出資訊", "匯出時間（台北）", time, "", "", ""],
        ["匯出資訊", "股價", input.price ?? "未取得", input.price === null ? "" : "元", time, "富果頁面"],
    ];
    for (const block of buildBlocks(input)) {
        const items: Row[] = block.rows.length ? block.rows : [{ item: "狀態", value: NO_DATA }];
        for (const r of items) rows.push([block.title, r.item, r.value, r.unit ?? "", r.date ?? "", block.source]);
    }
    for (const name of partiallyFailed(input.data)) rows.push(["資料狀態", DATASET_LABELS[name], "部分來源載入失敗", "", "", ""]);
    for (const name of notLoaded(input.data)) rows.push(["資料狀態", DATASET_LABELS[name], "未載入（未展開、已隱藏、未授權或載入失敗）", "", "", ""]);
    return `\uFEFF${rows.map((r) => r.map(csvCell).join(",")).join("\r\n")}\r\n`;
}
