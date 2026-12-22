/**
 * scripts/update-stock-data.mjs 的純邏輯：解析、重試、合併與安全檢查。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
    OFFICIAL_LISTS,
    SourceBlocked,
    UpdateAborted,
    assertPlausible,
    buildDatabase,
    createPacer,
    esunRows,
    mapLimit,
    mergeOfficial,
    parseBasic,
    parseFunds,
    parseNames,
    parseOfficialList,
    renderSummary,
    requestJson,
    serialize,
    tooManyFailures,
    type EsunStock,
    type OfficialStock,
    type UpdateReport,
} from "../../scripts/lib/stock-data";
import { StockIndex, isStockDatabase } from "../../src/core/stockIndex";
import type { StockDatabase } from "../../src/shared/types";
import { fixture } from "../helpers/fixtures";

const NOW = new Date("2026-12-26T00:00:00.000Z");
const esun = (rows: unknown[], extra: object = {}) => ({ ResultSet: { StatusCode: 0, DataLength: rows.length, Result: rows, ...extra } });
const official = (code: string, name: string, extra: Partial<OfficialStock> = {}): OfficialStock => ({ code, name, capital: 0, chairman: "", president: "", listedDate: "", ...extra });
const stock = (categories: Partial<EsunStock["categories"]> = {}, basic: Partial<EsunStock["basic"]> | null = {}): EsunStock => ({
    basic: basic && { capital: 1, chairman: "董", president: "總", revenue: "營", listedDate: "2020/01/01", factory: "廠", ...basic },
    categories: { 產業: [], 概念: [], 集團: [], ...categories },
});

const OLD: StockDatabase = {
    basicInfo: [
        { 股票代碼: "2330", 股票名稱: "台積電", 董事長: "舊董", 總經理: "舊總", 股本_億元: 2593, 營收: "晶圓", 上市日期: "1994/09/05", 工廠: "新竹" },
        { 股票代碼: "1101", 股票名稱: "台泥", 董事長: "張", 總經理: "程", 股本_億元: 752, 營收: "水泥", 上市日期: "1962/02/09", 工廠: "" },
    ],
    categories: [
        { 股票代碼: "2330", 分類名稱: "IC製造", 分類類型: "產業" },
        { 股票代碼: "2330", 分類名稱: "台積電集團", 分類類型: "集團" },
        { 股票代碼: "1101", 分類名稱: "水泥", 分類類型: "產業" },
    ],
    funds: [{ 代碼: "0050", 名稱: "元大台灣50" }],
};

describe("官方公司清單", () => {
    /** 產生達到最低筆數的清單，再放入要檢查的列 */
    const padded = (market: keyof typeof OFFICIAL_LISTS, rows: unknown[]) => [...rows, ...Array.from({ length: OFFICIAL_LISTS[market].min }, (_, i) => ({ 公司代號: String(1000 + i), 公司簡稱: `公司${i}` }))];

    test("上市欄位：去除空白、元轉億元、日期格式；排除 DR 等非 4 碼代號", () => {
        const rows = [
            { 公司代號: "9001", 公司簡稱: " 台泥　", 董事長: "張安平", 總經理: "程耀輝", 上市日期: "19620209", 實收資本額: "77231817420" },
            { 公司代號: "910322", 公司簡稱: "康師傅-DR" },
        ];
        const list = parseOfficialList(padded("twse", rows), "twse");
        assert.deepEqual(list[0], { code: "9001", name: "台泥", capital: 772.32, chairman: "張安平", president: "程耀輝", listedDate: "1962/02/09" });
        assert.ok(!list.some((s) => s.code === "910322"));
    });

    test("上櫃欄位名稱不同；資本額與日期無效時留空", () => {
        const row = { SecuritiesCompanyCode: "9002", CompanyAbbreviation: "茂生農經", Chairman: "吳", GeneralManager: "清", DateOfListing: "－", "Paidin.Capital.NTDollars": "" };
        assert.deepEqual(parseOfficialList(padded("tpex", [row]), "tpex")[0], { code: "9002", name: "茂生農經", capital: 0, chairman: "吳", president: "清", listedDate: "" });
    });

    test("不是陣列、筆數過少、缺少簡稱 → 拋錯", () => {
        assert.throws(() => parseOfficialList({ error: "x" }, "twse"), /不是陣列/);
        assert.throws(() => parseOfficialList([], "emerging"), /只有 0 檔/);
        assert.throws(() => parseOfficialList(padded("twse", [{ 公司代號: "9001" }]), "twse"), /9001 沒有簡稱/);
    });

    test("合併時代碼重複以前面的市場為準，並由大到小排序", () => {
        const merged = mergeOfficial([[official("1101", "上市")], [official("9999", "乙"), official("1101", "上櫃")], [official("2330", "丙")]]);
        assert.deepEqual(merged.map((s) => s.code + s.name), ["9999乙", "2330丙", "1101上市"]);
    });
});

