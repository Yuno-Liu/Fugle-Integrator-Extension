/** 匯出純文字與 CSV：日期、來源、未載入項目、跳脫與公式注入。 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { buildDatasets } from "../helpers/datasets";
import { buildCsv, buildSummaryText, csvCell } from "../../src/core/exportText";
import type { ExportInput } from "../../src/core/exportText";
import { DATASET_NAMES } from "../../src/shared/messages";

// 台北時間 2026/12/24 01:30
const input = (patch: Partial<ExportInput> = {}): ExportInput => ({ stockId: "2330", name: "台積電", market: "上市", price: 1045, now: new Date("2026-12-23T17:30:00Z"), data: buildDatasets(), ...patch });

/** 依 RFC 4180 解析，確認輸出能被正確讀回 */
function parseCsv(csv: string): string[][] {
    const rows: string[][] = [[""]];
    let quoted = false;
    for (let i = 0; i < csv.length; i++) {
        const ch = csv[i] as string;
        const row = rows.at(-1) as string[];
        if (quoted) {
            if (ch !== '"') row[row.length - 1] += ch;
            else if (csv[i + 1] === '"') row[row.length - 1] += csv[++i];
            else quoted = false;
        } else if (ch === '"') quoted = true;
        else if (ch === ",") row.push("");
        else if (ch === "\r" && csv[i + 1] === "\n") {
            i++;
            rows.push([""]);
        } else row[row.length - 1] += ch;
    }
    assert.equal(quoted, false, "引號成對");
    assert.deepEqual(rows.pop(), [""], "以 CRLF 結尾");
    return rows;
}

describe("csvCell", () => {
    const cases: Array<[string | number | null | undefined, string]> = [
        [null, ""],
        [undefined, ""],
        [NaN, ""],
        [-1.5, "-1.5"],
        [0.1 + 0.2, "0.3"],
        [330_980_000_000, "330980000000"],
        ["-3.2", "-3.2"],
        ["+5", "+5"],
        ["=1+1", "'=1+1"],
        ["+cmd|x", "'+cmd|x"],
        ["-2+3", "'-2+3"],
        ["@SUM(A1)", "'@SUM(A1)"],
        [" =1", "' =1"],
        ["\t=1", "'\t=1"],
        ["＝1", "'＝1"],
        ['a"b', '"a""b"'],
        ["a,b", '"a,b"'],
        ["a\nb", '"a\nb"'],
        ['=HYPERLINK("x","y")', `"'=HYPERLINK(""x"",""y"")"`],
        ["台積電", "台積電"],
        ["a=b", "a=b"],
    ];
    for (const [value, expected] of cases) test(JSON.stringify(value) ?? "undefined", () => assert.equal(csvCell(value), expected));
});

