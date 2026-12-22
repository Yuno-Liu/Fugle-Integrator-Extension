/**
 * v2.2.0 新增的區塊內容：月營收、股利、融資融券、估值與季度、股權分散、重大訊息，
 * 以及部分失敗提示、注意 / 處置標籤、ETF 的法人持股比。
 *
 * 真實資料取自 fixtures（FinMind 實際回應），經正式解析器轉換後再渲染。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { fixture } from "../helpers/fixtures";
import {
    DATASET_LABELS,
    alertBadges,
    announcementsContent,
    continuousContent,
    dividendContent,
    dividendMeta,
    holdersContent,
    holdersMeta,
    majorContent,
    majorMeta,
    marginContent,
    marginMeta,
    partialNotice,
    revenueContent,
    revenueMeta,
    valuationContent,
    valuationMeta,
} from "../../src/ui/components";
import { parseDividends, parseMargin, parseQuarterly, parseRevenue, parseValuation } from "../../src/core/finmind";
import { DATASET_NAMES } from "../../src/shared/messages";
import type { AlertSummary, DividendItem, HoldersWeek, MarginDay, MarketSnapshot, QuarterItem, RevenueMonth, ValuationHistory } from "../../src/shared/types";
import { fmtDate, fmtDecimal } from "../../src/utils/format";
import type { SafeHtml } from "../../src/utils/html";

const parse = (out: SafeHtml | null): DocumentFragment => {
    assert.ok(out, "預期輸出 HTML，實際為 null");
    assert.doesNotMatch(out.value, /NaN|undefined|Infinity|\[object/, "不可出現未處理的值");
    return JSDOM.fragment(out.value);
};
const text = (node: Node | null | undefined): string => (node?.textContent ?? "").replace(/\s+/g, " ").trim();
const all = (root: ParentNode, sel: string): Element[] => [...root.querySelectorAll(sel)];
const cells = (tr: Element | undefined): string[] => all(tr!, "td").map(text);

const XSS = '"><img src=x onerror=alert(1)>';
const NOW = new Date("2026-12-23T02:00:00Z");

/** 每張圖都必須有文字替代，且展開按鈕對應到存在、預設隱藏的面板 */
function assertAccessible(root: DocumentFragment): void {
    for (const img of all(root, '[role="img"]')) assert.ok((img.getAttribute("aria-label") ?? "").length > 10, "圖表需要 aria-label");
    const targets = all(root, '[data-action="expand"]').map((b) => b.getAttribute("data-target"));
    assert.equal(new Set(targets).size, targets.length, "展開目標的 id 不可重複");
    for (const id of targets) assert.ok(root.getElementById(id ?? "")?.hasAttribute("hidden"), `${id} 應存在且預設隱藏`);
}

describe("fmtDecimal / fmtDate", () => {
    test("至少 2 位、至多 4 位，去除多餘的 0", () => {
        assert.deepEqual([5, 4.5, 4.99978, 0.125, 1234.5, 0].map((v) => fmtDecimal(v)), ["5.00", "4.50", "4.9998", "0.125", "1,234.50", "0.00"]);
        assert.equal(fmtDecimal(61, 0, 1), "61");
        assert.equal(fmtDecimal(61.25, 0, 1), "61.3");
        assert.equal(fmtDecimal(null), "—");
        assert.equal(fmtDecimal(Number.NaN), "—");
    });
    test("日期分隔統一為 /", () => assert.equal(fmtDate("2026-12-18"), "2026/12/18"));
});

describe("partialNotice / DATASET_LABELS", () => {
    test("列出去重後的來源名稱，重試按鈕帶區塊 id", () => {
        const f = parse(partialNotice("basic", ["基本資料", "概念分類", "基本資料"]));
        assert.match(text(f), /基本資料、概念分類 載入失敗/);
        const button = f.querySelector('button[data-action="retry"]');
        assert.equal(button?.getAttribute("data-section"), "basic");
        assert.equal(text(button), "重試");
    });
    test("沒有名稱時仍有可讀的文字；惡意字串不產生元素", () => {
        assert.match(text(parse(partialNotice("x", []))), /部分資料 載入失敗/);
        assert.equal(parse(partialNotice(XSS, [XSS])).querySelector("img"), null);
    });
    test("每個資料集都有顯示名稱", () => {
        for (const name of DATASET_NAMES) assert.ok(DATASET_LABELS[name], name);
    });
});