describe("玉山回應", () => {
    test("真實回應：基本資料與分類", () => {
        assert.deepEqual(parseBasic(esunRows(fixture("basic-9962.json"))), {
            capital: 9.02,
            chairman: "劉憲同",
            president: "張睿芯",
            revenue: "不銹鋼板100.00% (2025年)",
            listedDate: "2006/07/10",
            factory: "高雄永安",
        });
        assert.ok(parseNames(esunRows(fixture("concept-2330.json"))).length > 0);
    });

    test("空陣列是「沒有資料」，不是錯誤", () => {
        assert.deepEqual(parseNames(esunRows(esun([]))), []);
        assert.equal(parseBasic(esunRows(esun([]))), null);
    });

    for (const [title, json] of [
        ["null", null],
        ["缺少 ResultSet", {}],
        ["StatusCode 不是 0", esun([], { StatusCode: 1 })],
        ["缺少 Result", { ResultSet: { StatusCode: 0 } }],
        ["Result 含有非物件", esun([null])],
        ["筆數與 DataLength 不符", esun([], { DataLength: 5 })],
    ] as Array<[string, unknown]>) {
        test(`${title} → 拋錯，不可當成沒有分類`, () => assert.throws(() => esunRows(json)));
    }

    test("分類名稱去重；缺少名稱 → 拋錯", () => {
        assert.deepEqual(parseNames([{ V2: "水泥 " }, { V2: "水泥" }, { V2: "電力" }]), ["水泥", "電力"]);
        assert.throws(() => parseNames([{ V1: "C1" }]), /缺少名稱/);
    });

    test("基金只取 AP 開頭的代碼，兩份清單合併去重", () => {
        const funds = parseFunds([[{ V2: "AP0050", V3: "元大台灣50" }, { V2: "AS2330", V3: "台積電" }, { V2: "AP00981A", V3: " 主動統一 " }], [{ V2: "AP0050", V3: "重複" }, { V2: "AP00632R" }]]);
        assert.deepEqual(funds, [{ 代碼: "00981A", 名稱: "主動統一" }, { 代碼: "0050", 名稱: "元大台灣50" }]);
    });
});

describe("requestJson", () => {
    function deps(replies: Array<Response | Error>) {
        const waits: number[] = [];
        let calls = 0;
        return {
            waits,
            count: () => calls,
            fetch: async () => {
                const reply = replies[calls++];
                if (!reply || reply instanceof Error) throw reply ?? new Error("沒有更多回應");
                return reply;
            },
            sleep: async (ms: number) => void waits.push(ms),
            random: () => 0,
        };
    }
    const ok = () => new Response('{"a":1}');

    test("網路錯誤、HTTP 500 後成功，等待時間遞增", async () => {
        const d = deps([new TypeError("offline"), new Response("", { status: 500 }), ok()]);
        assert.deepEqual(await requestJson("https://x.test/", (j) => j, d), { a: 1 });
        assert.deepEqual(d.waits, [2_000, 6_000]);
    });

    test("回應不是 JSON 或 parse 拋錯也會重試，用完次數後拋出最後的錯誤", async () => {
        const d = deps([new Response("<html>維護中</html>"), ok(), ok()]);
        await assert.rejects(
            requestJson("https://x.test/", () => { throw new Error("格式錯誤"); }, d),
            /格式錯誤/
        );
        assert.equal(d.count(), 3);
    });

    for (const [title, reply] of [
        ["玉山防火牆的 HTTP 200 阻擋頁", () => new Response("\n<!DOCTYPE html><html><head><title>Block...</title></head></html>")],
        ["HTTP 403", () => new Response("", { status: 403 })],
        ["HTTP 429", () => new Response("", { status: 429 })],
    ] as Array<[string, () => Response]>) {
        test(`${title} → 立即停止，不重試`, async () => {
            const d = deps([reply(), ok()]);
            await assert.rejects(requestJson("https://x.test/", (j) => j, d), SourceBlocked);
            assert.equal(d.count(), 1);
        });
    }

    test("每次請求（含重試）前都會等待速率限制", async () => {
        let paced = 0;
        await requestJson("https://x.test/", (j) => j, { ...deps([new TypeError("x"), ok()]), pace: async () => void paced++ });
        assert.equal(paced, 2);
    });
});

