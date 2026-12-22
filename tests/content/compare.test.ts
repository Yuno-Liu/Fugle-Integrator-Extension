/** 多檔並排比較：加入 / 移除、日期標示、失敗與缺資料的區分、鍵盤焦點、彈出視窗。 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { flush, setupFuglePage, waitFor } from "../helpers/dom";
import { installFakeChrome } from "../helpers/chrome";
import type { FakeChromeControl } from "../helpers/chrome";
import { marketSnapshot } from "../helpers/datasets";
import { openCompare } from "../../src/content/compare";
import type { CompareItem, MarketSnapshot } from "../../src/shared/types";

const NAMES: Record<string, string> = { "2330": "台積電", "2303": "聯電", "2454": "聯發科", "2317": "鴻海", "2881": "富邦金", "0050": "元大台灣50" };

const EMPTY_METRIC = { value: null, date: null };
const blank = (patch: Partial<MarketSnapshot> = {}): MarketSnapshot => ({
    nav: EMPTY_METRIC, pb: EMPTY_METRIC, eps: EMPTY_METRIC, pe: EMPTY_METRIC, dividendYield: EMPTY_METRIC, grossMargin: EMPTY_METRIC, roe: EMPTY_METRIC, roa: EMPTY_METRIC,
    trust: null, foreign: null, trustHoldPct: null, foreignHoldPct: null, holdDate: null, isFund: false, failed: 0, unavailable: [], ...patch,
});
const full = (patch: Partial<MarketSnapshot> = {}): MarketSnapshot =>
    blank({
        pe: { value: 25.5, date: "2026/12/22" }, pb: { value: 6.1, date: "2026/12/22" }, dividendYield: { value: 1.5, date: "2026/12/22" },
        eps: { value: 15.36, date: "2026/09/01" }, grossMargin: { value: 58.6, date: "2026/09/01" }, roe: { value: 8.1, date: "2026/09/01" }, roa: { value: 5.2, date: "2026/09/01" },
        trust: { date: "2026/12/22", direction: "buy", days: 3, turned: false, previousDays: 0, lots: 10, amountThousand: 5 },
        foreign: { date: "2026/12/22", direction: "sell", days: 2, turned: false, previousDays: 0, lots: -10, amountThousand: -5 },
        trustHoldPct: 1.2, foreignHoldPct: 70.1, holdDate: "2026/12/22", ...patch,
    });
const item = (code: string, market: MarketSnapshot): CompareItem => ({ code, name: NAMES[code] ?? code, capital: 0, market });

interface Ctx {
    fake: FakeChromeControl;
    navigated: string[];
    modal: ReturnType<typeof openCompare>;
    body: HTMLElement;
    input: HTMLInputElement;
    submit(text: string): void;
    /** 指定列各欄的文字 */
    row(label: string): string[];
    header(): Array<string | undefined>;
}

async function withCompare(opts: { codes?: string[]; market?: Record<string, MarketSnapshot>; local?: Record<string, unknown>; handler?: (msg: any) => unknown }, fn: (c: Ctx) => Promise<void>): Promise<void> {
    const env = setupFuglePage();
    const fake = installFakeChrome({
        local: opts.local,
        handler:
            opts.handler ??
            ((msg) => {
                if (msg.type === "compare") return { ok: true, data: msg.codes.map((c: string) => item(c, opts.market?.[c] ?? full())) };
                if (msg.type === "stocks") return { ok: true, data: msg.codes.filter((c: string) => NAMES[c]).map((c: string) => ({ code: c, name: NAMES[c], capital: 1 })) };
                if (msg.type === "search") return { ok: true, data: { stocks: Object.entries(NAMES).filter(([, n]) => n.includes(msg.query)).map(([code, name]) => ({ code, name, capital: 1 })), categories: [] } };
                return { ok: false, error: "unexpected" };
            }),
    });
    const navigated: string[] = [];
    const modal = openCompare({ navigate: (c) => navigated.push(c) }, opts.codes ?? ["2330"]);
    const body = modal.body;
    const input = body.querySelector<HTMLInputElement>("#fi-compare-input")!;
    try {
        await fn({
            fake,
            navigated,
            modal,
            body,
            input,
            submit: (text) => {
                input.value = text;
                body.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
            },
            row: (label) => {
                const tr = [...body.querySelectorAll("tbody tr")].find((r) => r.querySelector("th")?.textContent?.startsWith(label));
                return [...(tr?.children ?? [])].map((c) => c.textContent ?? "");
            },
            header: () => [...body.querySelectorAll<HTMLElement>("thead [data-go]")].map((a) => a.dataset.go),
        });
    } finally {
        modal.close();
        await flush(5);
        fake.uninstall();
        env.cleanup();
    }
}

