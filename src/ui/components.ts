/**
 * ============================================================================
 * 🧱 資訊卡元件（純函式）
 * ============================================================================
 *
 * 輸入正規化資料、輸出 SafeHtml（所有外部字串皆已跳脫）。
 * 互動一律以 data-action 屬性描述，由 content script 以事件委派統一處理，
 * 因此同一份 HTML 也能直接複製到彈出視窗中使用。
 *
 * 顏色慣例（台股）：紅 = 上漲 / 買超，綠 = 下跌 / 賣超。
 */

import type { AlertSummary, Announcement, BasicInfo, CapacityItem, CategoryType, ContinuousItem, DividendItem, EtfHolding, HoldersSummary, HoldersWeek, MajorPeriod, MajorSummary, MarginDay, MarketSnapshot, MetricValue, QuarterItem, RatingItem, RelatedCategory, RelatedGroups, RelatedStock, RelationItem, Relations, RevenueMonth, ValuationHistory, ValuationRange } from "../shared/types";
import type { DatasetName } from "../shared/messages";
import { LIMITS, MAJOR_PERIODS, findBillionEtfPage, stockPath } from "../shared/constants";
import type { MarketListId } from "../shared/constants";
import { quarterLabel } from "../core/market";
import { dateToEpochDay, taipeiDate } from "../core/session";
import { EMPTY, fmtDate, fmtDecimal, fmtHundredMillion, fmtLots, fmtNumber, fmtPercent, fmtSharesAsLots, fmtSigned, fmtThousandTwd, roundHalfAway, trendOf } from "../utils/format";
import { SafeHtml, html, joinHtml, raw, safeHttpUrl } from "../utils/html";

// ============================================================================
// 🔩 基礎元件
// ============================================================================

export const CHEVRON = raw('<svg class="fi-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>');

export const SKELETON = raw('<div class="fi-skel" aria-hidden="true"><span></span><span></span><span></span></div>');

/** 來源載入失敗的欄位；與「—」（來源沒有資料）區分 */
const UNAVAILABLE = raw('<span class="fi-muted" title="資料來源載入失敗，可按「重試」重新載入">暫缺</span>');

const trendClass = (v: number | null | undefined): string => `fi-${trendOf(v)}`;

/** 錯誤區塊（含重試按鈕） */
export function errorBlock(message: string, sectionId: string): SafeHtml {
    return html`<div class="fi-error" role="alert"><span>⚠ 載入失敗：${message}</span><button type="button" class="fi-link-btn" data-action="retry" data-section="${sectionId}">重試</button></div>`;
}

export function emptyBlock(message: string): SafeHtml {
    return html`<div class="fi-empty">${message}</div>`;
}

/** 標籤 + 內容的一列 */
export function row(label: string, content: SafeHtml | null, dotColor?: string): SafeHtml | null {
    if (!content || content.value === "") return null;
    const dot = dotColor ? html`<span class="fi-dot" style="--fi-dot:${dotColor}"></span>` : null;
    return html`<div class="fi-row"><div class="fi-row__label">${dot}${label}</div><div class="fi-row__content">${content}</div></div>`;
}

/**
 * 晶片清單：超過 limit 的項目先隱藏，提供「顯示全部」按鈕。
 * @param key 唯一識別，用於展開按鈕對應隱藏區塊
 */
export function chipList(items: readonly SafeHtml[], limit: number, key: string): SafeHtml | null {
    if (items.length === 0) return null;
    if (items.length <= limit) return html`<div class="fi-chips">${items}</div>`;
    const visible = items.slice(0, limit);
    const rest = items.slice(limit);
    return html`<div class="fi-chips">${visible}<span class="fi-overflow" id="fi-more-${key}" hidden>${rest}</span><button type="button" class="fi-more" data-action="expand" data-target="fi-more-${key}" aria-expanded="false" aria-controls="fi-more-${key}">顯示全部 ${items.length}</button></div>`;
}

/** 連到富果個股頁的晶片（支援中鍵 / Ctrl 點擊開新分頁） */
export function stockChip(code: string, name: string, title?: string): SafeHtml {
    return html`<a class="fi-chip" href="${stockPath(code)}" data-fi-nav="${code}" title="${title ?? `前往 ${name}（${code}）`}">${name}<span class="fi-chip__sub">${code}</span></a>`;
}

/** 分類晶片：點擊開啟搜尋視窗的分類詳情 */
export function categoryChip(type: CategoryType, name: string, count?: number): SafeHtml {
    return html`<button type="button" class="fi-chip" data-action="category" data-type="${type}" data-name="${name}" title="查看「${name}」的所有個股">${name}${count !== undefined ? html`<span class="fi-chip__sub">${count}</span>` : null}</button>`;
}

function relationChip(item: RelationItem, selfId: string): SafeHtml {
    if (item.isTaiwan && item.code === selfId) return html`<span class="fi-chip fi-chip--self" title="目前個股">${item.name}<span class="fi-chip__sub">${item.code}</span></span>`;
    if (item.isTaiwan) return stockChip(item.code, item.name);
    const market = item.exchange ? `${item.code}.${item.exchange}` : item.code;
    return html`<span class="fi-chip fi-chip--plain" title="非台股（${market}），無法於富果開啟">${item.name}<span class="fi-chip__sub">${market}</span></span>`;
}

// ============================================================================
// ⚠️ 部分失敗提示 / 注意處置標籤
// ============================================================================

/** 資料集的顯示名稱（部分失敗提示、匯出等共用） */
export const DATASET_LABELS: Record<DatasetName, string> = {
    basic: "基本資料",
    industry: "產業分類",
    concept: "概念分類",
    group: "集團分類",
    relations: "關係企業",
    ratings: "機構評等",
    etf: "ETF 持股",
    capacity: "產能資料",
    major: "主力買賣",
    market: "全市場清單",
    revenue: "月營收",
    dividends: "股利",
    margin: "融資融券",
    valuation: "估值區間",
    quarterly: "季度財報",
    alerts: "注意 / 處置",
    holders: "股權分散",
    announcements: "重大訊息",
};

/** 區塊內容仍可顯示、但有部分來源失敗時的提示（按「重試」重抓這些來源） */
export function partialNotice(sectionId: string, labels: string[]): SafeHtml {
    const text = [...new Set(labels)].join("、") || "部分資料";
    return html`<div class="fi-partial" role="status"><span>⚠ ${text} 載入失敗</span><span aria-hidden="true">·</span><button type="button" class="fi-link-btn" data-action="retry" data-section="${sectionId}" aria-label="${`重試載入${text}`}">重試</button></div>`;
}

/**
 * 本益比不適用時的說明；可正常顯示數值（或沒有資料）時回傳 null。
 * 📌 玉山以 0 表示不適用，通常是近四季虧損，但 TDR（91 開頭）獲利時也是 0，因此不可斷言為虧損。
 */
export const peNotApplicable = (pe: number | null | undefined): string | null => (typeof pe === "number" && pe <= 0 ? "來源標示不適用（通常為近四季虧損）" : null);

/** "2026-12-18" → "12/18" */
const shortDate = (iso: string): string => fmtDate(iso).slice(5);

/**
 * 標題列的注意 / 處置標籤；只陳述公告事實。查詢失敗時必須顯示「無法確認」，不可當成沒有。
 * 原因與措施另放在可展開的明細：title 只有滑鼠使用者看得到。
 */
export function alertBadges(a: AlertSummary | null, now: Date = new Date()): SafeHtml | null {
    if (!a) return null;
    const incomplete = a.failed > 0 ? "（部分來源載入失敗，資訊可能不完整）" : "";
    const badges: SafeHtml[] = [];
    const details: string[] = [];
    if (a.disposal) {
        const d = a.disposal;
        const start = dateToEpochDay(d.start);
        const today = dateToEpochDay(taipeiDate(now));
        const label = start !== null && today !== null && start > today ? "即將處置" : "處置中";
        const detail = [`處置期間 ${fmtDate(d.start)}～${fmtDate(d.end)}`, d.reason, d.measure].filter(Boolean).join("\n");
        details.push(detail);
        badges.push(html`<span class="fi-badge fi-badge--warn" title="${detail + incomplete}">${label} ${shortDate(d.start)}～${shortDate(d.end)}</span>`);
    }
    if (a.attention) {
        const detail = [`${fmtDate(a.attention.date)} 公告為注意股票`, a.attention.reason].filter(Boolean).join("\n");
        details.push(detail);
        badges.push(html`<span class="fi-badge fi-badge--warn" title="${detail + incomplete}">注意 ${shortDate(a.attention.date)}</span>`);
    }
    // 即使已查到注意公告也要標示：被列注意的股票最可能進入處置，不可看起來像已確認沒有處置
    if (a.disposalFailed && !a.disposal) badges.push(html`<span class="fi-badge" title="處置公告載入失敗，無法判斷目前是否為處置股票">處置狀態無法確認</span>`);
    else if (a.failed > 0) badges.push(html`<span class="fi-badge" title="部分注意 / 處置公告載入失敗，資訊可能不完整">部分公告載入失敗</span>`);
    if (badges.length === 0) return null;
    // id 以 fi-more- 開頭：資訊卡更新標籤時會保留展開狀態
    if (details.length > 0) badges.push(html`<button type="button" class="fi-more" data-action="expand" data-target="fi-more-alerts" aria-expanded="false" aria-controls="fi-more-alerts">公告內容</button><div class="fi-alert-detail" id="fi-more-alerts" hidden>${details.join("\n\n")}</div>`);
    return joinHtml(badges, " ");
}

