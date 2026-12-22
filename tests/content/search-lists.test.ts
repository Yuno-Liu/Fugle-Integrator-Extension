/**
 * 搜尋視窗：自選 / 最近瀏覽清單、ETF 標示、直接前往代碼、分類篩選的鍵盤操作與狀態播報。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { flush, setupFuglePage, waitFor } from "../helpers/dom";
import { installFakeChrome } from "../helpers/chrome";
import type { FakeChromeControl } from "../helpers/chrome";
import { openSearch, toStockCode } from "../../src/content/search";
import type { RelatedStock } from "../../src/shared/types";

const NAMES: Record<string, RelatedStock> = {
    "2330": { code: "2330", name: "台積電", capital: 2593 },
    "2303": { code: "2303", name: "聯電", capital: 1254 },
    "2454": { code: "2454", name: "聯發科", capital: 160 },
    "0050": { code: "0050", name: "元大台灣50", capital: 0, isFund: true },
};

interface Ctx {
    fake: FakeChromeControl;
    navigated: string[];
    modal: ReturnType<typeof openSearch>;
    input: HTMLInputElement;
    results: HTMLElement;
    status: HTMLElement;
}

const defaultHandler = (msg: any): unknown => {
    if (msg.type === "stocks") return { ok: true, data: msg.codes.map((c: string) => NAMES[c]).filter(Boolean) };
    if (msg.type === "category") return { ok: true, data: [NAMES["2330"], NAMES["2303"], NAMES["2454"]] };
    if (msg.type === "search") return { ok: true, data: { stocks: msg.query === "50" ? [NAMES["0050"]] : [], categories: [] } };
    return { ok: false, error: "unexpected" };
};

async function withSearch(opts: { local?: Record<string, unknown>; handler?: (msg: any) => unknown; category?: string }, fn: (c: Ctx) => Promise<void>): Promise<void> {
    const env = setupFuglePage();
    const fake = installFakeChrome({ local: opts.local, handler: opts.handler ?? defaultHandler });
    const navigated: string[] = [];
    const modal = openSearch({ currentStockId: () => "2330", navigate: (c) => navigated.push(c) }, opts.category ? { type: "產業", name: opts.category } : undefined);
    try {
        await fn({
            fake,
            navigated,
            modal,
            input: modal.body.querySelector<HTMLInputElement>(".fi-search__input")!,
            results: modal.body.querySelector<HTMLElement>("#fi-search-results")!,
            status: modal.body.querySelector<HTMLElement>("[data-status]")!,
        });
    } finally {
        modal.close();
        await flush(5);
        fake.uninstall();
        env.cleanup();
    }
}

const key = (target: Element, k: string, init: KeyboardEventInit = {}): KeyboardEvent => {
    const event = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
};
const typeInto = (input: HTMLInputElement, value: string): void => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
};
const codes = (root: ParentNode, selector: string): Array<string | undefined> => [...root.querySelectorAll<HTMLElement>(selector)].map((e) => e.dataset.row);
const optionsOf = (root: ParentNode): HTMLElement[] => [...root.querySelectorAll<HTMLElement>('[role="option"]:not([hidden])')];

const LOCAL = {
    "fi.watchlist": [
        { code: "2330", name: "舊名稱" },
        { code: "0050", name: "0050" },
    ],
    "fi.recentStocks": [
        { code: "2454", name: "聯發科" },
        { code: "2330", name: "舊名稱" },
    ],
};

describe("搜尋視窗：自選與最近瀏覽", () => {
    test("列出兩份清單；名稱以 stocks 請求就地更新，ETF 顯示標籤", () =>
        withSearch({ local: LOCAL }, async ({ results, fake }) => {
            await waitFor(() => /台積電/.test(results.querySelector("[data-list='watch']")?.textContent ?? ""));
            assert.deepEqual(codes(results, "[data-list='watch'] [data-row]"), ["2330", "0050"]);
            assert.deepEqual(codes(results, "[data-list='viewed'] [data-row]"), ["2454", "2330"]);
            assert.deepEqual(fake.sent.filter((m) => m.type === "stocks").map((m) => m.codes), [["2454", "2330", "0050"]], "去除重複後查詢一次");
            assert.doesNotMatch(results.textContent ?? "", /舊名稱/);
            const fund = results.querySelector("[data-row='0050']")!;
            assert.equal(fund.querySelector<HTMLElement>("[data-fund]")?.hidden, false);
            assert.match(fund.textContent ?? "", /元大台灣50\s*0050/);
            assert.equal(results.querySelector<HTMLElement>("[data-row='2330'] [data-fund]")?.hidden, true);
        }));

    test("stocks 請求失敗時保留儲存的名稱", () =>
        withSearch({ local: LOCAL, handler: () => ({ ok: false, error: "資料庫載入失敗" }) }, async ({ results, fake }) => {
            await waitFor(() => fake.sent.length > 0);
            await flush(20);
            assert.match(results.textContent ?? "", /舊名稱/);
            assert.equal(results.querySelector("[role='alert']"), null);
        }));

    test("格式不符的儲存內容被略過；沒有資料時不顯示清單，也不送出請求", () =>
        withSearch({ local: { "fi.watchlist": "壞資料", "fi.recentStocks": [{ code: "<b>" }, null, 3] } }, async ({ results, fake }) => {
            await waitFor(() => results.querySelector(".fi-search__empty") !== null);
            await flush(20);
            assert.equal(results.querySelector("[data-row]"), null);
            assert.equal(fake.sent.length, 0);
        }));

    test("儲存的名稱經過跳脫", () =>
        withSearch({ local: { "fi.watchlist": [{ code: "9999", name: "<img src=x>" }] } }, async ({ results }) => {
            await waitFor(() => results.querySelector("[data-row]") !== null);
            assert.equal(results.querySelector("img"), null);
            assert.match(results.textContent ?? "", /<img src=x>/);
        }));

    test("☆ / ★：寫入儲存區、同步同一檔的其他列、列不消失可立即加回；按鈕不在 role=option 內", () =>
        withSearch({ local: LOCAL }, async ({ results, fake, status }) => {
            await waitFor(() => results.querySelector("[data-star]") !== null);
            const stars = [...results.querySelectorAll<HTMLButtonElement>("[data-star='2330']")];
            assert.deepEqual(stars.map((s) => s.getAttribute("aria-pressed")), ["true", "true"]);
            stars[0]!.focus();
            stars[0]!.click();
            await waitFor(() => stars[1]!.getAttribute("aria-pressed") === "false");
            assert.deepEqual((fake.local.get("fi.watchlist") as any[]).map((s) => s.code), ["0050"]);
            assert.equal(document.activeElement, stars[0], "焦點留在按鈕上");
            assert.match(status.textContent ?? "", /已從自選移除/);

            results.querySelector<HTMLButtonElement>("[data-star='2454']")!.click();
            await waitFor(() => (fake.local.get("fi.watchlist") as any[]).length === 2);
            assert.deepEqual((fake.local.get("fi.watchlist") as any[])[1], { code: "2454", name: "聯發科" });
            assert.equal(results.querySelector("[role='option'] button, [role='listbox']"), null);
        }));

    test("自選已滿時顯示原因，狀態不變", () => {
        const full = Array.from({ length: 300 }, (_, i) => ({ code: String(1000 + i), name: String(1000 + i) }));
        return withSearch({ local: { "fi.watchlist": full, "fi.recentStocks": [{ code: "9958", name: "世紀鋼" }] } }, async ({ results, status }) => {
            await waitFor(() => results.querySelector("[data-star='9958']") !== null);
            const star = results.querySelector<HTMLButtonElement>("[data-star='9958']")!;
            star.click();
            await waitFor(() => /自選最多 300 檔/.test(status.textContent ?? ""));
            assert.equal(status.classList.contains("fi-sr-only"), false, "錯誤要看得到");
            assert.equal(star.getAttribute("aria-pressed"), "false");

            // 清單很長：先顯示 12 檔，展開後焦點移到第一個新的列
            const rest = results.querySelector<HTMLElement>("#fi-search-watch-rest")!;
            assert.equal(rest.hidden, true);
            results.querySelector<HTMLElement>("[data-show-all]")!.click();
            assert.equal(rest.hidden, false);
            assert.equal((document.activeElement as HTMLElement).dataset.code, "1012");
        });
    });

    test("清除最近瀏覽：移除儲存內容與區塊，自選保留，焦點回到輸入框", () =>
        withSearch({ local: LOCAL }, async ({ results, fake, input }) => {
            await waitFor(() => results.querySelector("[data-clear-viewed]") !== null);
            results.querySelector<HTMLElement>("[data-clear-viewed]")!.click();
            await waitFor(() => results.querySelector("[data-list='viewed']") === null);
            assert.equal(fake.local.has("fi.recentStocks"), false);
            assert.ok(results.querySelector("[data-list='watch']"));
            assert.equal(document.activeElement, input);
        }));

    test("鍵盤：輸入框 ↓ 進入清單、↑ / ↓ 移動、第一列 ↑ 回到輸入框；點擊即前往且不記錄空白搜尋", () =>
        withSearch({ local: LOCAL }, async ({ results, input, navigated, fake, modal }) => {
            await waitFor(() => results.querySelector("[data-row]") !== null);
            assert.equal(key(input, "ArrowDown", { isComposing: true }).defaultPrevented, false, "選字中不移動");
            key(input, "ArrowDown");
            const links = [...results.querySelectorAll<HTMLElement>("[data-row] a")];
            assert.equal(document.activeElement, links[0]);
            key(links[0]!, "ArrowDown");
            key(links[1]!, "ArrowDown");
            assert.equal(document.activeElement, links[2], "跨到最近瀏覽");
            const star = results.querySelectorAll<HTMLElement>("[data-star]")[1]!;
            star.focus();
            key(star, "ArrowUp");
            assert.equal(document.activeElement, results.querySelectorAll("[data-star]")[0], "停在 ☆ 上時沿著 ☆ 移動");
            links[0]!.focus();
            key(links[0]!, "ArrowUp");
            assert.equal(document.activeElement, input);

            links[2]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
            assert.deepEqual(navigated, ["2454"]);
            assert.equal(modal.root.isConnected, false);
            assert.equal(fake.local.has("fi.recentSearches"), false);
        }));

    test("清單讀取完成前已開始輸入：不蓋掉輸入中的畫面", () =>
        withSearch({ local: LOCAL }, async ({ results, input }) => {
            typeInto(input, "50");
            await waitFor(() => optionsOf(results).length === 1);
            assert.equal(results.querySelector("[data-row]"), null);
        }));
});

describe("搜尋結果：ETF 與直接前往", () => {
    test("ETF 標示 ETF 且不顯示股本", () =>
        withSearch({}, async ({ results, input, status }) => {
            typeInto(input, "50");
            await waitFor(() => optionsOf(results).length === 1);
            const text = optionsOf(results)[0]!.textContent ?? "";
            assert.match(text, /^ETF/);
            assert.doesNotMatch(text, /股本/);
            assert.equal(input.getAttribute("aria-controls"), results.querySelector("[role='listbox']")?.id);
            assert.match(status.textContent ?? "", /個股 1 筆/);
        }));

    const direct: Array<[string, string | null]> = [
        ["7874", "7874"],
        ["00981a", "00981A"],
        ["００５０", "0050"],
        ["TSMC", null],
        ["AI", null],
        ["2", null],
        ["23-30", null],
        ["123456789", null],
    ];
    for (const [text, expected] of direct) test(`toStockCode(${text}) → ${expected}`, () => assert.equal(toStockCode(text), expected));

    test("查無結果但像代碼：Enter 直接前往；英文字不提供", () =>
        withSearch({}, async ({ results, input, navigated }) => {
            typeInto(input, "tsmc");
            await waitFor(() => /找不到/.test(results.textContent ?? ""));
            assert.equal(optionsOf(results).length, 0);
            assert.equal(input.getAttribute("aria-expanded"), "false");
            assert.equal(input.hasAttribute("aria-controls"), false);

            typeInto(input, "00981a");
            await waitFor(() => optionsOf(results).length === 1);
            assert.match(results.textContent ?? "", /直接前往 00981A/);
            assert.equal(optionsOf(results)[0]!.getAttribute("href"), "/ai/00981A");
            key(input, "Enter");
            assert.deepEqual(navigated, ["00981A"]);
        }));
});

describe("滑鼠選取", () => {
    test("游標沒有移動時（瀏覽器在內容更新後補發的事件）不改變選取；實際移動才改變", () =>
        withSearch({ category: "半導體業" }, async ({ results }) => {
            await waitFor(() => results.querySelector("[data-filter]") !== null);
            typeInto(results.querySelector<HTMLInputElement>("[data-filter]")!, "聯");
            const last = results.querySelector<HTMLElement>("[data-code='2454']")!;
            const move = (x: number): boolean => last.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, screenX: x, screenY: 10 }));
            move(50);
            move(50);
            assert.equal(last.getAttribute("aria-selected"), "false");
            move(51);
            assert.equal(last.getAttribute("aria-selected"), "true");
        }));
});

describe("分類詳情的篩選（UX-07）", () => {
    const open = (fn: (c: Ctx & { filter: HTMLInputElement }) => Promise<void>): Promise<void> =>
        withSearch({ category: "半導體業" }, async (c) => {
            await waitFor(() => c.results.querySelector("[data-filter]") !== null);
            await fn({ ...c, filter: c.results.querySelector<HTMLInputElement>("[data-filter]")! });
        });
    const countText = (results: HTMLElement): string => results.querySelector("[data-count]")?.textContent ?? "";

    test("listbox 只包含選項；篩選框在外面並以 aria-controls 關聯", () =>
        open(async ({ results, filter, input }) => {
            const list = results.querySelector<HTMLElement>("[role='listbox']")!;
            assert.equal(results.hasAttribute("role"), false);
            assert.equal(list.contains(filter), false);
            assert.ok([...list.children].every((el) => el.getAttribute("role") === "option"));
            assert.equal(filter.getAttribute("aria-controls"), list.id);
            assert.equal(input.getAttribute("aria-expanded"), "false");
        }));

    test("沒有篩選條件時 Enter 不會誤開；↓ 選取、Enter 開啟", () =>
        open(async ({ filter, navigated, results, modal }) => {
            key(filter, "Enter");
            assert.deepEqual(navigated, []);
            key(filter, "ArrowDown");
            key(filter, "ArrowDown");
            assert.equal(filter.getAttribute("aria-activedescendant"), optionsOf(results)[1]!.id);
            assert.equal(results.querySelectorAll("[aria-selected='true']").length, 1);
            key(filter, "Enter");
            assert.deepEqual(navigated, ["2303"]);
            assert.equal(modal.root.isConnected, false);
        }));

    test("輸入後顯示「符合 / 總數」並播報；Enter 開啟第一個可見個股，方向鍵略過隱藏者", () =>
        open(async ({ filter, navigated, results, status }) => {
            typeInto(filter, "聯");
            assert.equal(countText(results), "（2 / 3 檔）");
            assert.equal(status.textContent, "符合 2 檔，共 3 檔");
            key(filter, "ArrowUp");
            assert.equal(filter.getAttribute("aria-activedescendant"), results.querySelector("[data-code='2454']")!.id, "循環到最後一個可見項");
            key(filter, "ArrowDown");
            assert.equal(key(filter, "Enter", { isComposing: true }).defaultPrevented, false);
            assert.deepEqual(navigated, []);
            key(filter, "Enter");
            assert.deepEqual(navigated, ["2303"]);
        }));

    test("沒有符合：提示並可清除；此時 Enter 不動作", () =>
        open(async ({ filter, navigated, results, status }) => {
            typeInto(filter, "<b>zzz");
            const empty = results.querySelector<HTMLElement>("[data-no-match]")!;
            assert.equal(empty.hidden, false);
            assert.match(empty.textContent ?? "", /沒有符合「<b>zzz」的個股/);
            assert.equal(results.querySelector("b"), null);
            assert.equal(countText(results), "（0 / 3 檔）");
            assert.match(status.textContent ?? "", /沒有符合/);
            assert.equal(filter.getAttribute("aria-expanded"), "false");
            assert.equal(filter.hasAttribute("aria-activedescendant"), false);
            key(filter, "Enter");
            assert.deepEqual(navigated, []);

            results.querySelector<HTMLElement>("[data-clear-filter]")!.click();
            assert.equal(filter.value, "");
            assert.equal(document.activeElement, filter);
            assert.equal(empty.hidden, true);
            assert.equal(countText(results), "（3 檔）");
            assert.equal(optionsOf(results).length, 3);
        }));

    test("分類沒有個股時說明原因", () =>
        withSearch({ category: "空分類", handler: () => ({ ok: true, data: [] }) }, async ({ results }) => {
            await waitFor(() => /沒有這個分類的個股/.test(results.textContent ?? ""));
            assert.equal(results.querySelector("[data-filter]"), null);
        }));

    test("由搜尋結果進入分類後載入失敗：仍可返回原本的結果", () =>
        withSearch(
            { handler: (msg) => (msg.type === "search" ? { ok: true, data: { stocks: [], categories: [{ type: "概念", name: "AI", count: 3 }] } } : { ok: false, error: "逾時" }) },
            async ({ input, results }) => {
                typeInto(input, "AI");
                await waitFor(() => optionsOf(results).length === 1);
                key(input, "Enter");
                await waitFor(() => results.querySelector("[role='alert']") !== null);
                results.querySelector<HTMLElement>("[data-back]")!.click();
                assert.equal(optionsOf(results).length, 1);
                assert.equal(input.getAttribute("aria-expanded"), "true");
            }
        ));
});
