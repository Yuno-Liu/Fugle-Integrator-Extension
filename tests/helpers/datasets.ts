/**
 * 以真實 fixtures（經 src/core 解析器）組出 background 會回傳的各資料集，供 content script 測試共用。
 * FinMind 與選用功能的資料集只需要格式正確，直接以少量樣本表示。
 */
import assert from "node:assert/strict";
import { fixture } from "./fixtures";
import { parseBasic, parseCapacity, parseEtfHoldings, parseNames, parseRatings, parseRelations } from "../../src/core/esun";
import { summarizeMajor, toMajorPeriod } from "../../src/core/major";
import { buildMarketSnapshot, indexMarketList } from "../../src/core/market";
import type { MarketIndex } from "../../src/core/market";
import type { MarketListId } from "../../src/shared/constants";
import type { DatasetMap } from "../../src/shared/messages";
import type { MajorPeriod } from "../../src/shared/types";

export function marketSnapshot(stockId: string): DatasetMap["market"] {
    const list = (name: string, key: "V1" | "V2"): MarketIndex => indexMarketList(fixture(name), key);
    const indexes: Record<MarketListId, MarketIndex | undefined> = {
        nav: list("market-nav.json", "V1"),
        pb: list("market-pb.json", "V1"),
        eps: list("market-eps.json", "V1"),
        pe: list("market-pe.json", "V1"),
        dividendYield: list("market-yield.json", "V1"),
        grossMargin: list("market-margin.json", "V1"),
        roe: list("market-roe.json", "V1"),
        roa: list("market-roa.json", "V1"),
        trustBuy: list("market-trustbuy.json", "V2"),
        trustSell: list("market-trustsell.json", "V2"),
        foreignBuy: list("market-foreignbuy.json", "V2"),
        foreignSell: list("market-foreignsell.json", "V2"),
        trustHold: list("market-trusthold.json", "V2"),
        foreignHold: list("market-foreignhold.json", "V2"),
    };
    return buildMarketSnapshot(stockId, indexes);
}

export function majorPeriod(name: string, days: number): MajorPeriod {
    const raw = summarizeMajor(fixture(name));
    assert.ok(raw);
    const period = toMajorPeriod(raw, days);
    assert.ok(period);
    return period;
}

/** 2330 台積電 */
export function buildDatasets(): DatasetMap {
    return {
        basic: parseBasic(fixture("basic-2330.json")),
        industry: parseNames(fixture("industry-2330.json")),
        concept: parseNames(fixture("concept-2330.json")),
        group: parseNames(fixture("group-2330.json")),
        relations: {
            suppliers: parseRelations(fixture("relation-suppliers-2330.json")),
            customers: parseRelations(fixture("relation-customers-2330.json")),
            rivals: [],
            alliances: [],
            investOuts: [],
            investIns: [],
            failed: 0,
        },
        ratings: parseRatings(fixture("ratings-2330.json")),
        etf: parseEtfHoldings(fixture("etf-2330.synthetic.json")),
        capacity: parseCapacity(fixture("capacity-2330.json")),
        major: { periods: [majorPeriod("major1-2330.json", 1), null, majorPeriod("major5-2330.json", 5), null, null], failedDays: [] },
        market: marketSnapshot("2330"),
        revenue: [
            { month: "2026-09", revenue: 330_980_000_000, mom: null, yoy: 31.4, ytdYoy: null },
            { month: "2026-10", revenue: 367_470_000_000, mom: 11, yoy: 16.9, ytdYoy: 33.8 },
        ],
        dividends: [{ period: "2026Q1", cash: 5, stock: 0, exDate: "2026-09-16", exRightDate: null, payDate: "2026-10-08" }],
        margin: [{ date: "2026-11-04", marginBalance: 25_000, marginChange: -300, marginUsage: 0.4, shortBalance: 120, shortChange: 10, shortRatio: 0.48 }],
        valuation: null,
        quarterly: [{ quarter: "2026Q2", revenue: 933_790_000_000, grossMargin: 58.6, operatingMargin: 49.6, eps: 15.36 }],
        alerts: { disposal: null, attention: null, disposalFailed: false, failed: 0 },
        holders: null,
        announcements: [],
    };
}