// ============================================================================
// 📊 圖表元件（純 HTML / SVG，無腳本）
// ============================================================================
//
// 📌 圖表一律 role="img" + aria-label 摘要，精確數值另外以文字或「明細」表格提供，
//    title 提示只是輔助：觸控與鍵盤使用者不需滑鼠也能取得相同數字。

/** 帶正負號的變化量；顏色依「顯示出來的數字」決定，捨入為 0 時不上色 */
function delta(value: number | null | undefined, digits = 0, suffix = ""): SafeHtml {
    if (value === null || value === undefined || !Number.isFinite(value)) return html`<span class="fi-num fi-flat">${EMPTY}</span>`;
    return html`<span class="fi-num ${trendClass(Number(value.toFixed(digits)))}">${fmtSigned(value, digits)}${suffix}</span>`;
}

/** 展開式明細（沿用 data-action="expand"，彈出視窗也能同步） */
function detailPanel(id: string, label: string, table: SafeHtml): SafeHtml {
    return html`<div class="fi-detail"><button type="button" class="fi-more" data-action="expand" data-target="${id}" aria-expanded="false" aria-controls="${id}">${label}</button><div class="fi-detail__panel fi-scroll" id="${id}" hidden>${table}</div></div>`;
}

interface ChartColumn {
    /** null = 該期沒有資料（保留空位，不壓縮時間軸） */
    value: number | null;
    title: string;
    /** 橫軸文字（只標示少數幾格） */
    tick?: string;
}

/** 單一數列長條圖：由 0 起算，最後一期以主色強調 */
function columnChart(columns: readonly ChartColumn[], ariaLabel: string): SafeHtml {
    const max = Math.max(0, ...columns.map((c) => c.value ?? 0));
    const slots = columns.map((c, i) => {
        const height = c.value !== null && c.value > 0 && max > 0 ? Math.max(1, (c.value / max) * 100) : 0;
        const bar = height > 0 ? html`<span class="fi-cols__bar${i === columns.length - 1 ? " fi-cols__bar--now" : ""}" style="height:${height.toFixed(1)}%"></span>` : null;
        // 金融業單月營收可能為負：畫不出由 0 起算的高度，以固定短線標示，數值見提示與明細
        const negative = c.value !== null && c.value < 0 ? html`<span class="fi-cols__bar fi-cols__bar--neg"></span>` : null;
        const tick = c.tick ? html`<span class="fi-cols__tick${i >= columns.length - 2 ? " fi-cols__tick--end" : ""}">${c.tick}</span>` : null;
        return html`<span class="fi-cols__slot" title="${c.title}">${bar ?? negative}${tick}</span>`;
    });
    return html`<div class="fi-cols" role="img" aria-label="${ariaLabel}">${slots}</div>`;
}

/** 走勢線：縱軸為區間最低～最高（非 0 起算，因此不填色），兩端數值由呼叫端以文字標示 */
function sparkline(points: ReadonlyArray<{ value: number; title: string }>, ariaLabel: string): SafeHtml | null {
    if (points.length < 2) return null;
    const values = points.map((p) => p.value);
    const lo = Math.min(...values);
    const hi = Math.max(...values);
    const y = (v: number): number => (hi === lo ? 50 : 100 - ((v - lo) / (hi - lo)) * 100);
    const path = values.map((v, i) => `${((i / (values.length - 1)) * 100).toFixed(2)},${y(v).toFixed(2)}`).join(" ");
    const hits = points.map((p) => html`<span class="fi-spark__hit" title="${p.title}"></span>`);
    return html`<div class="fi-spark" role="img" aria-label="${ariaLabel}"><svg class="fi-spark__svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polyline class="fi-spark__line" points="${path}" vector-effect="non-scaling-stroke"/></svg><span class="fi-spark__dot" style="top:${y(values.at(-1) ?? lo).toFixed(1)}%"></span><span class="fi-spark__hits">${hits}</span></div>`;
}

/** 表格內的小長條（數值已在旁邊以文字顯示，故對輔助技術隱藏） */
function miniBar(value: number | null, max: number): SafeHtml | null {
    if (value === null || !(max > 0)) return null;
    const width = Math.min(100, (Math.abs(value) / max) * 100);
    return html`<span class="fi-mini" aria-hidden="true"><span class="fi-mini__fill${value < 0 ? " fi-mini__fill--neg" : ""}" style="width:${width.toFixed(1)}%"></span></span>`;
}

const maxAbs = (values: ReadonlyArray<number | null>): number => Math.max(0, ...values.map((v) => Math.abs(v ?? 0)));

// ============================================================================
// 📝 基本資料
// ============================================================================

export interface RevenueMix {
    items: Array<{ name: string; pct: number }>;
    year: string | null;
}

/** 解析營收比重字串，例如「晶圓-5奈米30.98%、其他14.08% (2025年)」 */
export function parseRevenueMix(text: string): RevenueMix | null {
    if (!text) return null;
    let body = text.trim();
    let year: string | null = null;
    const yearMatch = /[（(]\s*(\d{4}\s*年?[^)）]*)[)）]\s*$/.exec(body);
    if (yearMatch) {
        year = (yearMatch[1] ?? "").trim();
        body = body.slice(0, yearMatch.index).trim();
    }
    const items: Array<{ name: string; pct: number }> = [];
    for (const segment of body.split(/[、,，;；]/)) {
        const m = /^(.*?)\s*(-?\d+(?:\.\d+)?)\s*%$/.exec(segment.trim());
        if (!m) continue;
        const name = (m[1] ?? "").trim();
        const pct = Number(m[2]);
        if (name && Number.isFinite(pct)) items.push({ name, pct });
    }
    if (items.length === 0) return null;
    items.sort((a, b) => b.pct - a.pct);
    return { items, year };
}

function revenueMixHtml(text: string): SafeHtml | null {
    const mix = parseRevenueMix(text);
    if (!mix) return text ? html`<span>${text}</span>` : null;
    const max = Math.max(...mix.items.map((i) => i.pct), 1);
    const rowHtml = (i: { name: string; pct: number }): SafeHtml =>
        html`<div class="fi-mix__row"><span class="fi-mix__name" title="${i.name}">${i.name}</span><span class="fi-mix__track"><span class="fi-mix__fill" style="width:${Math.max(2, (i.pct / max) * 100).toFixed(1)}%"></span></span><span class="fi-mix__pct fi-num">${fmtNumber(i.pct, 2)}%</span></div>`;
    const top = mix.items.slice(0, 5).map(rowHtml);
    const rest = mix.items.slice(5).map(rowHtml);
    const more =
        rest.length > 0
            ? html`<div class="fi-overflow" id="fi-more-revenue" hidden>${rest}</div><div><button type="button" class="fi-more" data-action="expand" data-target="fi-more-revenue" aria-expanded="false">其他 ${rest.length} 項</button></div>`
            : null;
    const yearNote = mix.year ? html`<div class="fi-note">資料年度：${mix.year}</div>` : null;
    return html`<div class="fi-mix">${top}${more}</div>${yearNote}`;
}