describe("buildCsv", () => {
    test("BOM、CRLF、每列欄數一致；數值帶日期與來源", () => {
        const csv = buildCsv(input());
        assert.equal(csv.charCodeAt(0), 0xfeff);
        const rows = parseCsv(csv.slice(1));
        assert.ok(rows.every((r) => r.length === 6));
        assert.deepEqual(rows[0], ["類別", "項目", "數值", "單位", "資料日期 / 期間", "來源"]);
        const find = (section: string, item: string, date?: string): string[] | undefined => rows.find((r) => r[0] === section && r[1] === item && (date === undefined || r[4] === date));
        assert.equal(find("匯出資訊", "匯出時間（台北）")?.[2], "2026/12/24 01:30");
        assert.deepEqual(find("月營收", "營收", "2026/10"), ["月營收", "營收", "367470000000", "元", "2026/10", "FinMind"]);
        assert.deepEqual(find("月營收", "月增率", "2026/09")?.slice(2, 4), ["", "%"]);
        assert.deepEqual(find("單季財報", "EPS"), ["單季財報", "EPS", "15.36", "元", "2026Q2", "FinMind"]);
        assert.deepEqual(find("融資融券", "融資增減"), ["融資融券", "融資增減", "-300", "張", "2026/11/04", "FinMind"]);
        assert.match(find("財務指標", "本益比")?.[4] ?? "", /^\d{4}\/\d{2}\/\d{2}$/);
        assert.match(find("財務指標", "單季 EPS")?.[4] ?? "", /^\d{4}Q[1-4]$/);
        // valuation / holders 為 null：已載入但來源沒有資料
        assert.equal(find("估值歷史區間", "狀態")?.[2], "來源沒有資料");
        assert.equal(find("股權分散", "狀態")?.[2], "來源沒有資料");
        assert.equal(rows.some((r) => r[0] === "資料狀態"), false, "全部載入時沒有未載入項目");
        assert.doesNotMatch(csv, /undefined|NaN|\[object/);
    });

    test("外部文字中的公式、引號與換行可安全讀回", () => {
        const data = buildDatasets();
        data.announcements = [{ date: "2026-12-22", time: "17:01", subject: '=cmd|"/c calc"!A1', detail: "第一行,\r\n第二行" }];
        const rows = parseCsv(buildCsv(input({ name: "=惡意", data })).slice(1));
        assert.equal(rows.find((r) => r[1] === "主旨")?.[2], `'=cmd|"/c calc"!A1`);
        assert.equal(rows.find((r) => r[1] === "說明")?.[2], "第一行,\r\n第二行");
        assert.equal(rows.find((r) => r[1] === "股票")?.[2]?.startsWith("'="), true);
    });
});

describe("股利的日期", () => {
    test("不適用的日期不寫成「未公告」；來源有日期時一律保留", () => {
        const data = buildDatasets();
        const none = { exDate: null, exRightDate: null, payDate: null };
        data.dividends = [
            { ...none, period: "2026Q1", cash: 5, stock: 0, exDate: "2026-09-16" },
            { ...none, period: "2025", cash: 0, stock: 1 },
            { ...none, period: "2024", cash: 0, stock: 0, exRightDate: "2024-08-01" },
        ];
        const rows = parseCsv(buildCsv(input({ data })).slice(1)).filter((r) => r[0] === "股利" && /日$/.test(r[1] ?? ""));
        assert.deepEqual(
            rows.map((r) => [r[4], r[1], r[2]]),
            [["2026Q1", "除息日", "2026/09/16"], ["2026Q1", "現金股利發放日", "未公告"], ["2025", "除權日", "未公告"], ["2024", "除權日", "2024/08/01"]]
        );
    });
});

describe("buildSummaryText", () => {
    test("包含標題、台北時間、各區塊來源與日期", () => {
        const text = buildSummaryText(input());
        assert.match(text, /^台積電（2330） 上市\n股價：1,045\.00/);
        assert.match(text, /匯出時間：2026\/12\/24 01:30（台北時間）/);
        assert.match(text, /【財務指標】來源 玉山證券\n本益比：[\d.]+（\d{4}\/\d{2}\/\d{2}）/);
        assert.match(text, /2026\/10 營收 3,674\.70 億，月增 \+11\.00%/);
        assert.match(text, /【股利】來源 FinMind\n2026Q1：現金 5\.00 元、股票 0\.00 元（除息日 2026\/09\/16、現金股利發放日 2026\/10\/08）/);
        assert.match(text, /近 3 日：來源沒有資料/);
        assert.match(text, /目前查無注意或處置公告/);
        assert.doesNotMatch(text, /undefined|NaN|未載入|\[object/);
    });

    test("只有部分資料：列出未載入的項目，不留空區塊", () => {
        const { revenue } = buildDatasets();
        const text = buildSummaryText(input({ price: null, data: { revenue } }));
        assert.match(text, /股價：未取得/);
        assert.deepEqual(text.match(/【[^】]+】/g), ["【月營收】"]);
        const line = text.split("\n").find((l) => l.startsWith("未載入")) ?? "";
        assert.equal(line.split("：")[1]?.split("、").length, DATASET_NAMES.length - 1);
        assert.doesNotMatch(line, /月營收/);
        assert.equal(parseCsv(buildCsv(input({ data: { revenue } })).slice(1)).filter((r) => r[0] === "資料狀態").length, DATASET_NAMES.length - 1);
    });

    test("完全沒有資料也不會出錯", () => {
        const text = buildSummaryText(input({ name: "", market: "", data: {} }));
        assert.match(text, /^2330\n/);
        assert.match(text, /未載入/);
    });

    test("部分來源失敗不說成沒有", () => {
        const data = buildDatasets();
        data.market = { ...data.market, pe: { value: null, date: null }, trust: null, trustHoldPct: null, failed: 3, unavailable: ["pe", "trustBuy", "trustHold"] };
        data.alerts = { disposal: null, attention: null, disposalFailed: false, failed: 2 };
        data.major = { periods: [null, null, null, null, null], failedDays: [1] };
        data.relations = { suppliers: [], customers: [], rivals: [], alliances: [], investOuts: [], investIns: [], failed: 6 };
        const text = buildSummaryText(input({ data }));
        assert.match(text, /本益比：載入失敗/);
        assert.match(text, /投信：載入失敗\n投信持股比：載入失敗/);
        assert.match(text, /無法確認（公告載入失敗）/);
        assert.match(text, /近 1 日：載入失敗\n近 3 日：來源沒有資料/);
        assert.match(text, /【關係企業】來源 玉山證券\n有 6 類關係載入失敗/);
        assert.match(text, /部分來源載入失敗：全市場清單、主力買賣、關係企業、注意 \/ 處置/);
        assert.match(buildCsv(input({ data })), /資料狀態,關係企業,部分來源載入失敗/);
    });

    test("有注意公告但處置來源失敗 → 仍寫明處置狀態無法確認", () => {
        const data = buildDatasets();
        data.alerts = { disposal: null, attention: { date: "2026-12-19", reason: "週轉率" }, disposalFailed: true, failed: 1 };
        assert.match(buildSummaryText(input({ data })), /注意股票（2026\/12\/19）：週轉率\n處置狀態無法確認（公告載入失敗）/);
        assert.match(buildCsv(input({ data })), /注意 \/ 處置,狀態,處置狀態無法確認（公告載入失敗）/);
    });

    test("虧損股的本益比標示不適用；處置與注意公告收成一行", () => {
        const data = buildDatasets();
        data.market = { ...data.market, pe: { value: 0, date: "2026/12/22" } };
        data.alerts = { disposal: { start: "2026-12-20", end: "2027-01-05", reason: "連續\n三次", measure: "人工撮合" }, attention: { date: "2026-12-19", reason: "週轉率" }, disposalFailed: false, failed: 0 };
        const text = buildSummaryText(input({ data }));
        assert.match(text, /本益比：來源標示不適用（通常為近四季虧損）（2026\/12\/22）/);
        assert.match(text, /處置期間 2026\/12\/20～2027\/01\/05：連續 三次；人工撮合/);
        assert.match(text, /注意股票（2026\/12\/19）：週轉率/);
    });
});