describe("alertBadges()", () => {
    const alert = (over: Partial<AlertSummary> = {}): AlertSummary => ({ disposal: null, attention: null, disposalFailed: false, failed: 0, ...over });
    const disposal = { start: "2026-12-18", end: "2026-12-24", reason: "連續三次", measure: "每 5 分鐘撮合" };

    test("沒有資料或確定沒有處置 → 不顯示", () => {
        assert.equal(alertBadges(null, NOW), null);
        assert.equal(alertBadges(alert(), NOW), null);
    });
    test("查詢失敗且沒有結果 → 中性標籤「處置狀態無法確認」", () => {
        const f = parse(alertBadges(alert({ disposalFailed: true, failed: 1 }), NOW));
        assert.equal(text(f), "處置狀態無法確認");
        assert.equal(f.querySelector(".fi-badge--warn"), null);
    });
    test("處置中 / 即將處置依台北日期判斷；原因與措施在 title", () => {
        const f = parse(alertBadges(alert({ disposal }), NOW));
        assert.equal(text(f.querySelector(".fi-badge")), "處置中 12/18～12/24");
        assert.match(f.querySelector(".fi-badge")?.getAttribute("title") ?? "", /連續三次[\s\S]*每 5 分鐘撮合/);
        // UTC 12/17 17:00 = 台北 12/18 01:00
        assert.match(text(parse(alertBadges(alert({ disposal }), new Date("2026-12-17T17:00:00Z")))), /^處置中/);
        assert.match(text(parse(alertBadges(alert({ disposal }), new Date("2026-12-17T15:00:00Z")))), /^即將處置/);
    });
    test("有注意公告但處置來源失敗 → 仍另外標示處置狀態無法確認", () => {
        const badges = (over: Partial<AlertSummary>): string[] => all(parse(alertBadges(alert(over), NOW)), ".fi-badge").map((b) => text(b));
        const attention = { date: "2026-12-22", reason: "週轉率過高" };
        assert.deepEqual(badges({ attention, disposalFailed: true, failed: 1 }), ["注意 12/22", "處置狀態無法確認"]);
        assert.deepEqual(badges({ attention, failed: 1 }), ["注意 12/22", "部分公告載入失敗"]);
        assert.deepEqual(badges({ failed: 2 }), ["部分公告載入失敗"], "處置來源成功時不說處置無法確認");
        assert.deepEqual(badges({ disposal, disposalFailed: true, failed: 1 }), ["處置中 12/18～12/24", "部分公告載入失敗"]);
        assert.deepEqual(badges({ attention, disposal }), ["處置中 12/18～12/24", "注意 12/22"]);
    });
    test("原因與措施可用按鈕展開，不只放在 title", () => {
        const f = parse(alertBadges(alert({ disposal, attention: { date: "2026-12-22", reason: XSS } }), NOW));
        assertAccessible(f);
        const button = f.querySelector("button[data-action='expand']");
        const panel = f.querySelector(`#${button?.getAttribute("data-target")}`);
        assert.equal(button?.getAttribute("aria-controls"), panel?.id);
        assert.equal(button?.getAttribute("aria-expanded"), "false");
        assert.equal(panel?.hasAttribute("hidden"), true);
        assert.match(text(panel), /連續三次 每 5 分鐘撮合.*公告為注意股票/);
        assert.equal(panel?.children.length, 0, "外部文字不產生元素");
        assert.equal(parse(alertBadges(alert({ disposalFailed: true, failed: 1 }), NOW)).querySelector("button"), null, "沒有公告內容時不提供按鈕");
    });
    test("注意股票；部分來源失敗時在 title 註明", () => {
        const badge = parse(alertBadges(alert({ attention: { date: "2026-12-22", reason: XSS }, failed: 1 }), NOW)).querySelector(".fi-badge")!;
        assert.equal(text(badge), "注意 12/22");
        assert.match(badge.getAttribute("title") ?? "", /可能不完整/);
    });
});