export function basicContent(basic: BasicInfo | null, industries: readonly string[], concepts: readonly string[]): SafeHtml | null {
    const sortedConcepts = [...concepts].sort((a, b) => a.localeCompare(b, "zh-Hant"));
    const people = basic ? joinHtml([basic.chairman ? html`董事長 <span class="fi-strong">${basic.chairman}</span>` : null, basic.president ? html`總經理 <span class="fi-strong">${basic.president}</span>` : null], " · ") : null;
    const dates = basic ? joinHtml([basic.foundedDate ? html`成立 ${basic.foundedDate}` : null, basic.listedDate ? html`上市櫃 ${basic.listedDate}` : null], " · ") : null;
    const site = basic?.website ? safeHttpUrl(basic.website) : null;

    const rows = [
        row("營收比重", basic ? revenueMixHtml(basic.revenueMix) : null),
        row("產業", chipList(industries.map((n) => categoryChip("產業", n)), LIMITS.chips, "industry")),
        row("概念", chipList(sortedConcepts.map((n) => categoryChip("概念", n)), LIMITS.chips, "concept")),
        row("經營", people && people.value ? people : null),
        row("日期", dates && dates.value ? dates : null),
        row("官網", site ? html`<a class="fi-chip" href="${site}" target="_blank" rel="noopener noreferrer">${site.replace(/^https?:\/\//, "").replace(/\/$/, "")} ↗</a>` : null),
    ];
    const out = joinHtml(rows);
    return out.value ? out : null;
}

// ============================================================================
// 💼 主力買賣
// ============================================================================

function divergingBar(ratio: number, scale = 30): SafeHtml {
    const half = (Math.min(Math.abs(ratio), scale) / scale) * 50;
    const dir = ratio >= 0 ? "up" : "down";
    return html`<span class="fi-bar" aria-hidden="true"><span class="fi-bar__fill fi-bar__fill--${dir}" style="width:${half.toFixed(1)}%"></span></span>`;
}

export function majorContent(summary: MajorSummary): SafeHtml | null {
    const periods = summary.periods;
    const failedDays = new Set(summary.failedDays ?? []);
    if (periods.every((p) => p === null) && failedDays.size === 0) return null;
    const date = periods.find((p): p is MajorPeriod => p !== null)?.date ?? "";
    const usesFallback = periods.some((p) => p?.volumeSource === "finmind");

    const rows = MAJOR_PERIODS.map((days, i) => {
        const p = periods[i] ?? null;
        if (!p) return html`<tr class="fi-table__muted"><td>主${days}</td><td class="fi-num">${EMPTY}</td><td class="fi-num">${EMPTY}</td><td class="fi-num">${EMPTY}</td><td class="fi-num">${failedDays.has(days) ? UNAVAILABLE : EMPTY}</td><td></td></tr>`;
        // 顏色依「顯示的張數」決定：淨額不足半張顯示 0，不套用買賣超顏色
        const netLots = roundHalfAway((p.netBuy - Math.abs(p.netSell)) / 1000);
        return html`<tr title="${`區間成交量 ${fmtLots(p.volume)} 張`}"><td>主${days}</td><td class="fi-num fi-up">${fmtLots(p.netBuy)}</td><td class="fi-num fi-down">${fmtLots(Math.abs(p.netSell))}</td><td class="fi-num ${trendClass(netLots)}">${fmtSigned(netLots)}</td><td class="fi-num ${trendClass(p.ratio)}"><strong>${fmtPercent(p.ratio, 2, true)}</strong></td><td>${divergingBar(p.ratio)}</td></tr>`;
    });

    return html`<table class="fi-table"><thead><tr><th>區間</th><th class="fi-num">買超(張)</th><th class="fi-num">賣超(張)</th><th class="fi-num">淨額(張)</th><th class="fi-num">占比</th><th></th></tr></thead><tbody>${rows}</tbody></table><div class="fi-note">${date ? `資料日 ${date} · ` : ""}占比 = (前 15 大買超 − 前 15 大賣超) ÷ 區間成交量${usesFallback ? "（部分區間成交量取自 FinMind）" : ""}${failedDays.size > 0 ? "；「暫缺」的區間為載入失敗，不代表沒有買賣" : ""}</div>`;
}

/** 主力資料的區塊副標（顯示主1占比） */
export function majorMeta(summary: MajorSummary): string {
    const p1 = summary.periods[0];
    if (p1) return `主1 ${fmtPercent(p1.ratio, 2, true)}`;
    return (summary.failedDays ?? []).includes(1) ? "主1 暫缺" : "";
}

// ============================================================================
// 🏛️ 法人連續買賣超
// ============================================================================

/**
 * @param failed 該法人的連買或連賣清單載入失敗（此時「沒有資料」不代表「不在排行中」）
 */
function streakCell(item: ContinuousItem | null, failed: boolean): SafeHtml {
    if (!item) return failed ? UNAVAILABLE : html`<span class="fi-muted" title="今日未進入連續買賣超排行">${EMPTY}</span>`;
    const isBuy = item.direction === "buy";
    const badge = item.turned ? html` <span class="fi-badge fi-badge--${isBuy ? "up" : "down"}" title="${`前一日為連${isBuy ? "賣" : "買"} ${item.previousDays} 天`}">${isBuy ? "轉買" : "轉賣"}</span>` : null;
    return html`<span class="${isBuy ? "fi-up" : "fi-down"}"><strong>連${isBuy ? "買" : "賣"} ${item.days} 天</strong></span>${badge}`;
}

export function continuousContent(m: MarketSnapshot): SafeHtml | null {
    const unavailable = new Set(m.unavailable ?? []);
    // ETF 等標的不在排行清單中，清單載入失敗與否都不影響
    const trustFailed = !m.isFund && (unavailable.has("trustBuy") || unavailable.has("trustSell"));
    const foreignFailed = !m.isFund && (unavailable.has("foreignBuy") || unavailable.has("foreignSell"));
    const anyFailed = trustFailed || foreignFailed || unavailable.has("trustHold") || unavailable.has("foreignHold");
    if (!m.trust && !m.foreign && m.trustHoldPct === null && m.foreignHoldPct === null && !anyFailed) return null;

    const holdCell = (hold: number | null, failed: boolean): SafeHtml | string => (hold === null && failed ? UNAVAILABLE : fmtPercent(hold, 2));
    // 連續買賣超排行只收錄股票：ETF 等標的不可寫成「未進入排行」
    const rowFor = (label: string, item: ContinuousItem | null, hold: number | null, failed: boolean, holdFailed: boolean): SafeHtml =>
        m.isFund && !item ? html`<tr><td><strong>${label}</strong></td><td class="fi-num">${holdCell(hold, holdFailed)}</td><td colspan="3" class="fi-muted">來源未提供 ETF 排行</td></tr>` : html`<tr><td><strong>${label}</strong></td><td class="fi-num">${holdCell(hold, holdFailed)}</td><td>${streakCell(item, failed)}</td><td class="fi-num ${trendClass(item?.lots)}">${item ? `${fmtSigned(item.lots)} 張` : EMPTY}</td><td class="fi-num ${trendClass(item?.amountThousand)}">${item ? (item.amountThousand > 0 ? "+" : "") + fmtThousandTwd(item.amountThousand) : EMPTY}</td></tr>`;
    const tradeDate = m.trust?.date || m.foreign?.date || "";
    const holdDate = m.holdDate ? fmtDate(m.holdDate) : "";
    const date = tradeDate && holdDate && tradeDate !== holdDate ? `買賣 ${tradeDate}、持股比 ${holdDate}` : tradeDate || holdDate;
    return html`<table class="fi-table"><thead><tr><th>法人</th><th class="fi-num">持股比</th><th>連續買賣</th><th class="fi-num">當日淨買賣</th><th class="fi-num">當日金額</th></tr></thead><tbody>${rowFor("投信", m.trust, m.trustHoldPct, trustFailed, unavailable.has("trustHold"))}${rowFor("外資", m.foreign, m.foreignHoldPct, foreignFailed, unavailable.has("foreignHold"))}</tbody></table>${date ? html`<div class="fi-note">資料日 ${date}</div>` : null}${anyFailed ? html`<div class="fi-note">部分法人資料載入失敗，標示「暫缺」的欄位不代表沒有買賣</div>` : null}`;
}

export function continuousMeta(m: MarketSnapshot): string {
    const part = (label: string, item: ContinuousItem | null): string | null => (item ? `${label}連${item.direction === "buy" ? "買" : "賣"}${item.days}` : null);
    return [part("投信", m.trust), part("外資", m.foreign)].filter(Boolean).join(" · ");
}

// ============================================================================
// 🔗 關係企業 / 投資佈局
// ============================================================================

const RELATION_COLORS = {
    alliances: "#1fa9a0",
    suppliers: "#4c8bf5",
    customers: "#8e6cf0",
    rivals: "#f08c2e",
    investOuts: "#b07d48",
    investIns: "#6f86a6",
} as const;

