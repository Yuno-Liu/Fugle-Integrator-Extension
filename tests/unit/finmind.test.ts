/**
 * core/finmind.ts：以 2026-12-23 擷取的真實回應驗證（已裁剪列數與欄位，數值未更動）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { PayloadError } from "../../src/core/esun";
import { dividendPeriod, parseDividends, parseMargin, parseQuarterly, parseRevenue, parseValuation, valuationRange } from "../../src/core/finmind";
import { fixture } from "../helpers/fixtures";

const wrap = (data: unknown): unknown => ({ msg: "success", status: 200, data });
const revenueRow = (year: number, month: number, revenue: unknown) => ({ date: "x", revenue_year: year, revenue_month: month, revenue });

describe("finmind：共同規則", () => {
    const parsers: Array<[string, (json: unknown) => unknown, unknown]> = [
        ["parseRevenue", parseRevenue, []],
        ["parseDividends", parseDividends, []],
        ["parseMargin", parseMargin, []],
        ["parseValuation", parseValuation, null],
        ["parseQuarterly", parseQuarterly, []],
    ];
    for (const [name, parse, empty] of parsers) {
        test(`${name}：沒有資料 → 空結果`, () => assert.deepEqual(parse(wrap([])), empty));
        test(`${name}：缺少 data、非物件 → PayloadError`, () => {
            for (const bad of [null, "x", [], {}, { data: null }, { status: 402, msg: "limit" }]) assert.throws(() => parse(bad), PayloadError);
        });
        test(`${name}：有資料列但欄位全部不符（來源改版）→ PayloadError，不當成沒有資料`, () => {
            assert.throws(() => parse(wrap([{ foo: 1 }, { foo: 2 }])), PayloadError);
        });
    }
});

describe("parseRevenue", () => {
    test("2330：以營收月份（非公布月份）排序，年增率與證交所公布值一致", () => {
        const months = parseRevenue(fixture("finmind-revenue-2330.json"));
        assert.equal(months.length, 24);
        assert.equal(months[0]?.month, "2024-12");
        const last = months.at(-1);
        assert.deepEqual(last, { month: "2026-11", revenue: 561_906_541_000, mom: -4.26, yoy: 63.53, ytdYoy: 45.29 });
        assert.ok(months.every((m) => m.yoy !== null && m.mom !== null), "資料含前一年同月，24 個月都有年增率");
    });

    test("累計年增缺任一月份時為 null，不以部分月份計算", () => {
        const months = parseRevenue(fixture("finmind-revenue-2330.json"));
        // 固定檔自 2023-10 起：2024 年的累計缺少 2023 年 1～9 月
        assert.equal(months.find((m) => m.month === "2024-12")?.ytdYoy, null);
        assert.notEqual(months.find((m) => m.month === "2025-01")?.ytdYoy, null);

        const partial = parseRevenue(wrap([revenueRow(2025, 1, 100), revenueRow(2025, 2, 100), revenueRow(2026, 1, 200), revenueRow(2026, 2, 100)]));
        assert.deepEqual(
            partial.map((m) => m.ytdYoy),
            [null, null, 100, 50]
        );
        const gap = parseRevenue(wrap([revenueRow(2025, 1, 100), revenueRow(2025, 2, 100), revenueRow(2026, 2, 100)]));
        assert.equal(gap.at(-1)?.ytdYoy, null, "缺 2026-01");
        assert.equal(gap.at(-1)?.mom, null, "上個月缺漏時沒有月增率");
    });

    test("一月的月增率與前一年十二月比較", () => {
        assert.equal(parseRevenue(wrap([revenueRow(2025, 12, 100), revenueRow(2026, 1, 110)])).at(-1)?.mom, 10);
    });

    test("基期為 0 或負數（金融業）→ 成長率為 null；同月重複以後者為準；不合法月份略過", () => {
        const months = parseRevenue(wrap([revenueRow(2025, 1, -5), revenueRow(2026, 1, 10), revenueRow(2026, 1, 12), revenueRow(2026, 13, 9), revenueRow(2026, 2, "bad")]));
        assert.deepEqual(months.at(-1), { month: "2026-01", revenue: 12, mom: null, yoy: null, ytdYoy: null });
        assert.equal(months.length, 2);
    });
});

describe("parseDividends", () => {
    test("2330：季配息，浮點尾數已去除，新到舊排序", () => {
        const list = parseDividends(fixture("finmind-dividend-2330.json"));
        assert.deepEqual(list[0], { period: "2026Q2", cash: 7, stock: 0, exDate: "2026-12-10", exRightDate: null, payDate: "2027-01-07" });
        assert.ok(list.every((d) => String(d.cash).length <= 6));
        assert.deepEqual(
            list.map((d) => d.exDate),
            [...list.map((d) => d.exDate)].sort().reverse()
        );
    });

    test("6488（上櫃）：盈餘與公積相加，半年度期間", () => {
        const list = parseDividends(fixture("finmind-dividend-6488.json"));
        assert.equal(list[0]?.period, "2026H1");
        assert.equal(list.find((d) => d.period === "2015")?.cash, 5, "4.9266 + 0.0734");
        assert.equal(list.find((d) => d.period === "2019")?.cash, 25, "22 + 3");
        assert.equal(list.find((d) => d.period === "2021H2")?.cash, 8, "6.7196 + 1.2804");
    });

    test("2542：同時配息與配股", () => {
        const d = parseDividends(fixture("finmind-dividend-2542.json")).find((x) => x.exDate === "2024-09-26");
        assert.deepEqual(d, { period: "2023", cash: 0.5, stock: 1, exDate: "2024-09-26", exRightDate: "2024-09-26", payDate: "2024-10-31" });
    });

    test("2881：公積配股列入；現金增資（沒有任何股利）的列略過", () => {
        const raw = fixture<{ data: unknown[] }>("finmind-dividend-2881.json").data.length;
        const list = parseDividends(fixture("finmind-dividend-2881.json"));
        assert.equal(list.length, raw - 2);
        assert.ok(list.every((d) => d.cash > 0 || d.stock > 0));
        assert.deepEqual(
            list.filter((d) => d.stock > 0).map((d) => [d.period, d.stock, d.exRightDate]),
            [
                ["2024", 0.25, "2025-09-25"],
                ["2023", 0.5, "2024-09-09"],
                ["2022", 0.5, "2023-09-04"],
                ["2021", 0.5, "2022-09-22"],
                ["不適用", 1, "2021-09-06"],
            ]
        );
    });

    test("尚未公告除息日者排最前", () => {
        const row = (year: string, ex: string) => ({ year, CashEarningsDistribution: 1, CashExDividendTradingDate: ex });
        assert.deepEqual(
            parseDividends(wrap([row("113", "2025-07-01"), row("114", "")])).map((d) => [d.period, d.exDate]),
            [
                ["2025", null],
                ["2024", "2025-07-01"],
            ]
        );
    });

    const periods: Array<[unknown, string]> = [
        ["107年", "2018"],
        ["99", "2010"],
        ["115年第2季", "2026Q2"],
        ["110年第三季", "2021Q3"],
        ["109年前半年度", "2020H1"],
        ["109年後半年度", "2020H2"],
        ["107年度及108年上半年度", "2018及2019H1"],
        ["108年度及108年第4季", "2019及2019Q4"],
        ["不適用", "不適用"],
        [undefined, ""],
    ];
    for (const [input, expected] of periods) test(`期間 ${String(input)} → ${expected || "空字串"}`, () => assert.equal(dividendPeriod(input), expected));
});

describe("parseMargin", () => {
    test("2330：最近 20 個交易日，餘額與證交所一致", () => {
        const days = parseMargin(fixture("finmind-margin-2330.json"));
        assert.equal(days.length, 20);
        assert.deepEqual(days.at(-1), { date: "2026-12-22", marginBalance: 27_968, marginChange: 555, marginUsage: 0.43, shortBalance: 24, shortChange: -2, shortRatio: 0.09 });
        assert.deepEqual(
            days.map((d) => d.date),
            days.map((d) => d.date).sort()
        );
    });

    test("911868：不可信用交易（限額與餘額全為 0）→ 空陣列", () => {
        assert.ok(fixture<{ data: unknown[] }>("finmind-margin-911868.json").data.length > 0);
        assert.deepEqual(parseMargin(fixture("finmind-margin-911868.json")), []);
    });

    test("融資餘額為 0 時券資比為 null；沒有限額時使用率為 null；缺昨日餘額時增減為 0", () => {
        assert.deepEqual(parseMargin(wrap([{ date: "2026-12-22", MarginPurchaseTodayBalance: 0, ShortSaleTodayBalance: 5 }])), [
            { date: "2026-12-22", marginBalance: 0, marginChange: 0, marginUsage: null, shortBalance: 5, shortChange: 0, shortRatio: null },
        ]);
    });
});

describe("parseValuation", () => {
    test("2344：排除虧損期的 0 本益比；殖利率 0 視為有效值", () => {
        const raw = fixture<{ data: Array<{ PER: number }> }>("finmind-valuation-2344.json").data;
        const v = parseValuation(fixture("finmind-valuation-2344.json"));
        assert.equal(v?.from, raw.length ? "2021-12-23" : "");
        assert.equal(v?.to, "2026-12-22");
        assert.equal(v?.pe?.current, 6.7);
        assert.equal(v?.pe?.samples, raw.filter((r) => r.PER > 0).length);
        assert.ok((v?.pe?.samples ?? 0) < raw.length);
        assert.ok((v?.pe?.min ?? 0) > 0);
        assert.equal(v?.dividendYield?.min, 0);
        assert.equal(v?.dividendYield?.samples, raw.length);
    });

    test("目前虧損（最新本益比為 0）→ pe 為 null，其他照常；從未配息 → 殖利率為 null", () => {
        const v = parseValuation(wrap([{ date: "2026-12-21", PER: 10, PBR: 1, dividend_yield: 0 }, { date: "2026-12-22", PER: 0, PBR: 2, dividend_yield: 0 }]));
        assert.equal(v?.pe, null);
        assert.equal(v?.dividendYield, null);
        assert.equal(v?.pb?.percentile, 100);
    });

    test("三項都沒有有效值 → null", () => assert.equal(parseValuation(wrap([{ date: "2026-12-22", PER: 0, PBR: 0, dividend_yield: 0 }])), null));

    test("百分位：最低 0、最高 100、同值取中間、單一樣本 50", () => {
        assert.equal(valuationRange([1, 2, 3, 4, 5], 1)?.percentile, 0);
        assert.equal(valuationRange([1, 2, 3, 4, 5], 5)?.percentile, 100);
        assert.equal(valuationRange([1, 2, 3, 4, 5], 3)?.percentile, 50);
        assert.equal(valuationRange([2, 2, 2], 2)?.percentile, 50);
        assert.equal(valuationRange([7], 7)?.percentile, 50);
        assert.equal(valuationRange([4, 1, 3, 2], 2)?.median, 2.5);
        assert.equal(valuationRange([], 1), null);
        assert.equal(valuationRange([1], null), null);
    });
});

describe("parseQuarterly", () => {
    test("2330：最近 8 季，第四季為單季數值", () => {
        const q = parseQuarterly(fixture("finmind-quarterly-2330.json"));
        assert.equal(q.length, 8);
        assert.deepEqual(q.at(-1), { quarter: "2026Q3", revenue: 1_494_243_284_000, grossMargin: 66.41, operatingMargin: 58.65, eps: 29.43 });
        const year = q.filter((x) => x.quarter.startsWith("2025"));
        assert.deepEqual(
            year.map((x) => x.eps),
            [13.95, 15.36, 17.44, 19.51],
            "若第四季為累計值，會是約 66 元"
        );
    });

    test("2881（金控）：有淨收益與 EPS，沒有毛利與營業利益", () => {
        assert.deepEqual(parseQuarterly(fixture("finmind-quarterly-2881.json")).at(-1), { quarter: "2026Q3", revenue: 70_650_064_000, grossMargin: null, operatingMargin: null, eps: 2.13 });
    });

    test("2801（銀行）：只有 EPS", () => {
        assert.deepEqual(parseQuarterly(fixture("finmind-quarterly-2801.json")).at(-1), { quarter: "2026Q3", revenue: null, grossMargin: null, operatingMargin: null, eps: 0.5 });
    });
});
