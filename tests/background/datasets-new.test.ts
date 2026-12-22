/**
 * v2.2.0 新增的資料集：FinMind、選用功能（權限）、freshAfter 與來源阻擋紀錄。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { HttpError, JsonCache, PermissionError, describeError, errorCode } from "../../src/background/cache";
import { createDatasetService } from "../../src/background/datasets";
import { HoldersService } from "../../src/background/holders";
import { ALLOWED_HOSTS, API, BLOCKED_TTL_MS, MAJOR_PERIODS, MARKET_LISTS, OPTIONAL_FEATURES } from "../../src/shared/constants";
import type { DatasetName } from "../../src/shared/messages";
import { FakeCacheStorage, createFetch } from "../helpers/fakes";
import type { RouteReply } from "../helpers/fakes";
import { fixture, fixtureText } from "../helpers/fixtures";

/** 2026-12-23 09:00 台北 */
const NOW = Date.UTC(2026, 11, 23, 1);
type Reply = RouteReply | (() => RouteReply);

function setup(routes: Array<[string, Reply]>, opts: { granted?: string[]; storage?: FakeCacheStorage; token?: string } = {}) {
    const f = createFetch(routes.map(([m, r]) => [m, typeof r === "function" ? () => r() : r]));
    const clock = { now: NOW };
    const now = (): number => clock.now;
    const caches = (opts.storage ?? new FakeCacheStorage()).asCacheStorage();
    const cache = new JsonCache({ fetch: f.fetch, caches, now }, { cacheName: "t", memoryLimit: 300, allowedHosts: ALLOWED_HOSTS, defaultTimeoutMs: 1000 });
    const service = createDatasetService({
        cache,
        now,
        getFinmindToken: async () => opts.token ?? "",
        hasPermission: async (id) => (opts.granted ?? Object.keys(OPTIONAL_FEATURES)).includes(id),
        holders: new HoldersService({ fetch: f.fetch, caches, now }),
    });
    return { service, cache, calls: f.calls, clock };
}

const alertRoutes = (over: Record<string, Reply> = {}): Array<[string, Reply]> => [
    ["announcement/punish", over.punish ?? { body: fixture("twse-disposal.json") }],
    ["announcement/notice", over.notice ?? { body: fixture("twse-attention.json") }],
    ["tpex_disposal_information", over.tpexDisposal ?? { body: fixture("tpex-disposal.json") }],
    ["tpex_trading_warning_information", over.tpexAttention ?? { body: fixture("tpex-attention.json") }],
];