function relationRow(label: string, key: keyof typeof RELATION_COLORS, items: readonly RelationItem[], selfId: string): SafeHtml | null {
    if (items.length === 0) return null;
    return row(`${label}`, chipList(items.map((i) => relationChip(i, selfId)), LIMITS.chips, `rel-${key}`), RELATION_COLORS[key]);
}

export function relationContent(groups: readonly string[], rel: Relations | null, selfId: string): SafeHtml | null {
    const rows = [
        row("集團", chipList(groups.map((g) => categoryChip("集團", g)), LIMITS.chips, "groups")),
        rel ? relationRow("策略聯盟", "alliances", rel.alliances, selfId) : null,
        rel ? relationRow("供應商", "suppliers", rel.suppliers, selfId) : null,
        rel ? relationRow("客戶", "customers", rel.customers, selfId) : null,
        rel ? relationRow("競爭對手", "rivals", rel.rivals, selfId) : null,
    ];
    const out = joinHtml(rows);
    if (!out.value) return null;
    return rel && rel.failed > 0 ? html`${out}<div class="fi-note">有 ${rel.failed} 類關係資料載入失敗，未列出的類別不代表沒有</div>` : out;
}

export function investContent(rel: Relations): SafeHtml | null {
    const out = joinHtml([relationRow("轉投資", "investOuts", rel.investOuts, ""), relationRow("被投資", "investIns", rel.investIns, "")]);
    return out.value ? out : null;
}

export function relationMeta(rel: Relations | null): string {
    if (!rel) return "";
    const n = rel.suppliers.length + rel.customers.length + rel.rivals.length + rel.alliances.length;
    return n > 0 ? `${n} 家` : "";
}

// ============================================================================
// 🎯 機構評等
// ============================================================================

/** 評等強度（用於判斷調升 / 調降）；未知評等回傳 null */
export function ratingStrength(rating: string): number | null {
    const r = rating.replace(/\s+/g, "").toLowerCase();
    if (!r) return null;
    if (/強力買進|強烈買進|強力推薦|strongbuy/.test(r)) return 5;
    if (/買進|加碼|優於大盤|增加持股|推薦|outperform|overweight|^buy$|^add$/.test(r)) return 4;
    if (/中立|持有|區間操作|持平|市場同步|中性|hold|neutral|marketperform|equalweight/.test(r)) return 3;
    if (/減碼|劣於大盤|降低持股|underperform|underweight|reduce/.test(r)) return 2;
    if (/賣出|放空|^sell$/.test(r)) return 1;
    return null;
}

export interface RatingStats {
    recent: RatingItem[];
    count: number;
    max: number | null;
    min: number | null;
    avg: number | null;
}

/** 篩選近 N 個月的評等並計算目標價統計 */
export function ratingStats(ratings: readonly RatingItem[], cutoffEpochDay: number): RatingStats {
    const recent = ratings.filter((r) => {
        const d = dateToEpochDay(r.date);
        return d !== null && d >= cutoffEpochDay;
    });
    const targets = recent.map((r) => r.target).filter((t): t is number => t !== null && t > 0);
    return {
        recent,
        count: recent.length,
        max: targets.length ? Math.max(...targets) : null,
        min: targets.length ? Math.min(...targets) : null,
        avg: targets.length ? targets.reduce((a, b) => a + b, 0) / targets.length : null,
    };
}

const upside = (target: number | null, price: number | null): number | null => (target !== null && price !== null && price > 0 ? ((target - price) / price) * 100 : null);

function rangeBar(stats: RatingStats, price: number | null): SafeHtml | null {
    if (stats.min === null || stats.max === null || stats.avg === null) return null;
    const lo = Math.min(stats.min, price ?? stats.min);
    const hi = Math.max(stats.max, price ?? stats.max);
    const span = hi - lo || 1;
    const pos = (v: number): string => `${(((v - lo) / span) * 100).toFixed(1)}%`;
    const nowMark = price !== null && price > 0 ? html`<span class="fi-range__mark fi-range__now" style="left:${pos(price)}" title="${`現價 ${fmtNumber(price, 2)}`}"></span>` : null;
    return html`<div class="fi-range" role="img" aria-label="${`目標價區間 ${fmtNumber(stats.min, 2)} 至 ${fmtNumber(stats.max, 2)}，平均 ${fmtNumber(stats.avg, 2)}`}"><span class="fi-range__mark fi-range__avg" style="left:${pos(stats.avg)}" title="${`平均目標價 ${fmtNumber(stats.avg, 2)}`}"></span>${nowMark}<span class="fi-range__label fi-range__label--left">${fmtNumber(lo, 0)}</span><span class="fi-range__label fi-range__label--right">${fmtNumber(hi, 0)}</span></div>`;
}

export function ratingContent(ratings: readonly RatingItem[], price: number | null, cutoffEpochDay: number, months: number): SafeHtml {
    const stats = ratingStats(ratings, cutoffEpochDay);
    if (stats.count === 0) return emptyBlock(`近 ${months} 個月無機構評等`);

    const pctHtml = (v: number | null): SafeHtml => (v === null ? html`` : html` <span class="fi-num ${trendClass(v)}">(${fmtPercent(v, 1, true)})</span>`);
    const summary =
        stats.avg !== null
            ? html`<div>近 ${months} 個月 <strong>${stats.count}</strong> 筆 · 平均目標價 <strong class="fi-num">${fmtNumber(stats.avg, 2)}</strong>${pctHtml(upside(stats.avg, price))} · 最高 <span class="fi-num">${fmtNumber(stats.max, 2)}</span>${pctHtml(upside(stats.max, price))} · 最低 <span class="fi-num">${fmtNumber(stats.min, 2)}</span>${pctHtml(upside(stats.min, price))}</div>${rangeBar(stats, price)}`
            : html`<div>近 ${months} 個月 <strong>${stats.count}</strong> 筆評等</div>`;

    const rowHtml = (r: RatingItem, i: number): SafeHtml => {
        const now = ratingStrength(r.rating);
        const before = ratingStrength(r.previous);
        let change: SafeHtml | null = null;
        if (r.previous && r.previous !== r.rating) {
            if (now !== null && before !== null && now !== before) change = html` <span class="fi-badge fi-badge--${now > before ? "up" : "down"}" title="${`前次：${r.previous}`}">${now > before ? "▲ 調升" : "▼ 調降"}</span>`;
            else change = html` <span class="fi-badge" title="${`前次：${r.previous}`}">變更</span>`;
        }
        const up = upside(r.target, price);
        const showDate = i === 0 || stats.recent[i - 1]?.date !== r.date;
        return html`<tr><td class="fi-num fi-muted">${showDate ? r.date : ""}</td><td>${r.broker}</td><td>${r.rating}${change}</td><td class="fi-num">${r.target !== null ? fmtNumber(r.target, r.target % 1 === 0 ? 0 : 2) : EMPTY}</td><td class="fi-num ${trendClass(up)}">${fmtPercent(up, 1, true)}</td></tr>`;
    };

    const rows = stats.recent.map(rowHtml);
    const visible = rows.slice(0, LIMITS.ratings);
    const rest = rows.slice(LIMITS.ratings);
    const table = html`<table class="fi-table"><thead><tr><th>日期</th><th>機構</th><th>評等</th><th class="fi-num">目標價</th><th class="fi-num">潛在空間</th></tr></thead><tbody>${visible}</tbody>${rest.length ? html`<tbody class="fi-overflow" id="fi-more-ratings" hidden>${rest}</tbody>` : null}</table>`;
    const more = rest.length ? html`<button type="button" class="fi-more" data-action="expand" data-target="fi-more-ratings" aria-expanded="false">顯示全部 ${rows.length} 筆</button>` : null;
    return html`${summary}${table}${more}`;
}

export function ratingMeta(ratings: readonly RatingItem[], price: number | null, cutoffEpochDay: number): string {
    const s = ratingStats(ratings, cutoffEpochDay);
    if (s.count === 0) return "";
    const up = upside(s.avg, price);
    return up === null ? `${s.count} 筆` : `${s.count} 筆 · 均價 ${fmtPercent(up, 1, true)}`;
}

// ============================================================================
// 📦 ETF 持股
// ============================================================================

