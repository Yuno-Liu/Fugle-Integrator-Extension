/**
 * StockDbService 的版本選擇、TTL、status / refresh / reset。
 * 基本載入流程與無效遠端版本的測試在 services.test.ts。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { STOCK_DB_CACHE_NAME, StockDbService } from "../../src/background/stockdb";
import { CACHE_NAME } from "../../src/shared/constants";
import type { StockDatabase } from "../../src/shared/types";
import { FakeCacheStorage, createFetch, type RouteReply } from "../helpers/fakes";

const BUNDLED = "chrome-extension://fake-id/stock-data.json";
const REMOTE = "https://raw.githubusercontent.com/x/y/main/stock-data.json";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 1);
const V1 = "2026-10-03T00:00:00.000Z";
const V2 = "2026-10-10T00:00:00.000Z";
const V3 = "2026-10-17T00:00:00.000Z";

/** 以個股名稱辨識採用的是哪一份 */
const db = (name: string, generatedAt?: unknown): StockDatabase =>
    ({ ...(generatedAt === undefined ? {} : { generatedAt }), basicInfo: [{ 股票代碼: "2330", 股票名稱: name, 股本_億元: 1 }], categories: [{ 股票代碼: "2330", 分類名稱: "IC製造", 分類類型: "產業" }] }) as StockDatabase;

type Reply = RouteReply | (() => RouteReply | Promise<RouteReply>);

async function setup(opts: { cached?: { db: unknown; at: number }; bundled?: Reply; remote?: Reply; refreshDelayMs?: number }) {
    const clock = { now: T0 };
    const storage = new FakeCacheStorage();
    if (opts.cached) {
        const body = typeof opts.cached.db === "string" ? opts.cached.db : JSON.stringify(opts.cached.db);
        await (await storage.open(STOCK_DB_CACHE_NAME)).put(REMOTE, new Response(body, { headers: { "x-fi-fetched-at": String(opts.cached.at) } }));
    }
    const reply = (r: Reply | undefined) => () => (typeof r === "function" ? r() : (r ?? { status: 500 }));
    const f = createFetch([
        [BUNDLED, reply(opts.bundled ?? { body: db("內建") })],
        [REMOTE, reply(opts.remote)],
    ]);
    const make = () =>
        new StockDbService({ fetch: f.fetch, caches: storage.asCacheStorage(), now: () => clock.now, bundledUrl: BUNDLED, remoteUrl: REMOTE, ttlMs: DAY, timeoutMs: 1_000, refreshDelayMs: opts.refreshDelayMs ?? 0 });
    const persisted = () => storage.caches.get(STOCK_DB_CACHE_NAME)?.store.get(REMOTE)?.body ?? null;
    return { svc: make(), make, clock, storage, persisted, remoteCalls: () => f.calls.filter((c) => c.url === REMOTE).length };
}

const nameOf = async (svc: StockDbService): Promise<string | undefined> => (await svc.getIndex()).getStock("2330")?.name;