describe("FinMind 資料集", () => {
    const cases: Array<{ name: DatasetName; dataset: string; file: string; start: string }> = [
        { name: "revenue", dataset: "TaiwanStockMonthRevenue", file: "finmind-revenue-2330.json", start: "2022-12-01" },
        { name: "dividends", dataset: "TaiwanStockDividend", file: "finmind-dividend-2330.json", start: "2016-12-01" },
        { name: "margin", dataset: "TaiwanStockMarginPurchaseShortSale", file: "finmind-margin-2330.json", start: "2026-11-08" },
        { name: "valuation", dataset: "TaiwanStockPER", file: "finmind-valuation-2344.json", start: "2021-12-01" },
        { name: "quarterly", dataset: "TaiwanStockFinancialStatements", file: "finmind-quarterly-2330.json", start: "2024-06-01" },
    ];
    for (const c of cases) {
        test(`${c.name}：網址、Token 標頭、不帶 Cookie，第二次走快取`, async () => {
            const { service, calls } = setup([["finmindtrade.com", { body: fixture(c.file) }]], { token: " tok " });
            const r = await service.get(c.name, "2330");
            assert.ok(r.data);
            assert.equal(calls[0]?.url, `https://api.finmindtrade.com/api/v4/data?dataset=${c.dataset}&data_id=2330&start_date=${c.start}`);
            assert.equal((calls[0]?.init?.headers as Record<string, string>).Authorization, "Bearer tok");
            assert.equal(calls[0]?.init?.credentials, "omit");
            await service.get(c.name, "2330");
            assert.equal(calls.length, 1);
        });
    }

    test("隔日起始日改變但離線 → 仍可回退到前一天的資料", async () => {
        let online = true;
        const { service, clock } = setup([["finmindtrade.com", () => (online ? { body: fixture("finmind-margin-2330.json") } : { error: new TypeError("offline") })]]);
        await service.get("margin", "2330");
        online = false;
        clock.now += 86_400_000;
        const r = await service.get("margin", "2330");
        assert.equal(r.meta.stale, true);
        assert.equal(r.data.length, 20);
    });

    const auth = (call: { init?: RequestInit } | undefined): string | undefined => (call?.init?.headers as Record<string, string>).Authorization;

    for (const status of [400, 401, 403]) {
        test(`Token 被拒絕（HTTP ${status}）→ 不帶 Token 重試一次並採用結果`, async () => {
            let first = true;
            const reply = (): RouteReply => {
                if (!first) return { body: fixture("finmind-revenue-2330.json") };
                first = false;
                return { status };
            };
            const { service, calls } = setup([["finmindtrade.com", reply]], { token: "bad" });
            const r = await service.get("revenue", "2330");
            assert.ok(r.data.length > 0);
            assert.equal(r.meta.stale, false);
            assert.deepEqual(calls.map(auth), ["Bearer bad", undefined]);
            assert.equal(calls[1]?.url, calls[0]?.url);
        });
    }

    test("重試也失敗 → 回報錯誤，不再重試；沒有 Token 或其他錯誤則不重試", async () => {
        const cases: Array<[string, number, number]> = [
            ["bad", 400, 2],
            ["", 400, 1],
            ["tok", 500, 1],
            ["tok", 402, 1],
        ];
        for (const [token, status, count] of cases) {
            const { service, calls } = setup([["finmindtrade.com", { status }]], { token });
            await assert.rejects(service.get("revenue", "2330"), (e: unknown) => errorCode(e) === `http-${status}`);
            assert.equal(calls.length, count, `${token} ${status}`);
        }
    });

    test("無法放入標頭的 Token（含中文或空白）→ 直接不帶 Token", async () => {
        const { service, calls } = setup([["finmindtrade.com", { body: fixture("finmind-revenue-2330.json") }]], { token: "我的 token" });
        await service.get("revenue", "2330");
        assert.deepEqual(calls.map(auth), [undefined]);
    });

    test("額度用盡（402 / 429）→ 說明如何處理；其他來源的 429 維持一般訊息", async () => {
        for (const status of [402, 429]) {
            const { service } = setup([["finmindtrade.com", { status }]]);
            const error = await service.get("revenue", "2330").catch((e: unknown) => e);
            assert.equal(errorCode(error), `http-${status}`);
            assert.equal(describeError(error), "FinMind 請求次數已達上限，稍後再試，或在設定頁填入免費 Token");
        }
        assert.equal(describeError(new HttpError(429, "www.twse.com.tw")), "來源錯誤（HTTP 429）");
    });
});

describe("選用功能的權限", () => {
    for (const name of ["alerts", "holders", "announcements"] as const) {
        test(`${name}：未授權 → 代碼 permission，且不送出任何請求`, async () => {
            const { service, calls } = setup([["https://", { body: [] }]], { granted: Object.keys(OPTIONAL_FEATURES).filter((k) => k !== name) });
            const error = await service.get(name, "2330").catch((e: unknown) => e);
            assert.ok(error instanceof PermissionError);
            assert.equal(errorCode(error), "permission");
            assert.equal(calls.length, 0);
        });
    }

    test("各功能連線的主機都包含在該功能要求的權限內", async () => {
        const { service, calls } = setup([...alertRoutes(), ["getOD.ashx", { body: fixtureText("tdcc-20261218.csv") }], ["t187ap04", { body: [] }]]);
        for (const name of ["alerts", "holders", "announcements"] as const) {
            calls.length = 0;
            await service.get(name, "2330");
            assert.ok(calls.length > 0);
            for (const c of calls) {
                assert.ok((OPTIONAL_FEATURES[name].origins as readonly string[]).includes(`${new URL(c.url).origin}/*`), `${name} ${c.url}`);
                assert.equal(c.init?.credentials, "omit");
            }
        }
    });
});