describe("revenueContent()", () => {
    const real = parseRevenue(fixture("finmind-revenue-2330.json"));
    const month = (m: string, revenue: number, over: Partial<RevenueMonth> = {}): RevenueMonth => ({ month: m, revenue, mom: null, yoy: null, ytdYoy: null, ...over });

    test("真實資料：最新月份、變化率、24 根長條與明細表", () => {
        const f = parse(revenueContent(real));
        assertAccessible(f);
        const latest = real.at(-1)!;
        assert.equal(real.length, 24);
        assert.equal(text(f.querySelector(".fi-kpi__label")), `${latest.month.replace("-", "/")} 營收`);
        assert.equal(all(f, ".fi-cols__slot").length, 24);
        assert.equal(all(f, ".fi-cols__bar--now").length, 1);
        assert.ok(all(f, ".fi-cols__slot").at(-1)?.querySelector(".fi-cols__bar--now"), "只強調最新月份");
        const rows = all(f, "tbody tr");
        assert.equal(rows.length, 24);
        assert.equal(cells(rows[0])[0], latest.month.replace("-", "/"), "明細由新到舊");
        assert.match(revenueMeta(real), /年增 [+-]/);
    });
    test("缺少的月份保留空位，不壓縮時間軸", () => {
        const f = parse(revenueContent([month("2026-08", 100), month("2026-11", 200)]));
        const slots = all(f, ".fi-cols__slot");
        assert.equal(slots.length, 4);
        assert.deepEqual(slots.map((s) => s.querySelector(".fi-cols__bar") !== null), [true, false, false, true]);
        assert.match(slots[1]?.getAttribute("title") ?? "", /2026\/09 無資料/);
        assert.equal(all(f, "tbody tr").length, 2);
    });
    test("變化率正紅負綠；捨入為 0 不上色；null 顯示 —", () => {
        const f = parse(revenueContent([month("2026-11", 1e8, { mom: 1.5, yoy: -2.5, ytdYoy: null })]));
        const values = all(f, ".fi-kpi__value");
        assert.deepEqual(values.map(text), ["1.00 億", "+1.50%", "-2.50%", "—"]);
        assert.ok(values[1]?.querySelector(".fi-up"));
        assert.ok(values[2]?.querySelector(".fi-down"));
        const zero = parse(revenueContent([month("2026-11", 1e8, { mom: 0.001 })]));
        assert.ok(all(zero, ".fi-kpi__value")[1]?.querySelector(".fi-flat"));
    });
    test("負營收（金融業）以短線標示，並附說明", () => {
        const f = parse(revenueContent([month("2026-10", -5e8), month("2026-11", 9e8)]));
        assert.equal(all(f, ".fi-cols__bar--neg").length, 1);
        assert.match(text(f.querySelector(".fi-note")), /負值/);
    });
    test("只有一個月時不畫圖；空清單與格式錯誤 → null", () => {
        assert.equal(parse(revenueContent([month("2026-11", 1)])).querySelector(".fi-cols"), null);
        assert.equal(revenueContent([]), null);
        assert.equal(revenueContent([month("2026/13", 1), month("bad", 2)]), null);
        assert.equal(revenueMeta([]), "");
    });
});