export function etfContent(list: readonly EtfHolding[], basic: BasicInfo | null): SafeHtml | null {
    if (list.length === 0) return null;
    const totalShares = list.reduce((sum, e) => sum + e.shares, 0);
    const issued = basic?.sharesThousand ? basic.sharesThousand * 1000 : null;
    const ofIssued = issued ? (totalShares / issued) * 100 : null;
    const rowHtml = (e: EtfHolding): SafeHtml =>
        html`<tr><td><a class="fi-link" href="${stockPath(e.symbol)}" data-fi-nav="${e.symbol}" title="${`前往 ${e.name}（${e.symbol}）`}">${e.symbol}</a> <span class="fi-muted">${e.name !== e.symbol ? e.name : ""}</span></td><td class="fi-num">${fmtPercent(e.ratio, 2)}</td><td class="fi-num">${fmtSharesAsLots(e.shares)}</td></tr>`;
    const rows = list.map(rowHtml);
    const visible = rows.slice(0, LIMITS.etf);
    const rest = rows.slice(LIMITS.etf);
    const summary = html`<div style="margin-bottom:6px">共 <strong>${list.length}</strong> 檔 ETF 持有 · 合計 <strong class="fi-num">${fmtSharesAsLots(totalShares)}</strong>${ofIssued !== null ? html` · 約占發行股數 <strong class="fi-num">${fmtPercent(ofIssued, 2)}</strong>` : null}</div>`;
    const table = html`<table class="fi-table"><thead><tr><th>ETF</th><th class="fi-num" title="此股在該 ETF 中的權重">權重</th><th class="fi-num">持有</th></tr></thead><tbody>${visible}</tbody>${rest.length ? html`<tbody class="fi-overflow" id="fi-more-etf" hidden>${rest}</tbody>` : null}</table>`;
    const more = rest.length ? html`<button type="button" class="fi-more" data-action="expand" data-target="fi-more-etf" aria-expanded="false" aria-controls="fi-more-etf">顯示全部 ${rows.length} 檔</button>` : null;
    return html`${summary}${table}${more}`;
}

/** FindBillion 啟用 Cloudflare 驗證、擴充功能無法直接取得時的說明 */
export function etfUnavailable(stockId: string): SafeHtml {
    return html`<div class="fi-empty">資料來源 FindBillion 目前要求瀏覽器驗證，擴充功能無法直接取得。<br><a class="fi-chip" href="${findBillionEtfPage(stockId)}" target="_blank" rel="noopener noreferrer">在 FindBillion 查看持有 ${stockId} 的 ETF ↗</a> <button type="button" class="fi-link-btn" data-action="retry" data-section="etf">完成驗證後重試</button></div>`;
}

// ============================================================================
// 💹 財務指標
// ============================================================================

interface Kpi {
    /** 對應的全市場清單 id，用來區分「載入失敗」與「沒有資料」 */
    source?: MarketListId;
    label: string;
    value: string;
    tone?: "down";
    title: string;
}

const dateNote = (m: MetricValue, quarterly: boolean): string => (m.date ? (quarterly ? `${quarterLabel(m.date)} 單季` : `資料日 ${m.date}`) : "");

export function financeContent(m: MarketSnapshot | null, basic: BasicInfo | null, price: number | null): SafeHtml | null {
    const capital100M = basic?.capitalThousand ? basic.capitalThousand / 100_000 : null;
    const marketCap100M = basic?.sharesThousand && price ? (price * basic.sharesThousand) / 100_000 : null;

    const kpis: Kpi[] = [];
    const unavailable = new Set(m?.unavailable ?? []);
    if (m) {
        kpis.push(
            // 不適用時顯示「—」而非 0.00
            { source: "pe", label: "本益比", value: m.pe.value !== null && m.pe.value > 0 ? fmtNumber(m.pe.value, 2) : EMPTY, title: `${peNotApplicable(m.pe.value) ?? "股價 ÷ 近四季 EPS"}。${dateNote(m.pe, false)}` },
            { source: "pb", label: "股價淨值比", value: fmtNumber(m.pb.value, 2), title: `股價 ÷ 每股淨值。${dateNote(m.pb, false)}` },
            { source: "eps", label: `EPS${m.eps.date ? `（${quarterLabel(m.eps.date)}）` : ""}`, value: fmtNumber(m.eps.value, 2), tone: (m.eps.value ?? 0) < 0 ? "down" : undefined, title: `每股盈餘，單季數據。${dateNote(m.eps, true)}` },
            { source: "dividendYield", label: "殖利率", value: fmtPercent(m.dividendYield.value, 2), title: `現金股利 ÷ 股價。${dateNote(m.dividendYield, false)}` },
            { source: "nav", label: "每股淨值", value: fmtNumber(m.nav.value, 2), title: `${dateNote(m.nav, true).replace(" 單季", "")}` },
            { source: "grossMargin", label: "毛利率", value: fmtPercent(m.grossMargin.value, 2), title: `單季毛利率。${dateNote(m.grossMargin, true)}` },
            { source: "roe", label: "ROE（單季）", value: fmtPercent(m.roe.value, 2), tone: (m.roe.value ?? 0) < 0 ? "down" : undefined, title: `股東權益報酬率，單季數據（未年化）。${dateNote(m.roe, true)}` },
            { source: "roa", label: "ROA（單季）", value: fmtPercent(m.roa.value, 2), tone: (m.roa.value ?? 0) < 0 ? "down" : undefined, title: `資產報酬率，單季數據（未年化）。${dateNote(m.roa, true)}` }
        );
    }
    kpis.push(
        { label: "股本", value: fmtHundredMillion(capital100M), title: basic?.parValue ? `實收資本額，每股面額 ${fmtNumber(basic.parValue, 2)} 元` : "實收資本額" },
        { label: "市值", value: fmtHundredMillion(marketCap100M), title: "目前股價 × 發行股數" }
    );

    if (kpis.every((k) => k.value === EMPTY)) return null;
    const missing = (k: Kpi): boolean => k.value === EMPTY && k.source !== undefined && unavailable.has(k.source);
    const tiles = kpis.map((k) => html`<div class="fi-kpi" title="${k.title}"><div class="fi-kpi__label">${k.label}</div><div class="fi-kpi__value${k.tone ? " fi-down" : ""}">${missing(k) ? UNAVAILABLE : k.value}</div></div>`);
    const quarter = m?.eps.date ? quarterLabel(m.eps.date) : null;
    const daily = m?.pe.date ?? null;
    const note = quarter || daily ? html`<div class="fi-note">${quarter ? `EPS、毛利率、ROE、ROA 為 ${quarter} 單季數據` : ""}${quarter && daily ? "；" : ""}${daily ? `本益比、股價淨值比、殖利率資料日 ${daily}` : ""}</div>` : null;
    return html`<div class="fi-kpis">${tiles}</div>${note}${kpis.some(missing) ? html`<div class="fi-note">標示「暫缺」的指標為載入失敗，不代表沒有資料</div>` : null}`;
}

// ============================================================================
// 📈 月營收
// ============================================================================

const REVENUE_MONTHS = 24;

/** "2026-11" → 可加減的月序號；格式不符回傳 null */
function monthIndex(month: string): number | null {
    const m = /^(\d{4})-(\d{2})$/.exec(month);
    if (!m) return null;
    const mm = Number(m[2]);
    return mm >= 1 && mm <= 12 ? Number(m[1]) * 12 + mm - 1 : null;
}

const monthText = (month: string): string => month.replace("-", "/");

/** 營收（元）→ 億 / 萬 */
const fmtTwd = (twd: number | null | undefined): string => fmtThousandTwd(twd === null || twd === undefined ? null : twd / 1000);

const validMonths = (list: readonly RevenueMonth[]): RevenueMonth[] => list.filter((r) => monthIndex(r.month) !== null && Number.isFinite(r.revenue)).sort((a, b) => a.month.localeCompare(b.month));