describe("流量控制", () => {
    test("createPacer：同時要求時依序間隔，閒置後不累積額度", async () => {
        let now = 1_000;
        const waits: number[] = [];
        const pace = createPacer(200, { now: () => now, sleep: async (ms) => void waits.push(ms) });
        await Promise.all([pace(), pace(), pace()]);
        assert.deepEqual(waits, [200, 400]);
        now += 10_000;
        await Promise.all([pace(), pace()]);
        assert.deepEqual(waits, [200, 400, 200]);
    });

    test("mapLimit：不超過同時上限，且全部處理", async () => {
        let active = 0;
        let peak = 0;
        const seen: number[] = [];
        await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
            peak = Math.max(peak, ++active);
            await new Promise((done) => setTimeout(done, 1));
            active--;
            seen.push(n);
        });
        assert.equal(peak, 3);
        assert.deepEqual(seen.sort(), [1, 2, 3, 4, 5, 6, 7]);
    });

    test("mapLimit：拋錯後不再派發新的工作", async () => {
        const seen: number[] = [];
        await assert.rejects(mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
            seen.push(n);
            if (n === 2) throw new Error("停止");
            await new Promise((done) => setTimeout(done, 5));
        }), /停止/);
        await new Promise((done) => setTimeout(done, 20));
        assert.deepEqual(seen, [1, 2]);
    });
});