describe("dividendContent()", () => {
    const item = (over: Partial<DividendItem> = {}): DividendItem => ({ period: "2025", cash: 1, stock: 0, exDate: null, exRightDate: null, payDate: null, ...over });

    for (const id of ["2330", "2542", "2881", "6488"]) {
        test(`真實資料 ${id}：每筆紀錄一列`, () => {
            const list = parseDividends(fixture(`finmind-dividend-${id}.json`));
            const f = parse(dividendContent(list, NOW));
            assertAccessible(f);
            assert.equal(all(f, 'table[aria-label="除權息紀錄"] tbody tr').length, list.length);
        });
    }
    test("同年度的季配息合計，並列出次數", () => {
        const f = parse(dividendContent([item({ period: "2026Q2", cash: 6 }), item({ period: "2026Q1", cash: 5.5 }), item({ period: "2025", cash: 3, stock: 0.5 }), item({ period: "不適用", cash: 1 })], NOW));
        const rows = all(f, 'table[aria-label="各年度股利合計"] tbody tr').map(cells);
        assert.deepEqual(rows[0], ["2026", "11.50", "", "0.00", "2"]);
        assert.deepEqual(rows[1], ["2025", "3.00", "", "0.50", "1"]);
        assert.equal(rows[2]?.[0], "不適用", "無法辨識年份者排最後");
    });
    test("說明每股金額未還原股票分割", () => {
        assert.match(text(parse(dividendContent([item()], NOW)).querySelector(".fi-note")), /未還原股票分割.*不宜直接相加或比較/);
    });
    test("即將除息：選最近一次、標示天數與發放日；當天顯示「今天」", () => {
        const list = [item({ period: "2026Q3", cash: 6, exDate: "2027-03-18" }), item({ period: "2026Q2", cash: 5, exDate: "2026-12-30", payDate: "2027-01-08" }), item({ exDate: "2026-09-16" })];
        const f = parse(dividendContent(list, NOW));
        assert.equal(text(f.querySelector(".fi-fact")), "除息日 2026/12/30（7 天後）2026Q2 · 現金 5.00 元 · 發放日 2027/01/08");
        assert.equal(all(f, ".fi-table__mark").length, 1);
        assert.equal(dividendMeta(list, NOW), "除息日 2026/12/30（7 天後）");
        assert.match(dividendMeta(list, new Date("2026-12-29T17:00:00Z")), /今天/, "台北時間已是 12/30");
    });
    test("沒有未來事件時不顯示提示；未公告日期有明確文字", () => {
        const f = parse(dividendContent([item(), item({ exDate: "2026-09-16" })], NOW));
        assert.equal(f.querySelector(".fi-fact"), null);
        assert.equal(cells(all(f, 'table[aria-label="除權息紀錄"] tbody tr')[0])[3], "未公告");
    });
    test("除息與除權同日合併、不同日分列", () => {
        const f = parse(dividendContent([item({ stock: 1, exDate: "2026-08-01", exRightDate: "2026-08-01" }), item({ stock: 1, exDate: "2026-08-01", exRightDate: "2026-08-05" })], NOW));
        const col = all(f, 'table[aria-label="除權息紀錄"] tbody tr').map((r) => cells(r)[3]);
        assert.deepEqual(col, ["2026/08/01 除權息", "2026/08/012026/08/05 除權"]);
    });
    test("空清單 → null", () => assert.equal(dividendContent([], NOW), null));
});

describe("marginContent()", () => {
    test("真實資料：餘額、使用率、券資比、20 日明細", () => {
        const list = parseMargin(fixture("finmind-margin-2330.json"));
        const f = parse(marginContent(list));
        assertAccessible(f);
        const latest = list.at(-1)!;
        assert.equal(all(f, ".fi-spark").length, 2, "融資與融券各自一張圖，不共用雙軸");
        assert.match(text(f.querySelector(".fi-duo__value")), new RegExp(`^${latest.marginBalance.toLocaleString("en-US")} 張`));
        assert.equal(all(f, "tbody tr").length, list.length);
        assert.match(marginMeta(list), /^融資 [+-]?[\d,]+ · 融券/);
    });
    test("缺限額與融資餘額為 0 時顯示 —；單日不畫線；數值不變時畫水平線", () => {
        const day = (over: Partial<MarginDay> = {}): MarginDay => ({ date: "2026-12-22", marginBalance: 0, marginChange: 0, marginUsage: null, shortBalance: 3, shortChange: 0, shortRatio: null, ...over });
        const one = parse(marginContent([day()]));
        assert.equal(one.querySelector(".fi-spark"), null);
        assert.match(text(one), /融資使用率 —/);
        const flat = parse(marginContent([day({ date: "2026-12-21" }), day()]));
        assert.equal(flat.querySelector("polyline")?.getAttribute("points"), "0.00,50.00 100.00,50.00");
    });
    test("不可信用交易（空陣列）→ null", () => {
        assert.equal(marginContent(parseMargin(fixture("finmind-margin-911868.json"))), null);
        assert.equal(marginMeta([]), "");
    });
});