describe("採用較新的版本", () => {
    const cases: Array<{ title: string; cached: unknown; bundled: unknown; expected: string }> = [
        { title: "升級後內建版較新 → 內建版", cached: V1, bundled: V2, expected: "內建" },
        { title: "快取較新 → 快取", cached: V2, bundled: V1, expected: "快取" },
        { title: "相同 → 快取", cached: V1, bundled: V1, expected: "快取" },
        { title: "快取沒有 generatedAt（舊版檔案）→ 內建版", cached: undefined, bundled: V1, expected: "內建" },
        { title: "快取的 generatedAt 無法解析 → 視為最舊", cached: "不是日期", bundled: V1, expected: "內建" },
        { title: "快取的 generatedAt 型別錯誤 → 視為最舊", cached: 99999999999999, bundled: V1, expected: "內建" },
        { title: "兩者都沒有 generatedAt → 快取", cached: undefined, bundled: undefined, expected: "快取" },
    ];
    for (const c of cases) {
        test(c.title, async () => {
            const { svc, remoteCalls } = await setup({ cached: { db: db("快取", c.cached), at: T0 - 23 * HOUR }, bundled: { body: db("內建", c.bundled) } });
            assert.equal(await nameOf(svc), c.expected);
            assert.equal(remoteCalls(), 0, "距離上次下載未滿 TTL");
        });
    }

    test("內建版讀取失敗 → 使用快取", async () => {
        const { svc } = await setup({ cached: { db: db("快取", V1), at: T0 }, bundled: { status: 404 } });
        assert.equal(await nameOf(svc), "快取");
    });

    test("較新的一份無法建立索引 → 改用另一份", async () => {
        const { svc } = await setup({ cached: { db: { generatedAt: V2, basicInfo: [null], categories: [] }, at: T0 }, bundled: { body: db("內建", V1) } });
        assert.equal(await nameOf(svc), "內建");
    });

    test("下載到比內建版舊的遠端版 → 保留內建版，記錄已檢查且重啟後仍使用內建版", async () => {
        const { svc, make, remoteCalls } = await setup({ bundled: { body: db("內建", V2) }, remote: { body: db("遠端", V1) } });
        await svc.getIndex();
        await svc.settled();
        assert.equal(await nameOf(svc), "內建");
        assert.equal((await svc.status()).source, "bundled");
        const restarted = make();
        assert.equal(await nameOf(restarted), "內建");
        assert.equal(remoteCalls(), 1, "TTL 內不重複下載");
    });
});

describe("TTL", () => {
    test("同一個 Service Worker 持續執行：超過 TTL 後 getIndex 先回傳舊版，再於背景更新", async () => {
        let version = db("遠端1", V1);
        const { svc, clock, remoteCalls } = await setup({ remote: () => ({ body: version }) });
        await svc.getIndex();
        await svc.settled();
        version = db("遠端2", V2);
        clock.now += DAY;
        assert.equal(await nameOf(svc), "遠端1");
        assert.equal(remoteCalls(), 1, "剛好滿 TTL 尚未過期");

        clock.now += 1;
        assert.equal(await nameOf(svc), "遠端1", "不等待下載");
        await svc.settled();
        assert.equal(remoteCalls(), 2);
        assert.equal(await nameOf(svc), "遠端2");
    });

    test("離線時不會每次查詢都送出請求，30 分鐘後才再試", async () => {
        const { svc, clock, remoteCalls } = await setup({ remote: { error: new TypeError("offline") } });
        for (let i = 0; i < 3; i++) {
            await svc.getIndex();
            await svc.settled();
        }
        assert.equal(remoteCalls(), 1);
        clock.now += 30 * 60 * 1000;
        await svc.getIndex();
        await svc.settled();
        assert.equal(remoteCalls(), 2);
    });
});

describe("status", () => {
    test("內建版：fetchedAt 為 null", async () => {
        const { svc } = await setup({ bundled: { body: db("內建", V1) }, refreshDelayMs: 60_000 });
        assert.deepEqual(await svc.status(), { generatedAt: V1, categoriesAt: null, fetchedAt: null, source: "bundled", stocks: 1, categories: 1 });
        await svc.reset(); // 取消尚未執行的背景下載
    });

    test("遠端版：回報下載時間；舊檔案沒有 generatedAt 時為 null", async () => {
        const at = T0 - HOUR;
        const { svc } = await setup({ cached: { db: db("快取"), at } });
        assert.deepEqual(await svc.status(), { generatedAt: null, categoriesAt: null, fetchedAt: at, source: "remote", stocks: 1, categories: 1 });
    });
});