describe("buildDatabase", () => {
    const LISTED = [official("1101", "台泥"), official("2330", "台積電")];

    test("保留既有的鍵順序與排序，分類依產業、概念、集團輸出", () => {
        const fetched = new Map([["1101", stock({ 集團: ["和信集團"], 產業: ["水泥", "電力"], 概念: ["資產股"] })], ["2330", stock()]]);
        const { db } = buildDatabase({ old: OLD, official: LISTED, fetched, funds: [{ 代碼: "0050", 名稱: "元大台灣50" }], now: NOW });
        assert.deepEqual(Object.keys(db), ["generatedAt", "categoriesAt", "basicInfo", "categories", "funds"]);
        assert.equal(db.generatedAt, NOW.toISOString());
        assert.deepEqual(db.basicInfo.map((s) => s.股票代碼), ["2330", "1101"]);
        assert.deepEqual(Object.keys(db.basicInfo[0] ?? {}), Object.keys(OLD.basicInfo[0] ?? {}));
        assert.deepEqual(db.categories.map((c) => c.分類名稱), ["水泥", "電力", "資產股", "和信集團"]);
        assert.deepEqual(Object.keys(db.categories[0] ?? {}), ["股票代碼", "分類名稱", "分類類型"]);
        assert.ok(isStockDatabase(db));
    });

    test("下載失敗的個股完整保留舊資料，新個股則先不加入", () => {
        const { db, report } = buildDatabase({ old: OLD, official: [...LISTED, official("7867", "特力屋")], fetched: new Map([["1101", stock({ 產業: ["水泥"] })]]), funds: null, now: NOW });
        assert.deepEqual(db.basicInfo[0], OLD.basicInfo[0]);
        assert.deepEqual(db.categories.filter((c) => c.股票代碼 === "2330"), OLD.categories.filter((c) => c.股票代碼 === "2330"));
        assert.ok(!db.basicInfo.some((s) => s.股票代碼 === "7867"));
        assert.deepEqual(report.failed, ["7867 特力屋", "2330 台積電"]);
        assert.deepEqual(report.added, []);
    });

    test("只更新官方清單：新個股立即加入、名稱與股本更新，分類與其他欄位沿用舊資料", () => {
        const listed = [official("7867", "特力屋", { capital: 5 }), official("2330", "台積", { capital: 2600 })];
        const { db, report } = buildDatabase({ old: OLD, official: listed, fetched: new Map(), funds: null, now: NOW, officialOnly: true });
        assert.deepEqual(report.failed, []);
        assert.deepEqual(report.added, ["7867 特力屋"]);
        assert.deepEqual(report.removed, ["1101 台泥"]);
        assert.deepEqual(report.renamed, ["2330 台積電 → 台積"]);
        const old = OLD.basicInfo.find((s) => s.股票代碼 === "2330");
        assert.deepEqual(db.basicInfo.find((s) => s.股票代碼 === "2330"), { ...old, 股票名稱: "台積", 股本_億元: 2600 });
        assert.equal(db.basicInfo.find((s) => s.股票代碼 === "7867")?.股本_億元, 5);
        assert.deepEqual(db.categories, OLD.categories.filter((c) => c.股票代碼 === "2330"));
        // 分類沒有更新：不可標示新的日期，但要保留先前記錄的日期
        assert.equal(db.generatedAt, NOW.toISOString());
        assert.equal(db.categoriesAt, undefined);
        const again = buildDatabase({ old: { ...OLD, categoriesAt: "2026-12-01T00:00:00.000Z" }, official: listed, fetched: new Map(), funds: null, now: NOW, officialOnly: true });
        assert.equal(again.db.categoriesAt, "2026-12-01T00:00:00.000Z");
    });

    test("新增、移除、更名", () => {
        const fetched = new Map([["7867", stock({ 產業: ["居家"] })], ["2330", stock({ 產業: ["IC製造"] })]]);
        const { db, report } = buildDatabase({ old: OLD, official: [official("7867", "特力屋"), official("2330", "台積")], fetched, funds: OLD.funds ?? null, now: NOW });
        assert.deepEqual(report.added, ["7867 特力屋"]);
        assert.deepEqual(report.removed, ["1101 台泥"]);
        assert.deepEqual(report.renamed, ["2330 台積電 → 台積"]);
        assert.ok(!db.categories.some((c) => c.股票代碼 === "1101"));
        assert.deepEqual(report.stocks, { before: 2, after: 2 });
    });

    test("玉山沒有基本資料：既有個股沿用舊值，新個股使用官方資料", () => {
        const extra = { capital: 10.2, chairman: "陳", president: "昶", listedDate: "2012/11/26" };
        const fetched = new Map([["1260", stock({}, null)], ["2330", stock({}, null)]]);
        const { db } = buildDatabase({ old: OLD, official: [official("2330", "台積電"), official("1260", "富味鄉", extra)], fetched, funds: null, now: NOW });
        assert.deepEqual(db.basicInfo[0], OLD.basicInfo[0]);
        assert.deepEqual(db.basicInfo[1], { 股票代碼: "1260", 股票名稱: "富味鄉", 董事長: "陳", 總經理: "昶", 股本_億元: 10.2, 營收: "", 上市日期: "2012/11/26", 工廠: "" });
    });

    test("玉山有資料列時以玉山為準：空白的工廠與總經理維持空白，空白的股本改用官方資料", () => {
        const { db } = buildDatabase({ old: OLD, official: [official("2330", "台積電", { capital: 2593.3, president: "N/A" })], fetched: new Map([["2330", stock({}, { capital: 0, factory: "", president: "" })]]), funds: null, now: NOW });
        assert.equal(db.basicInfo[0]?.工廠, "");
        assert.equal(db.basicInfo[0]?.總經理, "");
        assert.equal(db.basicInfo[0]?.股本_億元, 2593.3);
    });

    test("基金清單失敗或大幅減少 → 沿用舊清單；首次沒有清單時為空陣列", () => {
        const many = Array.from({ length: 10 }, (_, i) => ({ 代碼: `00${i}00`, 名稱: `基金${i}` }));
        const build = (old: StockDatabase, funds: StockDatabase["funds"] | null) => buildDatabase({ old, official: LISTED, fetched: new Map(), funds: funds ?? null, now: NOW });
        assert.equal(build({ ...OLD, funds: many }, null).db.funds, many);
        assert.equal(build({ ...OLD, funds: many }, many.slice(0, 8)).report.funds.kept, true);
        assert.equal(build({ ...OLD, funds: many }, many.slice(0, 9)).db.funds?.length, 9);
        const { funds: _unused, ...withoutFunds } = OLD;
        assert.deepEqual(build(withoutFunds, null).db.funds, []);
    });

    test("內容相同時 changed 為 false（只有 generatedAt 不同）", () => {
        const { db } = buildDatabase({ old: OLD, official: LISTED, fetched: new Map(), funds: null, now: new Date(0) });
        assert.equal(buildDatabase({ old: db, official: LISTED, fetched: new Map(), funds: null, now: NOW }).report.changed, false);
        const again = buildDatabase({ old: db, official: LISTED, fetched: new Map([["1101", stock()]]), funds: null, now: NOW });
        assert.equal(again.report.changed, true);
    });
});

