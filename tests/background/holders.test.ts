/**
 * background/holders.ts：集保股權分散的下載時機、逐週累積與失敗處理。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { HttpError, TimeoutError } from "../../src/background/cache";
import { HOLDERS_CACHE_NAME, HOLDERS_MAX_WEEKS, HoldersService, nextHoldersDue } from "../../src/background/holders";
import { API } from "../../src/shared/constants";
import { FakeCacheStorage, createFetch } from "../helpers/fakes";
import type { RouteReply } from "../helpers/fakes";
import { fixtureText } from "../helpers/fixtures";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 2026-12-23（三）09:00 台北 */
const START = Date.UTC(2026, 11, 23, 1);
const CSV = fixtureText("tdcc-20261218.csv");
const csvFor = (yyyymmdd: string): string => CSV.replaceAll("20261218", yyyymmdd);

function setup(reply: () => RouteReply, opts: { storage?: FakeCacheStorage; now?: number; timeoutMs?: number; caches?: CacheStorage | null } = {}) {
    const storage = opts.storage ?? new FakeCacheStorage();
    const f = createFetch([[API.tdccHolders, reply]]);
    const clock = { now: opts.now ?? START };
    const svc = new HoldersService({ fetch: f.fetch, caches: opts.caches === undefined ? storage.asCacheStorage() : opts.caches, now: () => clock.now, ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}), persistTimeoutMs: 50 });
    return { svc, storage, calls: f.calls, clock };
}

describe("nextHoldersDue", () => {
    const sat = Date.UTC(2026, 11, 25, 16); // 台北 2026-12-26（六）00:00
    test("週五資料 → 下週六；週四資料（週五休市）→ 仍為下週六", () => {
        assert.equal(nextHoldersDue("2026-12-18"), sat);
        assert.equal(nextHoldersDue("2026-12-17"), sat);
    });
});

