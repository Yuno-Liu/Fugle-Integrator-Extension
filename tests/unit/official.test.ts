/**
 * core/official.ts：以 2026-12-23 擷取的真實回應驗證（已裁剪列數；重大訊息的說明只保留前段）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { PayloadError } from "../../src/core/esun";
import { aggregateHolders, parseAnnouncements, parseRocDate, parseRocRange, parseTpexAttention, parseTpexDisposals, parseTwseAttention, parseTwseDisposals, pickDisposal } from "../../src/core/official";
import { fixture, fixtureText } from "../helpers/fixtures";

const TODAY = "2026-12-23";

describe("民國日期", () => {
    const cases: Array<[unknown, string | null]> = [
        ["115/12/18", "2026-12-18"],
        ["115.12.22", "2026-12-22"],
        ["1151222", "2026-12-22"],
        ["115年1月2日", "2026-01-02"],
        ["99/01/05", "2010-01-05"],
        ["115/02/30", null],
        ["1151301", null],
        ["20261222", null],
        ["", null],
        [undefined, null],
    ];
    for (const [input, expected] of cases) test(`${String(input)} → ${expected}`, () => assert.equal(parseRocDate(input), expected));

    test("區間：上市與上櫃的分隔符號不同；缺一邊或前後顛倒為 null", () => {
        assert.deepEqual(parseRocRange("115/12/18～115/12/24"), { start: "2026-12-18", end: "2026-12-24" });
        assert.deepEqual(parseRocRange("1151223~1151230"), { start: "2026-12-23", end: "2026-12-30" });
        for (const bad of ["115/12/18", "115/12/24～115/12/18", "～", null]) assert.equal(parseRocRange(bad), null);
    });
});

describe("處置股票", () => {
    test("上市：期間、原因與撮合頻率", () => {
        const index = parseTwseDisposals(fixture("twse-disposal.json"));
        assert.deepEqual(pickDisposal(index.get("6614") ?? [], TODAY), { start: "2026-12-21", end: "2026-12-30", reason: "連續三次及當日沖銷標準", measure: "第一次處置（約每二分鐘撮合一次）" });
        assert.equal(index.get("3593")?.[0]?.measure, "人工管制撮合（約每四十五分鐘撮合一次）");
        assert.equal(index.get("2466")?.length, 3, "同一檔多次處置全部保留");
        assert.equal(pickDisposal(index.get("2466") ?? [], TODAY), null, "都已結束");
        assert.equal(pickDisposal(index.get("911868") ?? [], TODAY)?.end, TODAY, "最後一天仍在處置中");
    });

    test("上櫃：可轉債代號以股票代號開頭，不可誤認", () => {
        const index = parseTpexDisposals(fixture("tpex-disposal.json"));
        assert.deepEqual([...index.keys()].sort(), ["4198", "6241", "6274", "62746"]);
        assert.notDeepEqual(index.get("6274"), index.get("62746"));
        assert.equal(index.get("627"), undefined);
        assert.deepEqual(pickDisposal(index.get("6241") ?? [], TODAY), { start: "2026-12-23", end: "2026-12-30", reason: "連續3個營業日", measure: "約每2分鐘撮合一次" }, "期間重疊時取結束日最晚者");
    });

    test("pickDisposal：生效中優先於即將開始；沒有生效中時取最近即將開始者", () => {
        const d = (start: string, end: string) => ({ start, end, reason: "", measure: "" });
        assert.equal(pickDisposal([d("2026-12-25", "2026-12-31"), d("2026-12-20", "2026-12-24")], TODAY)?.start, "2026-12-20");
        assert.equal(pickDisposal([d("2026-12-28", "2026-12-31"), d("2026-12-24", "2026-12-30")], TODAY)?.start, "2026-12-24");
        assert.equal(pickDisposal([], TODAY), null);
    });

    test("空清單 → 空索引；格式改變 → PayloadError（不可當成沒有處置）", () => {
        assert.equal(parseTwseDisposals({ stat: "OK", fields: ["證券代號"], data: [] }).size, 0);
        assert.equal(parseTwseDisposals({ stat: "很抱歉，沒有符合條件的資料!" }).size, 0);
        assert.equal(parseTpexDisposals([]).size, 0);
        for (const bad of [null, "<html>", {}, { stat: "查詢過於頻繁" }, { stat: "OK" }, { stat: "OK", fields: ["代號"], data: [["2330"]] }, { stat: "OK", fields: ["證券代號", "處置起迄時間"], data: [["2330", "unknown"]] }]) {
            assert.throws(() => parseTwseDisposals(bad), PayloadError, JSON.stringify(bad));
        }
        for (const bad of [null, {}, [{ Code: "2330" }]]) assert.throws(() => parseTpexDisposals(bad), PayloadError);
    });
});

describe("注意股票", () => {
    test("上市：只保留最近一個公告日；權證不會對應到股票", () => {
        const index = parseTwseAttention(fixture("twse-attention.json"));
        assert.ok([...index.values()].every((a) => a.date === "2026-12-22"));
        assert.match(index.get("7765")?.reason ?? "", /^最近六個營業日累積收盤價漲幅達30\.68%/);
        assert.ok(index.has("033969"));
        assert.equal(index.get("0339"), undefined);
    });

    test("上櫃：前一日才列入的不算", () => {
        const index = parseTpexAttention(fixture("tpex-attention.json"));
        assert.equal(index.get("3259")?.date, "2026-12-22");
        const previousOnly = fixture<Array<{ Date: string; SecuritiesCompanyCode: string }>>("tpex-attention.json").find((r) => r.Date === "1151221" && !index.has(r.SecuritiesCompanyCode));
        assert.ok(previousOnly, "固定檔包含只在前一日列入的證券");
    });

    test("空清單 → 空索引；格式不符 → PayloadError", () => {
        assert.equal(parseTwseAttention({ stat: "OK", data: [] }).size, 0);
        assert.equal(parseTpexAttention([]).size, 0);
        assert.throws(() => parseTpexAttention([{ Date: "x", SecuritiesCompanyCode: "1" }]), PayloadError);
    });
});

describe("重大訊息", () => {
    test("上市：欄名尾端有空白、時間省略開頭的 0、主旨的硬換行接回", () => {
        assert.ok("主旨 " in (fixture<object[]>("twse-announcements.json")[0] ?? {}), "真實欄名帶有空白");
        const index = parseAnnouncements(fixture("twse-announcements.json"));
        const a = index.get("2882")?.[0];
        assert.equal(a?.date, "2026-12-21");
        assert.equal(a?.time, "06:50");
        assert.match(a?.detail ?? "", /^1\.事實發生日:115\/12\/20\n2\./);
        assert.equal(index.get("6214")?.[0]?.subject, "公告本公司董事因轉讓持股超過選任時所持有之公司股份數額二分之一當然解任");
    });

    test("上櫃：代號欄位為 SecuritiesCompanyCode，CRLF 轉為 LF", () => {
        const a = parseAnnouncements(fixture("tpex-announcements.json")).get("3489")?.[0];
        assert.equal(a?.subject, "公告本公司名稱由「森寶開發股份有限公司」更名為「長耀地產投資股份有限公司」，公告期間：115年11月4日至116年2月3日");
        assert.ok(!a?.detail.includes("\r"));
    });

    test("同一公司多則時新到舊排序；英文換行補空白", () => {
        const row = (time: string, subject: string) => ({ 發言日期: "1151221", 發言時間: time, 公司代號: "1", "主旨 ": subject, 說明: "" });
        const list = parseAnnouncements([row("80000", "Foo\r\nBar"), row("173855", "B")]).get("1");
        assert.deepEqual(
            list?.map((a) => [a.time, a.subject]),
            [
                ["17:38", "B"],
                ["08:00", "Foo Bar"],
            ]
        );
    });

    test("數字實體還原成文字；無效字碼保留原文", () => {
        const row = { 發言日期: "1151221", 發言時間: "80000", 公司代號: "6121", "主旨 ": "重&#24198;市&#x5340;", 說明: "&#55296;&#1114112;&#7;&amp;" };
        const a = parseAnnouncements([row]).get("6121")?.[0];
        assert.equal(a?.subject, "重庆市區");
        assert.equal(a?.detail, "&#55296;&#1114112;&#7;&amp;");
    });

    test("空清單與格式不符", () => {
        assert.equal(parseAnnouncements([]).size, 0);
        assert.throws(() => parseAnnouncements([{ a: 1 }]), PayloadError);
        assert.throws(() => parseAnnouncements({}), PayloadError);
    });
});

describe("aggregateHolders", () => {
    test("2330：各級距加總與官方比例一致，第 16、17 級不計入", () => {
        const { date, stocks } = aggregateHolders(fixtureText("tdcc-20261218.csv"));
        assert.equal(date, "2026-12-18");
        assert.deepEqual([...stocks.keys()].sort(), ["00918", "2330", "2471", "6488"], "代號已去除補位空白");
        // 官方：第 15 級 84.08%；第 12～15 級 1.09 + 0.89 + 0.75 + 84.08；第 1～8 級約 9.47（官方逐級捨去）
        assert.deepEqual(stocks.get("2330"), { holders: 3_397_562, over1000Count: 1467, over1000Pct: 84.08, over400Pct: 86.82, retailPct: 9.51 });
    });

    test("沒有合計列（內容被截斷）的證券略過；全部不可用、欄位或日期不符 → PayloadError", () => {
        const header = "資料日期,證券代號,持股分級,人數,股數,占集保庫存數比例%\n";
        assert.deepEqual([...aggregateHolders(`${header}20261218,1111  ,1,1,10,100.00\n20261218,1111  ,17,1,10,100.00\n20261218,2222  ,1,1,10,1.00`).stocks.keys()], ["1111"]);
        for (const bad of ["", "<html>", header, `${header}20261218,2222,1,1,10,1.00`, `${header}bad,1111,17,1,10,100.00`]) assert.throws(() => aggregateHolders(bad), PayloadError);
    });
});