describe("安全檢查", () => {
    const report = (over: Partial<UpdateReport> = {}): UpdateReport => ({
        stocks: { before: 2000, after: 2000 },
        categories: [{ label: "分類合計", before: 10_000, after: 10_000 }, { label: "集團", before: 400, after: 400 }],
        funds: { before: 1, after: 1, kept: false },
        added: [],
        removed: [],
        renamed: [],
        failed: [],
        changed: true,
        ...over,
    });
    const failed = (n: number) => Array.from({ length: n }, (_, i) => String(i));

    test("剛好在上限內 → 通過", () => {
        assert.doesNotThrow(() => assertPlausible(report({ stocks: { before: 2000, after: 1900 }, categories: [{ label: "分類合計", before: 10_000, after: 9_000 }], failed: failed(40) }), 2000));
        assert.equal(tooManyFailures(40, 2000), false);
        assert.equal(tooManyFailures(41, 2000), true);
    });

    for (const [title, over, message] of [
        ["超過 2% 下載失敗", { failed: failed(41) }, /41\/2000 檔下載失敗/],
        ["個股減少超過 5%", { stocks: { before: 2000, after: 1899 } }, /個股由 2000 減為 1899/],
        ["分類合計減少超過 10%", { categories: [{ label: "分類合計", before: 10_000, after: 8_999 }] }, /分類合計由/],
        ["單一類型消失（合計只少 4%）", { categories: [{ label: "分類合計", before: 10_000, after: 9_600 }, { label: "集團", before: 400, after: 0 }] }, /集團由 400 減為 0/],
    ] as Array<[string, Partial<UpdateReport>, RegExp]>) {
        test(`${title} → 放棄更新`, () => {
            assert.throws(() => assertPlausible(report(over), 2000), (error: unknown) => error instanceof UpdateAborted && message.test(error.message));
        });
    }

    test("只更新官方清單時單次最多移除 20 檔：分類之後無法自動補回；完整更新不受此限", () => {
        const removed = (n: number) => report({ stocks: { before: 2000, after: 2000 - n }, removed: failed(n) });
        assert.doesNotThrow(() => assertPlausible(removed(20), 2000, { officialOnly: true }));
        assert.throws(() => assertPlausible(removed(21), 2000, { officialOnly: true }), (error: unknown) => error instanceof UpdateAborted && /有 21 檔不在官方清單中/.test(error.message));
        assert.doesNotThrow(() => assertPlausible(removed(21), 2000));
    });

    test("腳本以預設模式檢查，且試抓（--limit）不檢查", () => {
        const script = readFileSync("scripts/update-stock-data.mjs", "utf8");
        assert.match(script, /if \(limit === null\) lib\.assertPlausible\(report, official\.length, \{ officialOnly: !full \}\);/);
    });

    test("摘要列出變動並跳脫 Markdown 字元", () => {
        const summary = renderSummary(report({ added: ["2245 詠勝昌*"], failed: ["1101 台泥"], funds: { before: 1, after: 1, kept: true } }), ["耗時 1 秒"]);
        assert.match(summary, /新增（1）：2245 詠勝昌\\\*/);
        assert.match(summary, /下載失敗，沿用舊資料（1）：1101 台泥/);
        assert.match(summary, /沿用舊清單/);
        assert.match(summary, /耗時 1 秒/);
        assert.doesNotMatch(summary, /移除/);
    });
});

describe("輸出與執行", () => {
    test("serialize 可使用 CRLF，內容不變，結尾沒有換行", () => {
        const crlf = serialize(OLD, "\r\n");
        assert.equal(crlf.replaceAll("\r\n", "\n"), serialize(OLD));
        assert.ok(crlf.startsWith('{\r\n  "basicInfo": [\r\n    {\r\n      "股票代碼": "2330"'));
        assert.ok(crlf.endsWith("}"));
        assert.deepEqual(JSON.parse(crlf), OLD);
    });

    test("更新結果可直接建立索引，且能搜尋到基金", () => {
        const { db } = buildDatabase({ old: OLD, official: [official("2330", "台積電")], fetched: new Map(), funds: null, now: NOW });
        const index = new StockIndex(JSON.parse(serialize(db)) as StockDatabase);
        assert.equal(index.search("0050", 5, 5).stocks[0]?.name, "元大台灣50");
    });

    // 腳本由 Node 直接匯入 .ts（不經過 esbuild），因此必須實際啟動一次才能發現無法移除的語法或匯入錯誤
    const run = (...args: string[]) => spawnSync(process.execPath, ["scripts/update-stock-data.mjs", ...args], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });

    test("腳本可由 Node 直接啟動", () => {
        const result = run("--help");
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /--limit/);
    });

    test("參數錯誤時在送出任何請求前結束", () => {
        for (const args of [["--limit", "0"], ["--limit", "abc"], ["--interval", "-1"], ["--interval", "x"], ["--limit", "5", "--out", "stock-data.json"], ["--unknown"]]) {
            const result = run(...args);
            assert.equal(result.status, 1, args.join(" "));
            assert.doesNotMatch(result.stdout, /官方清單/);
        }
    });
});