describe("alerts", () => {
    test("上市處置、上櫃處置、注意股票；全市場清單各檔共用", async () => {
        const { service, calls } = setup(alertRoutes());
        const a = await service.get("alerts", "6614");
        assert.equal(a.data.disposal?.end, "2026-12-30");
        assert.equal(a.data.failed, 0);
        assert.equal((await service.get("alerts", "6241")).data.disposal?.end, "2026-12-30");
        assert.equal((await service.get("alerts", "7765")).data.attention?.date, "2026-12-22");
        assert.equal((await service.get("alerts", "3259")).data.attention?.date, "2026-12-22");
        assert.deepEqual((await service.get("alerts", "2330")).data, { disposal: null, attention: null, disposalFailed: false, failed: 0 });
        assert.equal(calls.length, 4);
        assert.ok(calls.some((c) => c.url === API.twseDisposal("20261223", "20270106")));
        assert.ok(calls.some((c) => c.url === API.twseAttention("20261209", "20261223")));
    });

    test("部分來源失敗或格式異常 → 計入 failed，其他照常；全部失敗 → 拋錯", async () => {
        const { service } = setup(alertRoutes({ notice: { status: 500 }, tpexDisposal: { body: { message: "maintenance" } } }));
        const r = await service.get("alerts", "6614");
        assert.equal(r.data.failed, 2);
        assert.equal(r.data.disposalFailed, true, "有查到處置時仍標示另一來源失敗");
        assert.ok(r.data.disposal);
        const down = setup([["https://", { status: 500 }]]);
        await assert.rejects(down.service.get("alerts", "6614"), HttpError);
    });

    test("disposalFailed：只在上市或上櫃的處置來源失敗時為 true", async () => {
        const cases: Array<[string, boolean]> = [
            ["punish", true],
            ["tpexDisposal", true],
            ["notice", false],
            ["tpexAttention", false],
        ];
        for (const [source, expected] of cases) {
            const { data } = await setup(alertRoutes({ [source]: { status: 500 } })).service.get("alerts", "2330");
            assert.deepEqual(data, { disposal: null, attention: null, disposalFailed: expected, failed: 1 }, source);
        }
    });

    test("過期超過 2 小時的清單不再使用：計入 failed，不說成沒有處置", async () => {
        let ok = true;
        const { service, clock } = setup(alertRoutes({ tpexDisposal: () => (ok ? { body: fixture("tpex-disposal.json") } : { status: 500 }) }));
        await service.get("alerts", "6241");
        ok = false;
        clock.now += 3 * 3_600_000;
        assert.equal((await service.get("alerts", "6241")).data.failed, 1);
    });
});

describe("announcements", () => {
    test("上市與上櫃各取一份；找到即回傳", async () => {
        const { service, calls } = setup([["t187ap04_L", { body: fixture("twse-announcements.json") }], ["t187ap04_O", { body: fixture("tpex-announcements.json") }]]);
        assert.equal((await service.get("announcements", "2882")).data.length, 1);
        assert.equal((await service.get("announcements", "3489")).data.length, 1);
        assert.deepEqual((await service.get("announcements", "2330")).data, []);
        assert.equal(calls.length, 2);
    });

    test("一個來源失敗：找得到的照常；找不到的回報錯誤而不是空清單", async () => {
        const { service } = setup([["t187ap04_L", { body: fixture("twse-announcements.json") }], ["t187ap04_O", { status: 500 }]]);
        assert.equal((await service.get("announcements", "2882")).data.length, 1);
        await assert.rejects(service.get("announcements", "3489"), HttpError);
    });

    test("來源斷線、只剩過期清單：找得到的照常並標示過期；找不到的不可說成沒有公告", async () => {
        for (const down of [["t187ap04_L", "t187ap04_O"], ["t187ap04_L"]]) {
            let online = true;
            const route = (id: string, file: string): [string, Reply] => [id, () => (online || !down.includes(id) ? { body: fixture(file) } : { error: new TypeError("offline") })];
            const { service, clock } = setup([route("t187ap04_L", "twse-announcements.json"), route("t187ap04_O", "tpex-announcements.json")]);
            assert.deepEqual((await service.get("announcements", "2330")).data, []);
            online = false;
            clock.now += 6 * 86_400_000;
            await assert.rejects(service.get("announcements", "2330"), /無法確認是否有重大訊息/);
            const found = await service.get("announcements", "2882");
            assert.equal(found.data.length, 1);
            assert.equal(found.meta.stale, true);
        }
    });
});