export function revenueContent(list: readonly RevenueMonth[]): SafeHtml | null {
    const months = validMonths(list);
    const latest = months.at(-1);
    if (!latest) return null;
    const last = monthIndex(latest.month) as number;
    const byIndex = new Map(months.map((r) => [monthIndex(r.month) as number, r]));
    const first = Math.max(last - REVENUE_MONTHS + 1, monthIndex(months[0]?.month ?? latest.month) as number);
    const shown = months.filter((r) => (monthIndex(r.month) as number) >= first);

    const columns: ChartColumn[] = [];
    for (let i = first; i <= last; i++) {
        const r = byIndex.get(i);
        const year = Math.floor(i / 12);
        const label = `${year}/${String((i % 12) + 1).padStart(2, "0")}`;
        // 橫軸只標年份：每年 1 月；起始年份只有在離下一個 1 月夠遠時才標，避免文字重疊
        const tick = i % 12 === 0 || (i === first && 12 - (i % 12) >= 3 && last - first >= 3) ? String(year) : undefined;
        columns.push({ value: r?.revenue ?? null, tick, title: r ? `${label} 營收 ${fmtTwd(r.revenue)} · 年增 ${fmtPercent(r.yoy, 2, true)}` : `${label} 無資料` });
    }

    const high = shown.reduce((a, b) => (b.revenue > a.revenue ? b : a), latest);
    const low = shown.reduce((a, b) => (b.revenue < a.revenue ? b : a), latest);
    const range = `${monthText(shown[0]?.month ?? latest.month)}～${monthText(latest.month)}`;
    const aria = `${range} 每月營收長條圖。最新 ${monthText(latest.month)} ${fmtTwd(latest.revenue)}；最高 ${monthText(high.month)} ${fmtTwd(high.revenue)}；最低 ${monthText(low.month)} ${fmtTwd(low.revenue)}`;

    const tile = (label: string, value: SafeHtml | string, title: string): SafeHtml => html`<div class="fi-kpi" title="${title}"><div class="fi-kpi__label">${label}</div><div class="fi-kpi__value">${value}</div></div>`;
    const month = Number(latest.month.slice(5));
    const tiles = html`<div class="fi-kpis">${tile(`${monthText(latest.month)} 營收`, fmtTwd(latest.revenue), "合併營收，月份為營收所屬月份")}${tile("月增", delta(latest.mom, 2, "%"), "與前一個月相比")}${tile("年增", delta(latest.yoy, 2, "%"), "與去年同月相比")}${tile("累計年增", delta(latest.ytdYoy, 2, "%"), `今年 1～${month} 月累計營收，與去年同期相比`)}</div>`;

    const rows = [...shown].reverse().map((r) => html`<tr><td class="fi-num fi-left">${monthText(r.month)}</td><td class="fi-num">${fmtTwd(r.revenue)}</td><td class="fi-num">${delta(r.mom, 2, "%")}</td><td class="fi-num">${delta(r.yoy, 2, "%")}</td><td class="fi-num">${delta(r.ytdYoy, 2, "%")}</td></tr>`);
    const table = html`<table class="fi-table" aria-label="每月營收明細"><thead><tr><th>月份</th><th class="fi-num">營收</th><th class="fi-num">月增</th><th class="fi-num">年增</th><th class="fi-num">累計年增</th></tr></thead><tbody>${rows}</tbody></table>`;
    const chart = columns.length >= 2 ? html`<div class="fi-chart"><div class="fi-chart__head"><span>${range}</span><span>最高 ${monthText(high.month)} <span class="fi-num">${fmtTwd(high.revenue)}</span></span></div>${columnChart(columns, aria)}</div>` : null;
    return html`${tiles}${chart}${detailPanel("fi-more-revenue-months", `${rows.length} 個月明細`, table)}<div class="fi-note">月份為營收所屬月份${low.revenue < 0 ? " · 綠色短線為負值月份" : ""} · 來源 FinMind</div>`;
}

export function revenueMeta(list: readonly RevenueMonth[]): string {
    const latest = validMonths(list).at(-1);
    if (!latest) return "";
    return latest.yoy === null ? monthText(latest.month) : `${monthText(latest.month)} 年增 ${fmtPercent(latest.yoy, 2, true)}`;
}

// ============================================================================
// 💰 股利與除權息
// ============================================================================

interface ExEvent {
    date: string;
    day: number;
    kind: "除息" | "除權" | "除權息";
    item: DividendItem;
}

/** 一筆股利的除息 / 除權事件；同一天則合併為「除權息」 */
function exEvents(item: DividendItem): ExEvent[] {
    const cash = dateToEpochDay(item.exDate);
    const right = dateToEpochDay(item.exRightDate);
    if (item.exDate && cash !== null && cash === right) return [{ date: item.exDate, day: cash, kind: "除權息", item }];
    const out: ExEvent[] = [];
    if (item.exDate && cash !== null) out.push({ date: item.exDate, day: cash, kind: "除息", item });
    if (item.exRightDate && right !== null) out.push({ date: item.exRightDate, day: right, kind: "除權", item });
    return out;
}

/** 今天（台北）以後最近的除權息事件；含今天 */
function nextExEvent(list: readonly DividendItem[], now: Date): (ExEvent & { inDays: number }) | null {
    const today = dateToEpochDay(taipeiDate(now)) ?? 0;
    const next = list.flatMap(exEvents).filter((e) => e.day >= today).sort((a, b) => a.day - b.day)[0];
    return next ? { ...next, inDays: next.day - today } : null;
}

const daysText = (n: number): string => (n === 0 ? "今天" : `${n} 天後`);

const DIVIDEND_YEARS = 6;
const DIVIDEND_EVENTS = 8;

export function dividendContent(list: readonly DividendItem[], now: Date): SafeHtml | null {
    if (list.length === 0) return null;

    const next = nextExEvent(list, now);
    const amounts = (d: DividendItem): string => [d.cash > 0 ? `現金 ${fmtDecimal(d.cash)} 元` : null, d.stock > 0 ? `股票 ${fmtDecimal(d.stock)} 元` : null].filter(Boolean).join("、") || "金額未公告";
    const upcoming = next ? html`<div class="fi-fact"><strong>${next.kind}日 <span class="fi-num">${fmtDate(next.date)}</span>（${daysText(next.inDays)}）</strong><span>${next.item.period} · ${amounts(next.item)}${next.item.payDate ? ` · 發放日 ${fmtDate(next.item.payDate)}` : ""}</span></div>` : null;

    const years = new Map<string, { cash: number; stock: number; count: number }>();
    for (const d of list) {
        const year = /^\d{4}/.exec(d.period)?.[0] ?? d.period;
        const sum = years.get(year) ?? { cash: 0, stock: 0, count: 0 };
        years.set(year, { cash: sum.cash + d.cash, stock: sum.stock + d.stock, count: sum.count + 1 });
    }
    // 期間無法辨識年份者（例如「不適用」）排在最後
    const yearKey = (year: string): number => (/^\d{4}$/.test(year) ? Number(year) : 0);
    const annual = [...years].sort(([a], [b]) => yearKey(b) - yearKey(a));
    const maxCash = maxAbs(annual.map(([, y]) => y.cash));
    const yearRows = annual.map(([year, y]) => html`<tr><td class="fi-num fi-left">${year}</td><td class="fi-num">${fmtDecimal(y.cash)}</td><td class="fi-mini-cell">${miniBar(y.cash, maxCash)}</td><td class="fi-num">${fmtDecimal(y.stock)}</td><td class="fi-num">${y.count}</td></tr>`);
    const yearTable = html`<div class="fi-group-title">依所屬年度</div><div class="fi-scroll"><table class="fi-table" aria-label="各年度股利合計"><thead><tr><th>年度</th><th class="fi-num">現金(元)</th><th></th><th class="fi-num">股票(元)</th><th class="fi-num">次數</th></tr></thead><tbody>${yearRows.slice(0, DIVIDEND_YEARS)}</tbody>${yearRows.length > DIVIDEND_YEARS ? html`<tbody class="fi-overflow" id="fi-more-dividend-years" hidden>${yearRows.slice(DIVIDEND_YEARS)}</tbody>` : null}</table></div>${yearRows.length > DIVIDEND_YEARS ? html`<button type="button" class="fi-more" data-action="expand" data-target="fi-more-dividend-years" aria-expanded="false" aria-controls="fi-more-dividend-years">顯示全部 ${yearRows.length} 年</button>` : null}`;

    const eventRows = list.map((d) => {
        const events = exEvents(d);
        const ex = events.length ? joinHtml(events.map((e) => html`<span class="fi-nowrap">${fmtDate(e.date)}${e.kind === "除息" ? "" : ` ${e.kind}`}</span>`), raw("<br>")) : html`<span class="fi-muted">未公告</span>`;
        const isNext = next !== null && next.item === d;
        return html`<tr${isNext ? raw(' class="fi-table__mark"') : ""}><td>${d.period}</td><td class="fi-num">${fmtDecimal(d.cash)}</td><td class="fi-num">${fmtDecimal(d.stock)}</td><td class="fi-num">${ex}</td><td class="fi-num">${d.payDate ? fmtDate(d.payDate) : EMPTY}</td></tr>`;
    });
    const eventTable = html`<div class="fi-group-title">除權息紀錄</div><div class="fi-scroll"><table class="fi-table" aria-label="除權息紀錄"><thead><tr><th>期間</th><th class="fi-num">現金(元)</th><th class="fi-num">股票(元)</th><th class="fi-num">除息日</th><th class="fi-num">現金發放日</th></tr></thead><tbody>${eventRows.slice(0, DIVIDEND_EVENTS)}</tbody>${eventRows.length > DIVIDEND_EVENTS ? html`<tbody class="fi-overflow" id="fi-more-dividend-events" hidden>${eventRows.slice(DIVIDEND_EVENTS)}</tbody>` : null}</table></div>${eventRows.length > DIVIDEND_EVENTS ? html`<button type="button" class="fi-more" data-action="expand" data-target="fi-more-dividend-events" aria-expanded="false" aria-controls="fi-more-dividend-events">顯示全部 ${eventRows.length} 筆</button>` : null}`;

    return html`${upcoming}${yearTable}${eventTable}<div class="fi-note">年度為股利所屬期間（非發放年度），最近年度可能尚未公告完畢。金額為公告當時的每股金額，未還原股票分割或面額變更，跨分割的年度不宜直接相加或比較 · 來源 FinMind</div>`;
}