describe("HoldersService", () => {
    test("多檔同時查詢只下載一次；不帶 Cookie；只保存彙整結果", async () => {
        const { svc, calls, storage } = setup(() => ({ body: CSV, delayMs: 5 }));
        const [a, b, none] = await Promise.all([svc.get("2330"), svc.get("6488"), svc.get("9999")]);
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.init?.credentials, "omit");
        assert.deepEqual(a.data?.weeks, [{ date: "2026-12-18", holders: 3_397_562, over1000Count: 1467, over1000Pct: 84.08, over400Pct: 86.82, retailPct: 9.51 }]);
        assert.equal(b.data?.weeks[0]?.over1000Count, 46);
        assert.equal(none.data, null, "集保沒有該證券");
        assert.deepEqual(a.meta, { fetchedAt: START, stale: false });
        const stored = [...(storage.caches.get(HOLDERS_CACHE_NAME)?.store.values() ?? [])].map((v) => v.body).join("");
        assert.ok(stored.includes("\n2330,3397562,1467,84.08,86.82,9.51\n"));
        assert.ok(!stored.includes("持股分級"));
    });

    test("代號必須完全相同（233 不會對應到 2330）", async () => {
        const { svc } = setup(() => ({ body: CSV }));
        assert.equal((await svc.get("233")).data, null);
        assert.equal((await svc.get("330")).data, null);
    });

    test("下一份公布前不重新下載（含強制重新整理、Service Worker 重啟）；之後累積新的一週", async () => {
        let body = CSV;
        const first = setup(() => ({ body }));
        await first.svc.get("2330");
        await first.svc.get("2330", { force: true, freshAfter: START + 1 });
        assert.equal(first.calls.length, 1);

        const again = setup(() => ({ body }), { storage: first.storage, now: START + DAY });
        const kept = await again.svc.get("2330", { force: true, freshAfter: START + DAY });
        assert.equal(kept.data?.weeks.length, 1);
        assert.deepEqual(kept.meta, { fetchedAt: START + DAY, stale: false }, "仍是來源最新的一份，不可讓卡片顯示成昨天的快取");
        assert.equal(again.calls.length, 0, "由本機歷史讀取");

        again.clock.now = Date.UTC(2026, 11, 26, 2);
        await again.svc.get("2330");
        assert.equal(again.calls.length, 1, "週六起再次確認");
        again.clock.now += HOUR;
        assert.deepEqual((await again.svc.get("2330")).meta, { fetchedAt: again.clock.now, stale: false }, "到期後、來源尚未更新時也一樣");
        assert.equal(again.calls.length, 1, "來源尚未更新：6 小時內不重試");

        body = csvFor("20261225");
        again.clock.now += 7 * HOUR;
        const r = await again.svc.get("2330");
        assert.deepEqual(
            r.data?.weeks.map((w) => w.date),
            ["2026-12-18", "2026-12-25"]
        );
    });

    test(`最多保留 ${HOLDERS_MAX_WEEKS} 週`, async () => {
        let week = 0;
        const storage = new FakeCacheStorage();
        const { svc, clock } = setup(() => ({ body: csvFor(new Date(Date.UTC(2026, 11, 18) + week * 7 * DAY).toISOString().slice(0, 10).replaceAll("-", "")) }), { storage });
        for (week = 0; week < HOLDERS_MAX_WEEKS + 2; week++) {
            clock.now = START + week * 7 * DAY;
            await svc.get("2330");
        }
        const kept = (await svc.get("2330")).data?.weeks ?? [];
        assert.equal(kept.length, HOLDERS_MAX_WEEKS);
        assert.equal(kept[0]?.date, "2027-01-01");
        assert.equal([...(storage.caches.get(HOLDERS_CACHE_NAME)?.store.keys() ?? [])].length, HOLDERS_MAX_WEEKS + 1, "另有一筆確認時間");
    });

    test("首次下載失敗 → 拋錯；10 分鐘內不重複下載大檔，強制重新整理可再試", async () => {
        let reply: RouteReply = { status: 500 };
        const { svc, calls, clock } = setup(() => reply);
        await assert.rejects(svc.get("2330"), (e: unknown) => e instanceof HttpError && e.status === 500);
        await assert.rejects(svc.get("6488"), HttpError);
        assert.equal(calls.length, 1);
        reply = { body: CSV };
        clock.now += 1000;
        assert.equal((await svc.get("2330", { force: true })).data?.weeks.length, 1);
        assert.equal(calls.length, 2);
    });

    test("已有歷史時更新失敗或內容異常 → 回傳歷史並標記 stale，不覆蓋既有資料", async () => {
        const first = setup(() => ({ body: CSV }));
        await first.svc.get("2330");
        for (const reply of [{ error: new TypeError("offline") }, { body: "<html>maintenance</html>" }]) {
            const later = setup(() => reply, { storage: first.storage, now: START + 10 * DAY });
            const r = await later.svc.get("2330");
            assert.equal(later.calls.length, 1);
            assert.equal(r.data?.weeks.length, 1);
            assert.deepEqual(r.meta, { fetchedAt: START, stale: true });
        }
    });

    test("逾時 → TimeoutError；沒有 Cache Storage 時以記憶體運作", async () => {
        const slow = setup(() => ({ body: CSV, delayMs: 500 }), { timeoutMs: 10 });
        await assert.rejects(slow.svc.get("2330"), TimeoutError);
        const memory = setup(() => ({ body: CSV }), { caches: null });
        await memory.svc.get("2330");
        assert.equal((await memory.svc.get("2330")).data?.weeks.length, 1);
        assert.equal(memory.calls.length, 1);
    });

    test("讀取歷史卡住時不會永遠等待，也不影響下載", async () => {
        const stuck = { open: () => new Promise<Cache>(() => undefined) } as unknown as CacheStorage;
        const { svc } = setup(() => ({ body: CSV }), { caches: stuck });
        assert.equal((await svc.get("2330")).data?.weeks.length, 1);
    });
});
