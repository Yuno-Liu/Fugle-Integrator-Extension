/** 區塊定義（sections.ts）：順序、延遲載入、部分失敗回報、ETF 的隱藏規則；以及共用樣式規則 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { SECTIONS, type SectionLoadContext, type SectionView } from "../../src/content/sections";
import { ApiError } from "../../src/content/api";
import { OPTIONAL_FEATURES } from "../../src/shared/constants";
import type { DatasetMap, DatasetName } from "../../src/shared/messages";
import type { MarketSnapshot, Relations } from "../../src/shared/types";
import { STYLESHEET } from "../../src/ui/styles";

const none = { value: null, date: null };
const MARKET: MarketSnapshot = { nav: none, pb: none, eps: none, pe: { value: 20, date: "2026/12/22" }, dividendYield: none, grossMargin: none, roe: none, roa: none, trust: null, foreign: null, trustHoldPct: 1, foreignHoldPct: 2, holdDate: "2026/12/22", isFund: false, failed: 0, unavailable: [] };
const RELATIONS: Relations = { suppliers: [], customers: [], rivals: [], alliances: [], investOuts: [], investIns: [], failed: 0 };
const EMPTY_DATA: DatasetMap = {
    basic: null, industry: [], concept: [], group: [], relations: RELATIONS, ratings: [], etf: [], capacity: [],
    major: { periods: [null, null, null, null, null], failedDays: [] }, market: MARKET, revenue: [], dividends: [], margin: [], valuation: null, quarterly: [],
    alerts: { disposal: null, attention: null, disposalFailed: false, failed: 0 }, holders: null, announcements: [],
};

function load(id: string, over: Partial<Record<DatasetName, unknown>> = {}, stockId = "2330"): { view: Promise<SectionView>; requested: DatasetName[] } {
    const requested: DatasetName[] = [];
    const ctx: SectionLoadContext = {
        stockId,
        data: async (name) => {
            requested.push(name);
            const value = name in over ? over[name] : EMPTY_DATA[name];
            if (value instanceof Error) throw value;
            return value as never;
        },
        related: async () => ({ 產業: [], 概念: [], 集團: [] }),
        price: () => 100,
        now: () => new Date("2026-12-23T02:00:00Z"),
    };
    const def = SECTIONS.find((s) => s.id === id);
    assert.ok(def, id);
    return { view: def.load(ctx), requested };
}
const FAIL = new ApiError("逾時", "timeout");

describe("SECTIONS 定義", () => {
    const ids = SECTIONS.map((s) => s.id);
    const def = (id: string) => SECTIONS.find((s) => s.id === id)!;

    test("id 不重複，且舊版的區塊 id 全部保留（使用者的折疊偏好）", () => {
        assert.equal(new Set(ids).size, ids.length);
        // 籌碼三個區塊緊接在基本資料之後
        assert.deepEqual(ids.slice(0, 5), ["basic", "major", "continuous", "margin", "finance"]);
        for (const id of ["basic", "major", "continuous", "relation", "invest", "rating", "etf", "finance", "related", "capacity"]) assert.ok(ids.includes(id), id);
    });
    test("財務在評等之前；相關個股在最後且預設收合", () => {
        assert.ok(ids.indexOf("finance") < ids.indexOf("rating"));
        assert.ok(ids.indexOf("margin") < ids.indexOf("revenue"));
        assert.equal(ids.at(-1), "related");
        assert.equal(def("related").defaultOpen, false);
    });
    test("預設展開與延遲載入", () => {
        assert.deepEqual(SECTIONS.filter((s) => s.lazy).map((s) => s.id).sort(), ["announcements", "capacity", "dividend", "etf", "valuation"]);
        for (const s of SECTIONS.filter((x) => x.lazy)) {
            assert.equal(s.defaultOpen, false, s.id);
            assert.ok(s.emptyText, `${s.id} 展開後若沒有資料，需要說明文字`);
        }
        assert.equal(def("revenue").defaultOpen, true);
        assert.equal(def("margin").defaultOpen, true);
    });
    test("選用功能對應到存在的功能 id", () => {
        assert.deepEqual(SECTIONS.filter((s) => s.feature).map((s) => s.feature), ["holders", "announcements"]);
        for (const s of SECTIONS) if (s.feature) assert.ok(s.feature in OPTIONAL_FEATURES);
    });
});

describe("部分失敗回報", () => {
    const cases: Array<[string, Partial<Record<DatasetName, unknown>>, DatasetName[]]> = [
        ["basic", { concept: FAIL }, ["concept"]],
        ["finance", { basic: FAIL }, ["basic"]],
        ["finance", { market: { ...MARKET, failed: 1, unavailable: ["roe"] }, basic: FAIL }, ["basic", "market"]],
        ["continuous", { market: { ...MARKET, failed: 1, unavailable: ["trustBuy"] } }, ["market"]],
        ["relation", { group: FAIL }, ["group"]],
        ["relation", { relations: { ...RELATIONS, failed: 2 } }, ["relations"]],
        ["invest", { relations: { ...RELATIONS, failed: 1 } }, ["relations"]],
        ["major", { major: { periods: [null, null, null, null, null], failedDays: [1] } }, ["major"]],
        ["valuation", { quarterly: FAIL }, ["quarterly"]],
        ["related", { industry: FAIL, group: FAIL }, ["industry", "group"]],
        ["etf", { etf: [{ symbol: "0050", name: "元大台灣50", ratio: 60, shares: 1e9 }], basic: FAIL }, ["basic"]],
    ];
    for (const [id, over, failed] of cases) {
        test(`${id}：${failed.join("、")}`, async () => {
            const view = await load(id, over).view;
            assert.deepEqual(view.failed, failed);
            assert.ok(view.content, "有失敗時區塊不可因沒有內容而隱藏");
        });
    }
    test("全部成功時不回報 failed", async () => {
        for (const def of SECTIONS) assert.equal((await load(def.id).view).failed, undefined, def.id);
    });
    test("全部失敗時拋出錯誤", async () => {
        await assert.rejects(load("basic", { basic: FAIL, industry: FAIL, concept: FAIL }).view, /逾時/);
        await assert.rejects(load("valuation", { valuation: FAIL, quarterly: FAIL }).view, /逾時/);
    });
    test("未授權的選用功能：permission 錯誤原樣拋出", async () => {
        const denied = new ApiError("未授權", "permission");
        await assert.rejects(load("holders", { holders: denied }).view, (e: unknown) => e === denied);
    });
});

describe("沒有資料時", () => {
    test("月營收與融資融券：股票說明原因，ETF 隱藏整個區塊", async () => {
        for (const id of ["revenue", "margin"]) {
            assert.match((await load(id).view).content?.value ?? "", /來源沒有/);
            assert.equal((await load(id, {}, "00878").view).content, null);
        }
    });
    test("ETF 被 Cloudflare 擋下時仍顯示來源連結", async () => {
        const view = await load("etf", { etf: new ApiError("403", "http-403") }).view;
        assert.match(view.content?.value ?? "", /findbillion/);
    });
    test("每個區塊只請求自己需要的資料集", () => {
        assert.deepEqual(load("revenue").requested, ["revenue"]);
        assert.deepEqual(load("valuation").requested, ["valuation", "quarterly"]);
        assert.deepEqual(load("dividend").requested, ["dividends"]);
    });
});

describe("共用樣式（只載入本擴充功能的 CSS，等同彈出視窗）", () => {
    const { window } = new JSDOM(`<html data-fi-theme="light"><head><style>${STYLESHEET}</style></head><body><div id="fi-estimate" class="fi-root" hidden>x</div><div class="fi-root"><a class="fi-chip" id="off" hidden>a</a><a class="fi-chip" id="on">b</a><table class="fi-table"><tbody class="fi-overflow" id="more" hidden></tbody></table></div></body></html>`);
    const display = (id: string): string => window.getComputedStyle(window.document.getElementById(id)!).display;
    test("[hidden] 一律隱藏：分類晶片、展開清單，以及本身就是 .fi-root 的元素", () => {
        assert.equal(display("off"), "none");
        assert.equal(display("more"), "none");
        assert.equal(display("fi-estimate"), "none");
        assert.equal(display("on"), "inline-flex");
    });
});