describe("freshAfter：重送時不重抓已完成的項目", () => {
    test("market：按下重新整理後重送，只有尚未完成的清單重新請求", async () => {
        const ids = Object.keys(MARKET_LISTS);
        let failing = true;
        const { service, calls, clock } = setup([
            ["a=2&b=5000&c=B&d=", () => (failing ? { status: 500 } : { body: fixture("market-foreignhold.json") })],
            ["https://", { body: fixture("market-nav.json") }],
        ]);
        await service.get("market", "2330", { force: true, freshAfter: NOW });
        assert.equal(calls.length, ids.length);
        failing = false;
        clock.now += 8000;
        const r = await service.get("market", "2330", { force: true, freshAfter: NOW });
        assert.equal(calls.length, ids.length + 2, "只補上失敗的兩份");
        assert.equal(r.data.failed, 0);
        await service.get("market", "2330", { force: true, freshAfter: clock.now + 1 });
        assert.equal(calls.length, ids.length * 2 + 2, "之後再按一次重新整理仍會全部重抓");
    });
});

describe("major.failedDays", () => {
    test("載入失敗的區間與沒有資料的區間可以區分", async () => {
        const { service } = setup([
            [API.major("2330", 3), { status: 500 }],
            [API.major("2330", 5), { body: [{ ResultSet: { Result: [] } }, { ResultSet: { Result: [] } }] }],
            ["stock-chip0002-4", { body: fixture("major5-2330.json") }],
        ]);
        const { data } = await service.get("major", "2330");
        assert.deepEqual(data.failedDays, [3]);
        assert.deepEqual(
            data.periods.map((p) => p === null),
            MAJOR_PERIODS.map((d) => d === 3 || d === 5)
        );
    });
});

describe("來源阻擋紀錄（FindBillion）", () => {
    const etf = (reply: Reply, storage?: FakeCacheStorage) => setup([["findbillion.com", reply]], storage ? { storage } : {});
    const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 10));

    test("403 後切換個股不再請求；到期後再試", async () => {
        const { service, calls, clock } = etf({ status: 403 });
        await assert.rejects(service.get("etf", "2330"), HttpError);
        await assert.rejects(service.get("etf", "2317"), (e: unknown) => errorCode(e) === "http-403");
        assert.equal(calls.length, 1);
        clock.now += BLOCKED_TTL_MS;
        await assert.rejects(service.get("etf", "2317"), HttpError);
        assert.equal(calls.length, 2);
    });

    test("Service Worker 重啟後仍記得；強制重新整理會再試，成功後解除", async () => {
        const storage = new FakeCacheStorage();
        await assert.rejects(etf({ status: 503 }, storage).service.get("etf", "2330"), HttpError);
        await settle();
        const next = etf({ body: fixture("etf-2330.synthetic.json") }, storage);
        await assert.rejects(next.service.get("etf", "2317"), (e: unknown) => errorCode(e) === "http-503");
        assert.equal(next.calls.length, 0);
        assert.equal((await next.service.get("etf", "2317", { force: true })).data.length, 5);
        await settle();
        const last = etf({ body: fixture("etf-2330.synthetic.json") }, storage);
        await last.service.get("etf", "2454");
        assert.equal(last.calls.length, 1);
    });

    test("其他錯誤（500、網路失敗）不記錄；已有快取時阻擋期間仍可使用過期資料", async () => {
        const e500 = etf({ status: 500 });
        await assert.rejects(e500.service.get("etf", "2330"), HttpError);
        await assert.rejects(e500.service.get("etf", "2330"), HttpError);
        assert.equal(e500.calls.length, 2);

        let blocked = false;
        const { service, clock } = etf(() => (blocked ? { status: 403 } : { body: fixture("etf-2330.synthetic.json") }));
        await service.get("etf", "2330");
        blocked = true;
        clock.now += 86_400_000;
        assert.equal((await service.get("etf", "2330")).meta.stale, true);
        assert.equal((await service.get("etf", "2330")).data.length, 5);
    });
});

describe("JsonCache format: text", () => {
    test("原始字串直接交給 transform，重啟後由持久快取以相同方式讀取", async () => {
        const storage = new FakeCacheStorage();
        const url = API.tdccHolders;
        const first = setup([[url, { body: "a,b" }]], { storage });
        const get = (c: JsonCache) => c.get(url, { ttlMs: 60_000, format: "text" }, (t) => String(t).split(","));
        assert.deepEqual((await get(first.cache)).value, ["a", "b"]);
        await new Promise((r) => setTimeout(r, 10));
        const second = setup([], { storage });
        assert.deepEqual((await get(second.cache)).value, ["a", "b"]);
        assert.equal(second.calls.length, 0);
    });
});