describe("valuationContent()", () => {
    const range = { current: 20, min: 10, median: 18, max: 30, percentile: 61.2, samples: 1200 };
    const valuation: ValuationHistory = { from: "2021-12-23", to: "2026-12-22", pe: range, pb: null, dividendYield: { ...range, current: 10, percentile: 0 } };
    const quarter = (over: Partial<QuarterItem> = {}): QuarterItem => ({ quarter: "2026Q3", revenue: 1e10, grossMargin: 50, operatingMargin: 40, eps: 5, ...over });

    test("區間圖：標示位置、百分位、來源，且不含評價用語", () => {
        const f = parse(valuationContent(valuation, [quarter()]));
        assertAccessible(f);
        const first = f.querySelector(".fi-val")!;
        assert.equal((first.querySelector(".fi-val__now") as HTMLElement).style.left, "50%");
        assert.equal((first.querySelector(".fi-val__median") as HTMLElement).style.left, "40%");
        assert.match(text(first), /第 61\.2 百分位.*最低 10\.00.*中位數 18\.00.*最高 30\.00/);
        assert.match(text(f), /FinMind/);
        assert.doesNotMatch(text(f), /便宜|昂貴|低估|高估|買進|賣出/);
        assert.equal(valuationMeta(valuation), "本益比第 61.2 百分位");
    });
    test("最高 = 最低時不會除以 0", () => {
        const f = parse(valuationContent({ ...valuation, pe: { ...range, current: 10, min: 10, median: 10, max: 10 } }, []));
        assert.equal((f.querySelector(".fi-val__now") as HTMLElement).style.left, "50%");
    });
    test("真實資料：虧損個股 2344 與近 8 季 2330 / 銀行 2801 / 金控 2881", () => {
        parse(valuationContent(parseValuation(fixture("finmind-valuation-2344.json")), []));
        for (const id of ["2330", "2801", "2881"]) {
            const list = parseQuarterly(fixture(`finmind-quarterly-${id}.json`));
            const rows = all(parse(valuationContent(null, list)), "tbody tr");
            assert.equal(rows.length, Math.min(8, list.length));
            assert.equal(cells(rows[0])[0], list.at(-1)?.quarter, "由新到舊");
        }
    });
    test("負 EPS 以綠色並保留負號；null 科目顯示 — 且沒有長條", () => {
        const row = all(parse(valuationContent(null, [quarter({ eps: -1.5, revenue: null, grossMargin: null })])), "tbody tr")[0]!;
        assert.deepEqual(cells(row), ["2026Q3", "—", "—", "40.00%", "-1.50"]);
        assert.ok(all(row, "td")[4]?.classList.contains("fi-down"));
        assert.equal(all(row, ".fi-mini").length, 1);
    });
    test("載入失敗（undefined）不可寫成沒有資料；來源沒有（null / []）則說明", () => {
        assert.doesNotMatch(text(parse(valuationContent(undefined, [quarter()]))), /來源沒有此標的/);
        assert.match(text(parse(valuationContent(null, [quarter()]))), /來源沒有此標的的估值資料/);
        assert.match(text(parse(valuationContent(valuation, []))), /來源沒有此標的的季度財報/);
        assert.equal(valuationContent(null, []), null);
        assert.equal(valuationMeta(null), "");
    });
});

describe("holdersContent()", () => {
    const week = (date: string, over1000Pct: number, holders = 1000): HoldersWeek => ({ date, holders, over1000Count: 46, over1000Pct, over400Pct: 87, retailPct: 8 });

    test("只有一週：沒有變化欄，說明歷史自首次使用起累積", () => {
        const f = parse(holdersContent({ weeks: [week("2026-12-18", 84.08)] }));
        assert.equal(all(f, "th").length, 3);
        assert.match(text(f.querySelector(".fi-note")), /自首次使用起累積.*兩週以上/);
        assert.equal(f.querySelector('[data-action="expand"]'), null);
    });
    test("兩週以上：與前一筆比較，浮點誤差不外露", () => {
        const summary = { weeks: [week("2026-12-11", 84.11, 1200), week("2026-12-18", 84.08)] };
        const f = parse(holdersContent(summary));
        assertAccessible(f);
        assert.match(text(f), /較 12\/11/);
        const rows = all(f, 'table[aria-label="股權分散"] tbody tr');
        assert.deepEqual(cells(rows[0]).slice(0, 3), ["千張以上 46 人", "84.08%", "-0.03"]);
        assert.deepEqual(cells(rows[3]).slice(1, 3), ["1,000", "-200"]);
        assert.equal(holdersMeta(summary), "千張以上 84.08% · 散戶 8.00%");
    });
    test("沒有資料 → null", () => {
        assert.equal(holdersContent(null), null);
        assert.equal(holdersContent({ weeks: [] }), null);
        assert.equal(holdersMeta(null), "");
    });
});