const loaded = (body: HTMLElement): boolean => body.querySelector("[data-table]")?.getAttribute("aria-busy") === "false";
const text = (body: HTMLElement, selector: string): string => body.querySelector(selector)?.textContent ?? "";

describe("openCompare", () => {
    test("日期相同時標在列標題，不同時逐格標示；季資料以季別表示", () =>
        withCompare({ codes: ["2330", "2303"], market: { "2303": full({ pe: { value: 12, date: "2026/12/21" }, eps: { value: 0.9, date: "2026/06/01" } }) } }, async ({ body, row }) => {
            await waitFor(() => loaded(body));
            assert.deepEqual(row("股價淨值比"), ["股價淨值比2026/12/22", "6.10", "6.10"]);
            assert.deepEqual(row("本益比"), ["本益比", "25.502026/12/22", "12.002026/12/21"]);
            assert.deepEqual(row("EPS"), ["EPS（單季）", "15.362026Q3", "0.902026Q2"]);
            assert.deepEqual(row("投信連續"), ["投信連續買賣2026/12/22", "連買 3 天", "連買 3 天"]);
            assert.deepEqual(row("外資持股比"), ["外資持股比2026/12/22", "70.10%", "70.10%"]);
            const table = body.querySelector("table")!;
            assert.ok(table.caption);
            assert.equal(table.querySelectorAll("tbody th[scope='row']").length, 11);
            assert.equal(table.querySelectorAll("thead th[scope='col']").length, 3);
        }));

    test("真實清單 fixtures 可正常顯示", () =>
        withCompare({ codes: ["2330"], market: { "2330": marketSnapshot("2330") } }, async ({ body, row }) => {
            await waitFor(() => loaded(body));
            assert.match(row("本益比")[1] ?? "", /^\d+\.\d\d$/);
            assert.doesNotMatch(body.textContent ?? "", /undefined|NaN|null/);
        }));

    test("載入失敗、沒有資料、不適用、不在排行、ETF 分開顯示", () =>
        withCompare(
            {
                codes: ["2330", "2303", "0050"],
                market: {
                    "2330": full({ pe: { value: 0, date: "2026/12/22" }, trust: null }),
                    "2303": full({ pb: EMPTY_METRIC, roe: EMPTY_METRIC, trust: null, foreignHoldPct: null, failed: 3, unavailable: ["pb", "trustSell", "foreignHold"] }),
                    "0050": blank({ isFund: true, trustHoldPct: 0.5, holdDate: "2026/12/22" }),
                },
            },
            async ({ body, row }) => {
                await waitFor(() => loaded(body));
                assert.equal(row("本益比")[1], "不適用");
                assert.equal(body.querySelector("tbody td [title]")?.getAttribute("title"), "來源標示不適用（通常為近四季虧損）", "TDR 獲利時也是 0，不可斷言為虧損");
                assert.equal(row("股價淨值比")[2], "暫缺");
                assert.match(row("ROE")[2] ?? "", /—來源沒有資料/);
                assert.deepEqual(row("投信連續").slice(1), ["不在排行中", "暫缺", "未提供"]);
                assert.equal(row("外資持股比")[2], "暫缺");
                assert.match(text(body, "[role='alert']"), /部分清單載入失敗/);
            }
        ));

    test("整批失敗：顯示原因與重試，重試後恢復", () => {
        let ok = false;
        return withCompare({ handler: (msg) => (msg.type === "compare" ? (ok ? { ok: true, data: msg.codes.map((c: string) => item(c, full())) } : { ok: false, error: "連線逾時" }) : { ok: true, data: [] }) }, async ({ body, row }) => {
            await waitFor(() => body.querySelector("[data-retry]") !== null);
            assert.match(text(body, "[role='alert']"), /載入失敗：連線逾時/);
            assert.equal(row("本益比")[1], "暫缺");
            ok = true;
            body.querySelector<HTMLElement>("[data-retry]")!.click();
            await waitFor(() => loaded(body) && body.querySelector("[role='alert']") === null);
            assert.equal(row("本益比")[1], "25.50");
            assert.ok(body.contains(document.activeElement), "按鈕消失後焦點仍在對話框內");
        });
    });

    test("回應缺少個股、查無資料的代號都有說明", () =>
        withCompare({ codes: ["2330", "9999"], handler: (msg) => ({ ok: true, data: msg.type === "compare" ? [item("9999", blank())] : [] }) }, async ({ body }) => {
            await waitFor(() => loaded(body));
            assert.match(text(body, "[role='alert']"), /回應中缺少/);
            assert.match(text(body, "thead"), /查無資料，請確認代號/);
        }));

    test("名稱已知但來源沒有收錄（興櫃等）→ 不要求確認代號", () =>
        withCompare({ codes: ["2330"], market: { "2330": blank() } }, async ({ body }) => {
            await waitFor(() => loaded(body));
            assert.match(text(body, "thead"), /台積電.*來源沒有此標的的指標/);
            assert.doesNotMatch(text(body, "thead"), /確認代號/);
        }));

    test("股票資料庫查無、名稱由自選取得時同樣視為已知，且晚到也會更新表格", () =>
        withCompare({ codes: ["9957"], market: { "9957": blank() }, local: { "fi.watchlist": [{ code: "9957", name: "燁聯" }] } }, async ({ body }) => {
            await waitFor(() => loaded(body) && /燁聯/.test(text(body, "thead")));
            assert.match(text(body, "thead"), /來源沒有此標的的指標/);
            assert.doesNotMatch(text(body, "thead"), /確認代號/);
        }));

    test("由自選、最近瀏覽或輸入代號加入；只請求尚未載入的個股；上限 5 檔", () =>
        withCompare({ local: { "fi.watchlist": [{ code: "2303", name: "舊名" }, { code: "2330", name: "台積電" }], "fi.recentStocks": [{ code: "2454", name: "聯發科" }, { code: "2303", name: "舊名" }] } }, async ({ body, fake, submit, header, input }) => {
            await waitFor(() => /聯電/.test(text(body, "[data-picker]")));
            const adds = (): Array<string | undefined> => [...body.querySelectorAll<HTMLElement>("[data-add]")].map((b) => b.dataset.add);
            assert.deepEqual(adds(), ["2303", "2454"], "已加入與重複者不列出");
            assert.match(text(body, "[data-status]"), /加入 1 檔以上即可比較/);

            body.querySelector<HTMLElement>("[data-add='2303']")!.click();
            assert.deepEqual(header(), ["2330", "2303"]);
            assert.equal(document.activeElement, input);
            submit("２４５４");
            submit("2454");
            assert.match(text(body, "[data-status]"), /已在比較中/);
            submit("鴻海");
            await waitFor(() => header().length === 4);
            assert.equal(input.value, "");
            submit("00981a");
            assert.deepEqual(header(), ["2330", "2303", "2454", "2317", "00981A"]);
            assert.equal(input.disabled, true);
            assert.equal(document.activeElement, body.querySelector("[data-table]"), "輸入框停用後焦點移到表格");
            assert.equal(body.querySelector("[data-add]"), null);
            await waitFor(() => loaded(body));
            assert.deepEqual(fake.sent.filter((m) => m.type === "compare").map((m) => m.codes), [["2330"], ["2303"], ["2454"], ["2317"], ["00981A"]]);

            body.querySelector<HTMLElement>("[data-remove='2330']")!.click();
            assert.deepEqual(header(), ["2303", "2454", "2317", "00981A"]);
            assert.equal(document.activeElement, input);
            assert.ok(body.querySelector("[aria-label='目前個股'] [data-add='2330']"), "目前個股可以加回");
        }));

    test("名稱有多個符合時列出候選；找不到與失敗都有提示", () => {
        let fail = false;
        return withCompare(
            {
                handler: (msg) => {
                    if (msg.type === "search") return fail ? { ok: false, error: "資料庫錯誤" } : { ok: true, data: { stocks: msg.query === "聯" ? [{ code: "2303", name: "聯電", capital: 1 }, { code: "2454", name: "<b>", capital: 1 }] : [], categories: [] } };
                    return { ok: true, data: msg.type === "compare" ? msg.codes.map((c: string) => item(c, full())) : [] };
                },
            },
            async ({ body, submit, header }) => {
                submit("聯");
                await waitFor(() => body.querySelectorAll("[data-add]").length === 2);
                assert.equal(body.querySelector("[data-picker] b"), null);
                assert.deepEqual(header(), ["2330"], "不自動選擇");
                submit("zzz");
                await waitFor(() => /找不到「zzz」/.test(text(body, "[data-status]")));
                fail = true;
                submit("abc");
                await waitFor(() => /搜尋失敗：資料庫錯誤/.test(text(body, "[data-status]")));
            }
        );
    });

    test("移除全部個股後隱藏表格；載入期間移除不會讓欄位錯置", () =>
        withCompare({ codes: ["2330", "2303"] }, async ({ body, header, row }) => {
            body.querySelector<HTMLElement>("[data-remove='2330']")!.click();
            await waitFor(() => loaded(body));
            assert.deepEqual(header(), ["2303"]);
            assert.equal(row("本益比").length, 2);
            body.querySelector<HTMLElement>("[data-remove='2303']")!.click();
            assert.equal(body.querySelector<HTMLElement>("[data-table]")!.hidden, true);
        }));

    test("重繪後焦點留在同一個按鈕；點擊名稱前往個股，Ctrl 點擊交給瀏覽器", () =>
        withCompare({ codes: ["2330", "2303"], handler: async (msg) => {
            await flush(40); // 資料回來前使用者已移動焦點
            return { ok: true, data: msg.type === "compare" ? msg.codes.map((c: string) => item(c, full())) : [] };
        } }, async ({ body, navigated, modal, input }) => {
            await waitFor(() => document.activeElement === input);
            assert.equal(loaded(body), false);
            body.querySelector<HTMLElement>("[data-remove='2303']")!.focus();
            await waitFor(() => loaded(body));
            await flush(5);
            assert.equal((document.activeElement as HTMLElement).dataset.remove, "2303");
            const link = body.querySelector<HTMLElement>("[data-go='2303']")!;
            const guard = (e: Event): void => e.preventDefault();
            document.addEventListener("click", guard);
            link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ctrlKey: true }));
            document.removeEventListener("click", guard);
            assert.deepEqual(navigated, []);
            link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
            assert.deepEqual(navigated, ["2303"]);
            assert.equal(modal.root.isConnected, false);
        }));

    test("在彈出視窗的文件中開啟與操作", async () => {
        const env = setupFuglePage();
        const popup = new JSDOM("<!doctype html><body></body>", { url: "about:blank", pretendToBeVisual: true });
        const fake = installFakeChrome({ handler: (msg) => ({ ok: true, data: msg.type === "compare" ? msg.codes.map((c: string) => item(c, full())) : [] }) });
        const doc = popup.window.document;
        const modal = openCompare({ navigate: () => undefined }, ["2330"], doc);
        try {
            await waitFor(() => loaded(modal.body));
            assert.equal(document.getElementById("fi-compare-modal"), null);
            doc.querySelector<HTMLInputElement>("#fi-compare-input")!.value = "2303";
            doc.querySelector("form")!.dispatchEvent(new popup.window.Event("submit", { bubbles: true, cancelable: true }));
            await waitFor(() => doc.querySelectorAll("[data-go]").length === 2 && loaded(modal.body));
            assert.equal(doc.activeElement?.id, "fi-compare-input");
        } finally {
            modal.close();
            await flush(5);
            popup.window.close();
            fake.uninstall();
            env.cleanup();
        }
    });
});