describe("refresh", () => {
    test("TTL 內也會下載，成功回傳 true 並立即生效", async () => {
        const { svc, remoteCalls, persisted } = await setup({ cached: { db: db("快取", V1), at: T0 }, remote: { body: db("遠端", V3) } });
        assert.equal(await svc.refresh(), true);
        assert.equal(remoteCalls(), 1);
        assert.deepEqual(await svc.status(), { generatedAt: V3, categoriesAt: null, fetchedAt: T0, source: "remote", stocks: 1, categories: 1 });
        assert.match(persisted() ?? "", /遠端/);
    });

    for (const [title, remote] of [
        ["HTTP 500", { status: 500 }],
        ["離線", { error: new TypeError("offline") }],
        ["HTML", { body: "<html></html>" }],
        ["格式不符", { body: { basicInfo: [] } }],
    ] as Array<[string, RouteReply]>) {
        test(`${title} → 回傳 false，保留現有版本與快取`, async () => {
            const { svc, persisted } = await setup({ cached: { db: db("快取", V1), at: T0 }, remote });
            assert.equal(await svc.refresh(), false);
            assert.equal(await nameOf(svc), "快取");
            assert.match(persisted() ?? "", /快取/);
        });
    }

    test("同時呼叫（含背景更新）共用同一次下載", async () => {
        const { svc, remoteCalls } = await setup({ remote: { body: db("遠端", V1), delayMs: 20 } });
        await svc.getIndex(); // 已啟動背景更新
        assert.deepEqual(await Promise.all([svc.refresh(), svc.refresh()]), [true, true]);
        assert.equal(remoteCalls(), 1);
    });

    test("取代尚在等待的背景更新，不會重複下載", async () => {
        const { svc, remoteCalls } = await setup({ remote: { body: db("遠端", V1) }, refreshDelayMs: 20 });
        await svc.getIndex();
        assert.equal(await svc.refresh(), true);
        await new Promise((done) => setTimeout(done, 50));
        assert.equal(remoteCalls(), 1);
    });

    test("快取與內建版都無法使用時仍可下載", async () => {
        const { svc } = await setup({ cached: { db: "{壞掉", at: T0 }, bundled: { status: 404 }, remote: { body: db("遠端", V1) } });
        assert.equal(await svc.refresh(), true);
        assert.equal(await nameOf(svc), "遠端");
    });
});

describe("reset", () => {
    test("刪除已下載的版本，下次從內建版開始並重新下載", async () => {
        const { svc, remoteCalls, persisted } = await setup({ cached: { db: db("快取", V2), at: T0 }, bundled: { body: db("內建", V1) }, remote: { body: db("遠端", V3) } });
        assert.equal(await nameOf(svc), "快取");
        await svc.reset();
        assert.equal(persisted(), null);
        assert.equal(await nameOf(svc), "內建");
        await svc.settled();
        assert.equal(remoteCalls(), 1);
        assert.equal(await nameOf(svc), "遠端");
    });

    test("不影響一般資料快取", async () => {
        const { svc, storage } = await setup({});
        await (await storage.open(CACHE_NAME)).put("https://example.com/a", new Response("1"));
        assert.notEqual(STOCK_DB_CACHE_NAME, CACHE_NAME);
        await svc.reset();
        assert.equal(storage.caches.get(CACHE_NAME)?.store.size, 1);
    });

    test("進行中的下載在 reset 之後才回應 → 不寫回快取、不替換索引", async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let calls = 0;
        const { svc, persisted } = await setup({
            remote: async () => {
                if (calls++ === 0) await gate;
                return { body: calls === 1 ? db("清除前", V3) : db("清除後", V2) };
            },
        });
        const first = svc.refresh();
        while (calls === 0) await new Promise((done) => setTimeout(done, 1));
        const reset = svc.reset();
        release();
        await reset;
        assert.equal(await first, false);
        assert.equal(persisted(), null);
        assert.equal(await svc.refresh(), true, "清除後可立即重新下載");
        assert.equal(await nameOf(svc), "清除後");
    });

    test("reset 期間呼叫 getIndex → 不會讀到即將刪除的快取", async () => {
        const { svc } = await setup({ cached: { db: db("快取", V2), at: T0 }, bundled: { body: db("內建", V1) }, refreshDelayMs: 60_000 });
        await svc.getIndex();
        const reset = svc.reset();
        assert.equal(await nameOf(svc), "內建");
        await reset;
        assert.equal(await nameOf(svc), "內建");
        await svc.reset();
    });

    test("沒有 Cache Storage 時不拋錯", async () => {
        const f = createFetch([[BUNDLED, { body: db("內建") }]]);
        const svc = new StockDbService({ fetch: f.fetch, caches: null, now: () => T0, bundledUrl: BUNDLED, remoteUrl: REMOTE, ttlMs: DAY, timeoutMs: 1_000 });
        await svc.getIndex();
        await svc.reset();
        assert.equal(await nameOf(svc), "內建");
    });
});