describe("announcementsContent()", () => {
    const a = { date: "2026-12-22", time: "15:32", subject: "主旨", detail: "1.說明\n2.內容" };
    test("主旨與時間直接顯示，全文可展開；沒有全文時不提供按鈕", () => {
        const f = parse(announcementsContent([a, { ...a, detail: " " }]));
        const button = f.querySelector('button[data-action="toggle-cat"]')!;
        assert.equal(all(f, "button").length, 1);
        assert.equal(button.getAttribute("aria-expanded"), "false");
        const panel = f.getElementById(button.getAttribute("aria-controls") ?? "");
        assert.ok(panel?.hasAttribute("hidden"));
        assert.equal(panel?.textContent, a.detail);
        assert.match(text(f), /2026\/12\/22 15:32主旨/);
        assert.match(text(f), /只提供最近一日/);
    });
    test("惡意內容只會是純文字；空清單 → null", () => {
        assert.equal(parse(announcementsContent([{ date: XSS, time: XSS, subject: XSS, detail: XSS }])).querySelector("img"), null);
        assert.equal(announcementsContent([]), null);
    });
});

describe("majorContent()：載入失敗與沒有資料的區別", () => {
    test("失敗的區間標示「暫缺」，沒有資料的區間為 —", () => {
        const p = { days: 5, date: "2026/12/22", netBuy: 2e6, netSell: -1e6, volume: 1e7, ratio: 10, volumeSource: "esun" as const };
        const summary = { periods: [null, null, p, null, null], failedDays: [1] };
        const f = parse(majorContent(summary));
        assert.deepEqual(all(f, "tbody tr").map((r) => cells(r)[4]), ["暫缺", "—", "+10.00%", "—", "—"]);
        assert.match(text(f.querySelector(".fi-note")), /暫缺/);
        assert.equal(majorMeta(summary), "主1 暫缺");
    });
    test("全部為 null 但有失敗 → 仍顯示表格", () => {
        const f = parse(majorContent({ periods: [null, null, null, null, null], failedDays: [1, 3] }));
        assert.doesNotMatch(text(f), /資料日/);
        assert.equal(majorMeta({ periods: [null, null, null, null, null], failedDays: [3] }), "");
    });
});

describe("continuousContent()：ETF", () => {
    const none = { value: null, date: null };
    const etf: MarketSnapshot = { nav: none, pb: none, eps: none, pe: none, dividendYield: none, grossMargin: none, roe: none, roa: none, trust: null, foreign: null, trustHoldPct: 2.61, foreignHoldPct: 2.75, holdDate: "2026/12/22", isFund: true, failed: 0, unavailable: [] };
    test("顯示持股比與日期，並說明來源未提供排行（不寫成未進入排行）", () => {
        const f = parse(continuousContent(etf));
        assert.deepEqual(all(f, "tbody tr").map(cells), [["投信", "2.61%", "來源未提供 ETF 排行"], ["外資", "2.75%", "來源未提供 ETF 排行"]]);
        assert.equal(text(f.querySelector(".fi-note")), "資料日 2026/12/22");
        assert.doesNotMatch(String(continuousContent(etf)), /未進入/);
    });
    test("排行清單載入失敗不影響 ETF；持股比清單失敗才顯示「暫缺」", () => {
        assert.doesNotMatch(text(parse(continuousContent({ ...etf, failed: 1, unavailable: ["trustBuy"] }))), /暫缺/);
        assert.match(text(parse(continuousContent({ ...etf, trustHoldPct: null, failed: 1, unavailable: ["trustHold"] }))), /暫缺/);
    });
    test("股票的買賣與持股比日期不同時分別標示", () => {
        const trust = { date: "2026/12/22", direction: "buy" as const, days: 2, turned: false, previousDays: 0, lots: 10, amountThousand: 100 };
        const f = parse(continuousContent({ ...etf, isFund: false, trust, holdDate: "2026/12/21" }));
        assert.equal(text(f.querySelector(".fi-note")), "資料日 買賣 2026/12/22、持股比 2026/12/21");
    });
});