export function dividendMeta(list: readonly DividendItem[], now: Date): string {
    const next = nextExEvent(list, now);
    return next ? `${next.kind}日 ${fmtDate(next.date)}（${daysText(next.inDays)}）` : "";
}

// ============================================================================
// 🏦 融資融券
// ============================================================================

const MARGIN_DAYS = 20;

export function marginContent(list: readonly MarginDay[]): SafeHtml | null {
    const days = list.slice(-MARGIN_DAYS);
    const latest = days.at(-1);
    if (!latest) return null;

    const panel = (label: string, change: number, balance: (d: MarginDay) => number, extra: SafeHtml): SafeHtml => {
        const values = days.map(balance);
        const lo = fmtNumber(Math.min(...values));
        const hi = fmtNumber(Math.max(...values));
        const chart = sparkline(
            days.map((d) => ({ value: balance(d), title: `${fmtDate(d.date)} ${label} ${fmtNumber(balance(d))} 張` })),
            `近 ${days.length} 個交易日${label}走勢：由 ${fmtNumber(values[0])} 張到 ${fmtNumber(values.at(-1))} 張，最低 ${lo} 張、最高 ${hi} 張`
        );
        return html`<div class="fi-duo__cell"><div class="fi-duo__label">${label}</div><div class="fi-duo__value"><span class="fi-num">${fmtNumber(balance(latest))} 張</span> <span class="fi-duo__delta">${delta(change)}</span></div>${chart}<div class="fi-duo__foot"><span>低 <span class="fi-num">${lo}</span></span><span>高 <span class="fi-num">${hi}</span></span></div><div class="fi-duo__foot">${extra}</div></div>`;
    };
    const panels = html`<div class="fi-duo">${panel("融資餘額", latest.marginChange, (d) => d.marginBalance, html`<span>融資使用率 <strong class="fi-num">${fmtPercent(latest.marginUsage, 2)}</strong></span>`)}${panel("融券餘額", latest.shortChange, (d) => d.shortBalance, html`<span>券資比 <strong class="fi-num">${fmtPercent(latest.shortRatio, 2)}</strong></span>`)}</div>`;

    const rows = [...days].reverse().map((d) => html`<tr><td class="fi-num fi-left">${fmtDate(d.date).slice(5)}</td><td class="fi-num">${fmtNumber(d.marginBalance)}</td><td class="fi-num">${delta(d.marginChange)}</td><td class="fi-num">${fmtNumber(d.shortBalance)}</td><td class="fi-num">${delta(d.shortChange)}</td><td class="fi-num">${fmtPercent(d.shortRatio, 2)}</td></tr>`);
    const table = html`<table class="fi-table" aria-label="融資融券每日明細（張）"><thead><tr><th>日期</th><th class="fi-num">融資(張)</th><th class="fi-num">增減</th><th class="fi-num">融券(張)</th><th class="fi-num">增減</th><th class="fi-num">券資比</th></tr></thead><tbody>${rows}</tbody></table>`;
    return html`${panels}${detailPanel("fi-more-margin-days", `近 ${days.length} 日明細`, table)}<div class="fi-note">資料日 ${fmtDate(latest.date)} · 券資比 = 融券餘額 ÷ 融資餘額 · 走勢縱軸為區間低～高，兩圖刻度不同 · 來源 FinMind</div>`;
}

export function marginMeta(list: readonly MarginDay[]): string {
    const latest = list.at(-1);
    return latest ? `融資 ${fmtSigned(latest.marginChange)} · 融券 ${fmtSigned(latest.shortChange)} 張` : "";
}

// ============================================================================
// 📐 估值區間與季度趨勢
// ============================================================================

const fmtPercentile = (p: number): string => fmtDecimal(p, 0, 1);

function valuationRow(label: string, range: ValuationRange | null, unit: string, missing = "來源沒有資料"): SafeHtml {
    if (!range) return html`<div class="fi-val"><div class="fi-val__head"><span class="fi-val__label">${label}</span><span class="fi-muted">${missing}</span></div></div>`;
    const value = (v: number): string => `${fmtNumber(v, 2)}${unit}`;
    const span = range.max - range.min;
    const pos = (v: number): string => `${(span > 0 ? Math.min(100, Math.max(0, ((v - range.min) / span) * 100)) : 50).toFixed(1)}%`;
    const pct = fmtPercentile(range.percentile);
    return html`<div class="fi-val"><div class="fi-val__head"><span class="fi-val__label">${label}</span><strong class="fi-num">${value(range.current)}</strong><span class="fi-val__pct">第 <span class="fi-num">${pct}</span> 百分位</span></div><div class="fi-val__track" role="img" aria-label="${`${label}目前 ${value(range.current)}，位於歷史第 ${pct} 百分位；最低 ${value(range.min)}、中位數 ${value(range.median)}、最高 ${value(range.max)}`}"><span class="fi-val__median" style="left:${pos(range.median)}"></span><span class="fi-val__now" style="left:${pos(range.current)}"></span></div><div class="fi-val__foot"><span>最低 <span class="fi-num">${value(range.min)}</span></span><span>中位數 <span class="fi-num">${value(range.median)}</span></span><span>最高 <span class="fi-num">${value(range.max)}</span></span></div></div>`;
}

const QUARTERS = 8;

function quarterlyTable(list: readonly QuarterItem[]): SafeHtml {
    const quarters = list.slice(-QUARTERS).reverse();
    const maxRevenue = maxAbs(quarters.map((q) => q.revenue));
    const maxEps = maxAbs(quarters.map((q) => q.eps));
    // 虧損（負值）以綠色並保留負號，與財務指標一致
    const cell = (value: number | null, text: string, bar: SafeHtml | null = null): SafeHtml => html`<td class="fi-num${value !== null && value < 0 ? " fi-down" : ""}">${text}${bar}</td>`;
    const rows = quarters.map((q) => html`<tr><td class="fi-num fi-left">${q.quarter}</td>${cell(q.revenue, fmtTwd(q.revenue), miniBar(q.revenue, maxRevenue))}${cell(q.grossMargin, fmtPercent(q.grossMargin, 2))}${cell(q.operatingMargin, fmtPercent(q.operatingMargin, 2))}${cell(q.eps, fmtNumber(q.eps, 2), miniBar(q.eps, maxEps))}</tr>`);
    return html`<div class="fi-scroll"><table class="fi-table" aria-label="近 ${quarters.length} 季財報"><thead><tr><th>季別</th><th class="fi-num">營收</th><th class="fi-num">毛利率</th><th class="fi-num">營益率</th><th class="fi-num">EPS(元)</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

/**
 * @param valuation null = 來源沒有資料；undefined = 載入失敗（由區塊底部的提示說明，不可寫成「沒有資料」）
 * @param quarters undefined = 載入失敗
 */
export function valuationContent(valuation: ValuationHistory | null | undefined, quarters: readonly QuarterItem[] | undefined): SafeHtml | null {
    const hasRange = Boolean(valuation && (valuation.pe || valuation.pb || valuation.dividendYield));
    if (!hasRange && !quarters?.length) return null;
    const ranges =
        valuation && hasRange
            ? html`<div class="fi-group-title">估值歷史區間<span class="fi-muted fi-num">${fmtDate(valuation.from)}～${fmtDate(valuation.to)}</span></div>${valuationRow("本益比", valuation.pe, "", "目前不適用（近四季虧損）或來源沒有資料")}${valuationRow("股價淨值比", valuation.pb, "")}${valuationRow("殖利率", valuation.dividendYield, "%")}<div class="fi-note"><span class="fi-key fi-key--now"></span>目前　<span class="fi-key fi-key--median"></span>中位數　百分位只描述目前數值在期間內的相對位置；虧損期不列入本益比。來源 FinMind，計算口徑可能與「財務指標」（玉山）不同</div>`
            : valuation !== undefined
              ? html`<div class="fi-group-title">估值歷史區間</div>${emptyBlock("來源沒有此標的的估值資料")}`
              : null;
    const trend = quarters === undefined ? null : quarters.length ? html`<div class="fi-group-title">單季財報</div>${quarterlyTable(quarters)}<div class="fi-note">皆為單季數據；來源沒有的科目顯示「${EMPTY}」（例如金融業的毛利率）· 來源 FinMind</div>` : html`<div class="fi-group-title">單季財報</div>${emptyBlock("來源沒有此標的的季度財報")}`;
    return html`${ranges}${trend}`;
}

export function valuationMeta(valuation: ValuationHistory | null | undefined): string {
    return valuation?.pe ? `本益比第 ${fmtPercentile(valuation.pe.percentile)} 百分位` : "";
}

// ============================================================================
// 👥 大戶 / 散戶持股
// ============================================================================

const HOLDER_WEEKS = 12;

export function holdersContent(summary: HoldersSummary | null): SafeHtml | null {
    const weeks = summary?.weeks ?? [];
    const latest = weeks.at(-1);
    if (!latest) return null;
    const previous = weeks.at(-2) ?? null;

    const pctRow = (label: string, pick: (w: HoldersWeek) => number, sub = ""): SafeHtml =>
        html`<tr><td>${label}${sub ? html` <span class="fi-muted fi-num">${sub}</span>` : null}</td><td class="fi-num"><strong>${fmtPercent(pick(latest), 2)}</strong></td>${previous ? html`<td class="fi-num">${delta(pick(latest) - pick(previous), 2)}</td>` : null}<td class="fi-mini-cell">${miniBar(pick(latest), 100)}</td></tr>`;
    const table = html`<table class="fi-table" aria-label="股權分散"><thead><tr><th>級別</th><th class="fi-num">持股比</th>${previous ? html`<th class="fi-num" title="${`與 ${fmtDate(previous.date)} 相比，單位為百分點；股東人數為人`}">較 ${shortDate(previous.date)}</th>` : null}<th></th></tr></thead><tbody>${pctRow("千張以上", (w) => w.over1000Pct, `${fmtNumber(latest.over1000Count)} 人`)}${pctRow("400 張以上", (w) => w.over400Pct, "含千張")}${pctRow("散戶（50 張以下）", (w) => w.retailPct)}<tr><td>股東人數</td><td class="fi-num"><strong>${fmtNumber(latest.holders)}</strong></td>${previous ? html`<td class="fi-num">${delta(latest.holders - previous.holders)}</td>` : null}<td></td></tr></tbody></table>`;

    const shown = weeks.slice(-HOLDER_WEEKS);
    const history = previous
        ? detailPanel(
              "fi-more-holders",
              `近 ${shown.length} 週明細`,
              html`<table class="fi-table" aria-label="每週股權分散明細"><thead><tr><th>資料日</th><th class="fi-num">千張以上</th><th class="fi-num">400 張以上</th><th class="fi-num">散戶</th><th class="fi-num">股東人數</th></tr></thead><tbody>${[...shown].reverse().map((w) => html`<tr><td class="fi-num fi-left">${fmtDate(w.date)}</td><td class="fi-num">${fmtPercent(w.over1000Pct, 2)}</td><td class="fi-num">${fmtPercent(w.over400Pct, 2)}</td><td class="fi-num">${fmtPercent(w.retailPct, 2)}</td><td class="fi-num">${fmtNumber(w.holders)}</td></tr>`)}</tbody></table>`
          )
        : null;
    const note = previous ? "變化單位為百分點（股東人數為人）· 來源只提供最新一週，歷史由本機自首次使用起累積" : "來源只提供最新一週，歷史由本機自首次使用起累積；有兩週以上資料後會顯示變化";
    return html`${table}${history}<div class="fi-note">資料日 ${fmtDate(latest.date)} · ${note} · 來源集保結算所</div>`;
}

export function holdersMeta(summary: HoldersSummary | null): string {
    const latest = summary?.weeks.at(-1);
    return latest ? `千張以上 ${fmtPercent(latest.over1000Pct, 2)} · 散戶 ${fmtPercent(latest.retailPct, 2)}` : "";
}

// ============================================================================
// 📢 重大訊息
// ============================================================================

export function announcementsContent(list: readonly Announcement[]): SafeHtml | null {
    if (list.length === 0) return null;
    const items = list.map((a, i) => {
        const id = `fi-cat-ann-${i}`;
        const when = html`<span class="fi-ann__time fi-num">${fmtDate(a.date)} ${a.time}</span>`;
        // 沒有說明內容時不提供展開按鈕，避免展開後一片空白
        if (!a.detail.trim()) return html`<div class="fi-cat fi-ann"><div class="fi-ann__plain">${when}<div class="fi-ann__subject">${a.subject}</div></div></div>`;
        return html`<div class="fi-cat fi-ann"><button type="button" class="fi-cat__head fi-ann__head" data-action="toggle-cat" aria-expanded="false" aria-controls="${id}">${CHEVRON}<span class="fi-ann__title">${when}<span class="fi-ann__subject">${a.subject}</span></span></button><div class="fi-cat__body fi-ann__detail" id="${id}" hidden>${a.detail.trim()}</div></div>`;
    });
    return html`${items}<div class="fi-note">來源只提供最近一日的公告，較早的訊息請至公開資訊觀測站查詢</div>`;
}

// ============================================================================
// 🔍 相關個股
// ============================================================================

const GROUP_LABEL: Record<CategoryType, string> = { 產業: "同產業", 集團: "同集團", 概念: "同概念" };

function relatedCategory(cat: RelatedCategory, expanded: boolean, index: number): SafeHtml {
    const id = `fi-cat-${index}`;
    const chips = cat.stocks.map((s: RelatedStock) => stockChip(s.code, s.name));
    // total 不含目前個股，點開的分類清單則包含：按鈕不寫檔數，避免兩邊數字對不起來
    const all = cat.total > cat.stocks.length ? html`<button type="button" class="fi-more" data-action="category" data-type="${cat.type}" data-name="${cat.name}">查看全部 →</button>` : null;
    return html`<div class="fi-cat"><button type="button" class="fi-cat__head" data-action="toggle-cat" aria-expanded="${expanded ? "true" : "false"}" aria-controls="${id}">${CHEVRON}<span class="fi-cat__name">${cat.name}</span><span class="fi-cat__count">其他 ${cat.total} 檔</span></button><div class="fi-cat__body" id="${id}"${expanded ? "" : raw(" hidden")}><div class="fi-chips">${chips}${all}</div></div></div>`;
}

export function relatedContent(groups: RelatedGroups): SafeHtml | null {
    let index = 0;
    const order: CategoryType[] = ["產業", "集團", "概念"];
    const parts = order.map((type) => {
        const list = groups[type];
        if (list.length === 0) return null;
        // 產業、集團預設展開；概念數量多，僅在 3 個以內時預設展開
        const expanded = type !== "概念" || list.length <= 3;
        return html`<div class="fi-group-title">${GROUP_LABEL[type]}<span class="fi-muted">（${list.length}）</span></div>${list.map((c) => relatedCategory(c, expanded, index++))}`;
    });
    const out = joinHtml(parts);
    return out.value ? out : null;
}

// ============================================================================
// 🏭 產能分析
// ============================================================================

export function capacityContent(list: readonly CapacityItem[]): SafeHtml | null {
    if (list.length === 0) return null;
    const rows = list.map((i) => html`<tr><td>${i.location || EMPTY}</td><td>${i.spec || EMPTY}</td><td class="fi-num"><strong>${i.quantity || EMPTY}</strong></td><td class="fi-muted">${i.unit}</td></tr>`);
    return html`<table class="fi-table"><thead><tr><th>位置</th><th>規格</th><th class="fi-num">數量</th><th>單位</th></tr></thead><tbody>${rows}</tbody></table>`;
}

// ============================================================================
// 📌 標題列摘要
// ============================================================================

export interface SummaryItem {
    label: string;
    value: string;
    tone: "up" | "down" | "flat";
    section: string;
    title: string;
}

export function summaryChips(items: readonly SummaryItem[]): SafeHtml {
    return html`${items.map((i) => html`<button type="button" class="fi-summary__item" data-action="goto" data-section="${i.section}" title="${i.title}"><span class="fi-summary__label">${i.label}</span><span class="fi-summary__value fi-${i.tone}">${i.value}</span></button>`)}`;
}
