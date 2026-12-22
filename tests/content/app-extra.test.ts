/**
 * content script 控制器（App）補充測試：浮動卡片定位、彈出視窗、pagehide、
 * 快捷鍵與對話框、其他分頁的區塊設定、自動主題的背景亮度檢查頻率。
 * chrome 替身扮演 background 並以 fixtures 回應資料集；每個測試結束都會 app.stop()。
 */
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { buildDatasets } from "../helpers/datasets";
import { installFakeChrome } from "../helpers/chrome";
import type { FakeChromeControl } from "../helpers/chrome";
import { flush, setStockOnPage, setupFuglePage, waitFor } from "../helpers/dom";
import type { DomEnv } from "../helpers/dom";
import { App, RECENT_STABLE_MS } from "../../src/content/app";
import { CARD_ID } from "../../src/content/card";
import { TOOLBAR_ID } from "../../src/content/toolbar";
import { SECTIONS } from "../../src/content/sections";
import { LOCAL_KEYS } from "../../src/shared/constants";
import type { DatasetName } from "../../src/shared/messages";
import type { RelatedGroups } from "../../src/shared/types";

// ============================================================================
// background 替身（真實 fixtures）
// ============================================================================

const DATA = buildDatasets();
const RELATED: RelatedGroups = { 產業: [], 集團: [], 概念: [] };

function backgroundHandler(message: { type: string; name?: DatasetName }): unknown {
    if (message.type === "dataset" && message.name) return { ok: true, data: { data: DATA[message.name], meta: { fetchedAt: Date.now(), stale: false } } };
    if (message.type === "related") return { ok: true, data: RELATED };
    if (message.type === "search") return { ok: true, data: { stocks: [], categories: [] } };
    if (message.type === "category") return { ok: true, data: [] };
    if (message.type === "openOptions") return { ok: true, data: { opened: true } };
    return { ok: false, error: "unsupported", code: "invalid" };
}

// ============================================================================
// 測試環境
// ============================================================================

interface Ctx {
    env: DomEnv;
    doc: Document;
    fake: FakeChromeControl;
    app: App;
}

let active: Ctx | null = null;
const cleanups: Array<() => void> = [];

function setup(options: { local?: Record<string, unknown> } = {}): Ctx {
    const env = setupFuglePage();
    const fake = installFakeChrome({ handler: backgroundHandler, local: options.local });
    const app = new App();
    active = { env, doc: env.document, fake, app };
    return active;
}

afterEach(async () => {
    const ctx = active;
    active = null;
    if (!ctx) return;
    try {
        ctx.app.stop();
        await flush(20);
    } finally {
        while (cleanups.length) {
            try {
                cleanups.pop()?.();
            } catch {
                // 忽略
            }
        }
        ctx.fake.uninstall();
        ctx.env.cleanup();
    }
});

/** 暫時把 Date.now() 往後推 */
function withClockAhead<T>(ms: number, fn: () => T): T {
    const realNow = Date.now;
    const offset = realNow() + ms;
    Date.now = () => offset;
    try {
        return fn();
    } finally {
        Date.now = realNow;
    }
}

const card = (doc: Document): HTMLElement | null => doc.getElementById(CARD_ID);
const statusText = (doc: Document): string => card(doc)?.querySelector("[data-role='status']")?.textContent ?? "";
const allSettled = (doc: Document): boolean => {
    const sections = [...(card(doc)?.querySelectorAll<HTMLElement>(".fi-section") ?? [])];
    return sections.length === SECTIONS.length && sections.every((s) => s.dataset.state !== "loading");
};

/** 讓元素的 getBoundingClientRect 回傳指定的下緣（可隨時修改） */
function stubBottom(el: Element | null, box: { bottom: number }): void {
    assert.ok(el, "element to stub");
    Object.defineProperty(el, "getBoundingClientRect", {
        configurable: true,
        value: () => ({ x: 0, y: 0, top: box.bottom - 50, left: 0, right: 0, width: 0, height: 50, bottom: box.bottom, toJSON: () => ({}) }),
    });
}

function setInnerHeight(win: Window, value: number): void {
    Object.defineProperty(win, "innerHeight", { configurable: true, value });
}

/** 以第二個 jsdom 視窗模擬 window.open 取得的彈出視窗（jsdom 沒有 window.closed，以 getter 控制） */
function fakePopupWindow(): { win: Window; setClosed(closed: boolean): void } {
    const popup = new JSDOM("<!doctype html><html><head></head><body></body></html>", { url: "about:blank" });
    let closed = false;
    Object.defineProperty(popup.window, "closed", { configurable: true, get: () => closed });
    popup.window.focus = () => undefined; // jsdom 未實作 Window.focus()
    cleanups.push(() => popup.window.close());
    return { win: popup.window as unknown as Window, setClosed: (c) => (closed = c) };
}

// ============================================================================
// 浮動卡片定位
// ============================================================================

describe("App：浮動資訊卡位置（--fi-card-top）", () => {
    test("對齊富果個股頁首下緣 + 8px；捲動後重新計算，最低不高於導覽列下緣 + 8px", async () => {
        const { env, doc, app } = setup();
        const navBox = { bottom: 60 };
        const headerBox = { bottom: 200 };
        stubBottom(doc.querySelector("header.header"), navBox);
        stubBottom(doc.querySelector(".card-group-header"), headerBox);
        setInnerHeight(env.window, 1000);

        await app.start();
        const el = card(doc);
        assert.ok(el);
        assert.ok(el.classList.contains("fi-card--floating"));
        assert.equal(el.style.getPropertyValue("--fi-card-top"), "208px");

        // 往下捲：頁首移出畫面 → 卡片貼齊導覽列下方
        headerBox.bottom = -300;
        env.window.dispatchEvent(new env.window.Event("scroll"));
        await waitFor(() => el.style.getPropertyValue("--fi-card-top") === "68px", 2000);

        // 捲回一半
        headerBox.bottom = 150;
        env.window.dispatchEvent(new env.window.Event("scroll"));
        await waitFor(() => el.style.getPropertyValue("--fi-card-top") === "158px", 2000);
    });

    test("頁首很低時不超過視窗高度的 45%", async () => {
        const { env, doc, app } = setup();
        stubBottom(doc.querySelector("header.header"), { bottom: 60 });
        stubBottom(doc.querySelector(".card-group-header"), { bottom: 900 });
        setInnerHeight(env.window, 1000);
        await app.start();
        assert.equal(card(doc)?.style.getPropertyValue("--fi-card-top"), "450px");
    });

    test("連續多次 scroll 事件只在下一個動畫影格計算一次", async () => {
        const { env, doc, app } = setup();
        let reads = 0;
        const headerBox = { bottom: 200 };
        const header = doc.querySelector(".card-group-header");
        assert.ok(header);
        Object.defineProperty(header, "getBoundingClientRect", {
            configurable: true,
            value: () => {
                reads++;
                return { top: 0, bottom: headerBox.bottom, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
            },
        });
        stubBottom(doc.querySelector("header.header"), { bottom: 60 });
        setInnerHeight(env.window, 1000);
        await app.start();
        const before = reads;
        headerBox.bottom = 100;
        for (let i = 0; i < 5; i++) env.window.dispatchEvent(new env.window.Event("scroll"));
        await waitFor(() => card(doc)?.style.getPropertyValue("--fi-card-top") === "108px", 2000);
        await flush(40);
        assert.equal(reads - before, 1, "one layout read per animation frame");
    });

    test("迴歸：調整視窗大小後立即重新定位（不必等 2 秒）", async () => {
        const { env, doc, app } = setup();
        const headerBox = { bottom: 100 };
        stubBottom(doc.querySelector("header.header"), { bottom: 60 });
        stubBottom(doc.querySelector(".card-group-header"), headerBox);
        setInnerHeight(env.window, 1000);
        await app.start();
        assert.equal(card(doc)?.style.getPropertyValue("--fi-card-top"), "108px");
        headerBox.bottom = 200;
        env.window.dispatchEvent(new env.window.Event("resize"));
        const started = Date.now();
        await waitFor(() => card(doc)?.style.getPropertyValue("--fi-card-top") === "208px", 1500);
        assert.ok(Date.now() - started < 1500);
    });

    test("嵌入模式（非浮動）不設定 --fi-card-top", async () => {
        const { env, doc, app } = setup({ local: { [LOCAL_KEYS.position]: "default" } });
        stubBottom(doc.querySelector("header.header"), { bottom: 60 });
        stubBottom(doc.querySelector(".card-group-header"), { bottom: 200 });
        setInnerHeight(env.window, 1000);
        await app.start();
        env.window.dispatchEvent(new env.window.Event("scroll"));
        await flush(40);
        assert.equal(card(doc)?.style.getPropertyValue("--fi-card-top"), "");
    });
});

// ============================================================================
// 彈出視窗
// ============================================================================

describe("App：彈出視窗", () => {
    test("瀏覽器阻擋 window.open（回傳 null）→ 狀態列提示允許彈出視窗，卡片保持顯示", async () => {
        const { env, doc, app } = setup();
        env.window.open = (() => null) as typeof window.open;
        await app.start();
        await waitFor(() => allSettled(doc), 3000);
        card(doc)?.querySelector<HTMLElement>("[data-action='popout']")?.click();
        assert.match(statusText(doc), /瀏覽器阻擋了彈出視窗/);
        assert.ok(card(doc)?.querySelector("[data-role='status']")?.classList.contains("fi-card__status--warn"));
        assert.equal(card(doc)?.hidden, false);
    });

    test("彈出視窗開啟期間隱藏頁面卡片；視窗關閉後下一次 tick 恢復顯示", async () => {
        const { env, doc, app } = setup();
        const popup = fakePopupWindow();
        const opened: string[] = [];
        env.window.open = ((_url: string, name: string) => {
            opened.push(name);
            return popup.win;
        }) as typeof window.open;
        await app.start();
        await waitFor(() => allSettled(doc), 3000);

        doc.querySelector<HTMLElement>(`#${TOOLBAR_ID} [data-action='popout']`)?.click();
        assert.deepEqual(opened, ["FugleIntegratorCard"]);
        assert.equal(card(doc)?.hidden, true, "page card hidden while popup is open");
        assert.equal(popup.win.document.querySelector("#fi-card [data-role='name']")?.textContent, "台積電", "popup mirrors the card");

        app.tick();
        assert.equal(card(doc)?.hidden, true, "still hidden while open");

        popup.setClosed(true);
        app.tick();
        assert.equal(card(doc)?.hidden, false, "restored after the popup closed");
    });

    test("pagehide → 彈出視窗顯示「已停止同步」", async () => {
        const { env, doc, app } = setup();
        const popup = fakePopupWindow();
        env.window.open = (() => popup.win) as typeof window.open;
        await app.start();
        await waitFor(() => allSettled(doc), 3000);
        card(doc)?.querySelector<HTMLElement>("[data-action='popout']")?.click();
        const popupStatus = (): HTMLElement | null => popup.win.document.querySelector<HTMLElement>("#fi-card [data-role='status']");
        assert.ok(popupStatus());
        assert.doesNotMatch(popupStatus()?.textContent ?? "", /已停止同步/);

        env.window.dispatchEvent(new env.window.Event("pagehide"));
        assert.match(popupStatus()?.textContent ?? "", /已停止同步/);
        assert.ok(popupStatus()?.classList.contains("fi-card__status--warn"));
    });
});

/** 切換分頁的可見狀態並觸發 visibilitychange */
function setHidden(env: DomEnv, hidden: boolean): void {
    Object.defineProperty(env.document, "hidden", { configurable: true, get: () => hidden });
    env.document.dispatchEvent(new env.window.Event("visibilitychange"));
}

describe("App：富果分頁在背景、彈出視窗開著", () => {
    async function openPopup(): Promise<Ctx & { popup: ReturnType<typeof fakePopupWindow> }> {
        const ctx = setup();
        const popup = fakePopupWindow();
        ctx.env.window.open = (() => popup.win) as typeof window.open;
        await ctx.app.start();
        await waitFor(() => allSettled(ctx.doc), 3000);
        ctx.doc.querySelector<HTMLElement>(`#${TOOLBAR_ID} [data-action='popout']`)?.click();
        return { ...ctx, popup };
    }
    const popupName = (popup: { win: Window }): string => popup.win.document.querySelector("#fi-card [data-role='code']")?.textContent ?? "";

    test("迴歸：富果換股時彈出視窗仍跟著切換", async () => {
        const { env, doc, popup } = await openPopup();
        assert.match(popupName(popup), /^2330/);
        setHidden(env, true);
        setStockOnPage(doc, "2454", "聯發科");
        await waitFor(() => popupName(popup).startsWith("2454"), 3000);
    });

    test("沒有彈出視窗時，背景分頁停止監看；恢復可見後繼續", async () => {
        const { env, doc, app } = setup();
        await app.start();
        setHidden(env, true);
        setStockOnPage(doc, "2454", "聯發科");
        await flush(600);
        assert.equal(card(doc)?.dataset.stockId, "2330");
        setHidden(env, false);
        assert.equal(card(doc)?.dataset.stockId, "2454");
    });

    test("背景中關閉彈出視窗 → 監看停止", async () => {
        const { env, doc, app, popup } = await openPopup();
        setHidden(env, true);
        popup.setClosed(true);
        app.tick();
        setStockOnPage(doc, "2454", "聯發科");
        await flush(600);
        assert.equal(card(doc)?.dataset.stockId, "2330");
    });

    test("在彈出視窗按重新整理（變成空白頁）→ 重新建立內容", async () => {
        const { app, popup } = await openPopup();
        popup.win.document.body.innerHTML = "";
        app.tick();
        assert.match(popupName(popup), /^2330/);
    });

    test("在彈出視窗寫筆記：頁面更新期間文字與焦點都保留，離開輸入框後儲存", async () => {
        const { doc, fake, app, popup } = await openPopup();
        const popupWin = popup.win as Window & typeof globalThis;
        const areaIn = (): HTMLTextAreaElement | null => popupWin.document.querySelector("#fi-card textarea");
        popupWin.document.querySelector<HTMLElement>("#fi-card [data-action='toggle-note']")?.click();
        const area = areaIn();
        assert.ok(area);
        assert.equal(popupWin.document.activeElement, area);
        area.value = "在彈出視窗輸入";
        area.dispatchEvent(new popupWin.Event("input", { bubbles: true }));
        const price = doc.querySelector(".fi-section[data-section='rating'] [data-role='meta']");
        assert.ok(price);
        price.textContent = "內容更新";
        app.tick();
        await flush(150);
        assert.equal(popupWin.document.querySelector(".fi-section[data-section='rating'] [data-role='meta']")?.textContent, "內容更新");
        assert.equal(areaIn(), area);
        assert.equal(area.value, "在彈出視窗輸入");
        assert.equal(popupWin.document.activeElement, area);
        area.dispatchEvent(new popupWin.FocusEvent("focusout", { bubbles: true }));
        await waitFor(() => fake.local.get("fi.note.2330") === "在彈出視窗輸入", 400);
    });

    test("工具列：彈出期間顯示「收回」並停用位置與開關；按下後關閉視窗、恢復頁面卡片", async () => {
        const { env, doc, popup } = await openPopup();
        popup.win.close = () => popup.setClosed(true);
        const popout = doc.querySelector<HTMLElement>(`#${TOOLBAR_ID} [data-action='popout']`);
        const position = doc.querySelector<HTMLButtonElement>(`#${TOOLBAR_ID} [data-position='left']`);
        const toggle = doc.querySelector<HTMLInputElement>(`#${TOOLBAR_ID} [data-action='visible']`);
        assert.match(popout?.textContent ?? "", /收回/);
        assert.equal(position?.disabled, true);
        assert.match(position?.title ?? "", /彈出視窗/);
        assert.equal(toggle?.disabled, true);
        assert.equal(card(doc)?.hidden, true);

        popout?.click();
        assert.equal(popup.win.closed, true);
        assert.match(popout?.textContent ?? "", /彈出/);
        assert.equal(position?.disabled, false);
        assert.equal(card(doc)?.hidden, false);
        assert.equal(env.document.querySelectorAll(`#${CARD_ID}`).length, 1);
    });
});

// ============================================================================
// 省請求、自動更新、最近瀏覽
// ============================================================================

const datasetCount = (fake: FakeChromeControl): number => fake.sent.filter((m) => m?.type === "dataset").length;

describe("App：資訊卡關閉時不載入資料", () => {
    test("關閉中換股不送出任何資料請求；打開後才載入目前這檔", async () => {
        const { doc, fake, app } = setup({ local: { [LOCAL_KEYS.visible]: false } });
        await app.start();
        setStockOnPage(doc, "2454", "聯發科");
        app.tick();
        await flush(20);
        assert.equal(datasetCount(fake), 0);
        assert.equal(card(doc)?.hidden, true);

        await app.settings.update({ visible: true });
        await waitFor(() => allSettled(doc), 3000);
        assert.ok(datasetCount(fake) > 0);
        assert.ok(fake.sent.filter((m) => m?.type === "dataset").every((m) => m.stockId === "2454"));
    });

    test("關閉中按「彈出」→ 開始載入並顯示在彈出視窗", async () => {
        const { env, doc, fake, app } = setup({ local: { [LOCAL_KEYS.visible]: false } });
        const popup = fakePopupWindow();
        env.window.open = (() => popup.win) as typeof window.open;
        await app.start();
        assert.equal(datasetCount(fake), 0);
        doc.querySelector<HTMLElement>(`#${TOOLBAR_ID} [data-action='popout']`)?.click();
        await waitFor(() => popup.win.document.querySelectorAll("#fi-card .fi-kpi").length > 0, 3000);
        assert.equal(card(doc)?.hidden, true);
    });
});

describe("App：自動更新", () => {
    const TWENTY_HOURS = 20 * 3_600_000;
    /** new Date() 不受 Date.now 替身影響，因此以縮短的「上次載入時間」模擬：讓載入發生在過去 */
    async function startInPast(local?: Record<string, unknown>): Promise<Ctx> {
        const ctx = setup({ local });
        const RealDate = Date;
        const past = RealDate.now() - TWENTY_HOURS;
        class PastDate extends RealDate {
            constructor(...args: [] | [number | string]) {
                if (args.length === 0) super(past);
                else super(args[0]);
            }
        }
        globalThis.Date = PastDate as DateConstructor;
        try {
            await ctx.app.start();
            await waitFor(() => allSettled(ctx.doc), 3000);
        } finally {
            globalThis.Date = RealDate;
        }
        return ctx;
    }

    test("分頁恢復可見且資料已過期 → 以 force=false 重新載入並保留原內容", async () => {
        const { env, doc, fake } = await startInPast();
        const before = datasetCount(fake);
        setHidden(env, true);
        setHidden(env, false);
        assert.ok(datasetCount(fake) > before);
        assert.ok(fake.sent.filter((m) => m?.type === "dataset").every((m) => m.force === false));
        assert.equal(doc.querySelectorAll(`#${CARD_ID} .fi-skel`).length, 0);
        await waitFor(() => card(doc)?.querySelector("[aria-busy='true']") === null, 3000);
    });

    test("跨日後，開著的分頁在下一次檢查時更新；之後不重複", async () => {
        const { fake, app } = await startInPast();
        const before = datasetCount(fake);
        app.tick();
        const after = datasetCount(fake);
        // 20 小時前可能仍是同一天（台北 20:00 之後）
        const crossed = new Date(Date.now() - TWENTY_HOURS + 8 * 3_600_000).getUTCDate() !== new Date(Date.now() + 8 * 3_600_000).getUTCDate();
        assert.equal(after > before, crossed);
        app.tick();
        assert.equal(datasetCount(fake), after);
    });

    test("設定關閉自動更新 → 不重新載入", async () => {
        const { env, fake } = await startInPast({ [LOCAL_KEYS.autoRefresh]: false });
        const before = datasetCount(fake);
        setHidden(env, true);
        setHidden(env, false);
        await flush(20);
        assert.equal(datasetCount(fake), before);
    });

    test("資料仍新 → 切換分頁不重新載入", async () => {
        const { env, doc, fake, app } = setup();
        await app.start();
        await waitFor(() => allSettled(doc), 3000);
        const before = datasetCount(fake);
        setHidden(env, true);
        setHidden(env, false);
        await flush(20);
        assert.equal(datasetCount(fake), before);
    });
});

describe("App：最近瀏覽", () => {
    test("畫面代碼穩定約 2 秒後才記錄；一閃而過的不記", async () => {
        const { doc, fake, app } = setup();
        await app.start();
        app.tick();
        setStockOnPage(doc, "2454", "聯發科");
        app.tick();
        await flush(10);
        assert.equal(fake.local.get(LOCAL_KEYS.recentStocks), undefined);
        withClockAhead(RECENT_STABLE_MS + 100, () => app.tick());
        await waitFor(() => fake.local.has(LOCAL_KEYS.recentStocks), 1000);
        assert.deepEqual(fake.local.get(LOCAL_KEYS.recentStocks), [{ code: "2454", name: "聯發科" }]);
    });
});

describe("App：比較", () => {
    test("由資訊卡開啟比較視窗，預先加入目前這檔", async () => {
        const { doc, app } = setup();
        await app.start();
        await waitFor(() => allSettled(doc), 3000);
        card(doc)?.querySelector<HTMLElement>("[data-action='toggle-more']")?.click();
        card(doc)?.querySelector<HTMLElement>("[data-action='compare']")?.click();
        const modal = doc.getElementById("fi-compare-modal");
        assert.ok(modal);
        assert.match(modal.textContent ?? "", /2330/);
        app.stop();
    });
});

describe("App：設定按鈕", () => {
    const optionsSent = (fake: FakeChromeControl): number => fake.sent.filter((m) => m?.type === "openOptions").length;

    test("訊息遺失一次 → 自動重試，沒有錯誤提示", async () => {
        const { doc, fake, app } = setup();
        await app.start();
        await waitFor(() => allSettled(doc), 3000);
        fake.failNextMessage("The message port closed before a response was received.");
        doc.querySelector<HTMLElement>(`#${TOOLBAR_ID} [data-action='options']`)?.click();
        await waitFor(() => optionsSent(fake) === 2, 1000);
        await flush(10);
        assert.doesNotMatch(statusText(doc), /無法開啟/);
    });

    test("仍然失敗 → 狀態列提示；資訊卡關閉時改用頁面提示條", async () => {
        const { doc, fake, app } = setup();
        fake.setHandler((message) => (message.type === "openOptions" ? { ok: false, error: "boom" } : backgroundHandler(message)));
        await app.start();
        await waitFor(() => allSettled(doc), 3000);
        const button = doc.querySelector<HTMLElement>(`#${TOOLBAR_ID} [data-action='options']`);
        button?.click();
        await waitFor(() => /無法開啟設定頁/.test(statusText(doc)), 1000);

        await app.settings.update({ visible: false });
        button?.click();
        await waitFor(() => /無法開啟設定頁/.test(doc.getElementById("fi-notice")?.textContent ?? ""), 1000);
    });
});

describe("App：筆記", () => {
    test("離開頁面（pagehide）時立即儲存", async () => {
        const { env, doc, fake, app } = setup();
        await app.start();
        const area = (): HTMLTextAreaElement | null => doc.querySelector("#fi-memo textarea");
        await waitFor(() => area()?.readOnly === false, 3000);
        const el = area();
        assert.ok(el);
        el.value = "法說會 11/20";
        el.dispatchEvent(new env.window.Event("input", { bubbles: true }));
        assert.equal(fake.local.get("fi.note.2330"), undefined, "debounced");
        env.window.dispatchEvent(new env.window.Event("pagehide"));
        await flush(5);
        assert.equal(fake.local.get("fi.note.2330"), "法說會 11/20");
    });

    test("其他分頁修改自選與筆記 → 即時反映", async () => {
        const { doc, app } = setup();
        await app.start();
        await waitFor(() => doc.querySelector<HTMLTextAreaElement>("#fi-memo textarea")?.readOnly === false, 3000);
        await chrome.storage.local.set({ [LOCAL_KEYS.watchlist]: [{ code: "2330", name: "台積電" }], "fi.note.2330": "來自其他分頁" });
        await waitFor(() => doc.querySelector<HTMLTextAreaElement>("#fi-memo textarea")?.value === "來自其他分頁", 1000);
        assert.equal(card(doc)?.querySelector("[data-role='watch']")?.getAttribute("aria-pressed"), "true");
    });
});

describe("App：區塊排序與隱藏設定", () => {
    test("設定頁變更後立即套用", async () => {
        const { doc, app } = setup();
        await app.start();
        const ids = (): string[] => [...(card(doc)?.querySelectorAll<HTMLElement>(".fi-section") ?? [])].map((s) => s.dataset.section ?? "");
        await chrome.storage.local.set({ [LOCAL_KEYS.sectionOrder]: ["rating", "basic"], [LOCAL_KEYS.hiddenSections]: ["major"] });
        await waitFor(() => !ids().includes("major"), 1000);
        assert.ok(ids().indexOf("rating") < ids().indexOf("basic"));
    });
});

// ============================================================================
// 快捷鍵與整合器對話框
// ============================================================================

describe("App：快捷鍵與整合器搜尋視窗", () => {
    test("搜尋視窗開著時按 Alt+Q → 先關閉視窗再聚焦富果搜尋框", async () => {
        const { env, doc, app } = setup();
        await app.start();
        doc.querySelector<HTMLElement>(`#${TOOLBAR_ID} [data-action='search']`)?.click();
        const modal = doc.getElementById("fi-search-modal");
        assert.ok(modal?.isConnected, "integrator search modal open");

        const event = new env.window.KeyboardEvent("keydown", { key: "q", code: "KeyQ", altKey: true, bubbles: true, cancelable: true });
        doc.body.dispatchEvent(event);
        assert.equal(event.defaultPrevented, true);
        assert.equal(doc.getElementById("fi-search-modal"), null, "modal closed first");
        assert.equal(doc.activeElement, doc.querySelector("input.search-bar__input"));
        // 焦點延遲設定（setTimeout 0）不應把焦點搶回已關閉的對話框
        await flush(10);
        assert.equal(doc.activeElement, doc.querySelector("input.search-bar__input"));
    });

    test("頁面沒有富果搜尋框 → 改開整合器搜尋視窗", async () => {
        const { env, doc, app } = setup();
        doc.querySelectorAll("input.search-bar__input, header input[type='search'], #ember14").forEach((el) => el.remove());
        await app.start();
        doc.body.dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "q", code: "KeyQ", altKey: true, bubbles: true, cancelable: true }));
        assert.ok(doc.getElementById("fi-search-modal"));
    });
});

// ============================================================================
// 其他分頁 / 設定頁變更區塊展開狀態
// ============================================================================

describe("App：chrome.storage 的 fi.sections 變更", () => {
    test("其他 context 寫入 fi.sections → 套用到目前的卡片", async () => {
        const { doc, app } = setup();
        await app.start();
        const body = (id: string): HTMLElement | null => card(doc)?.querySelector<HTMLElement>(`.fi-section[data-section="${id}"] .fi-section__body`) ?? null;
        const expanded = (id: string): string | null | undefined => card(doc)?.querySelector(`.fi-section[data-section="${id}"] .fi-section__header`)?.getAttribute("aria-expanded");
        assert.equal(body("basic")?.hidden, false);
        assert.equal(body("capacity")?.hidden, true);

        await chrome.storage.local.set({ [LOCAL_KEYS.sections]: { basic: false, capacity: true } });
        await waitFor(() => body("basic")?.hidden === true, 500);
        assert.equal(expanded("basic"), "false");
        assert.equal(body("capacity")?.hidden, false);
        assert.equal(expanded("capacity"), "true");
        assert.deepEqual(app.settings.get().sections, { basic: false, capacity: true });

        // 設定頁「重設」：移除 → 全部回到預設
        await chrome.storage.local.remove(LOCAL_KEYS.sections);
        await waitFor(() => body("basic")?.hidden === false, 500);
        assert.equal(body("capacity")?.hidden, true);
    });
});

// ============================================================================
// 主題 auto：背景亮度檢查頻率
// ============================================================================

describe("App：主題 auto 且沒有深色標記時的背景檢查", () => {
    test("getComputedStyle 檢查最多每 15 秒一次；背景變深後於下一次檢查切換為深色", async () => {
        const { env, doc, app } = setup();
        const realGcs = env.window.getComputedStyle.bind(env.window);
        let calls = 0;
        let dark = false;
        env.window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
            calls++;
            const style = realGcs(el, pseudo ?? undefined);
            if (!dark) return style;
            return new Proxy(style, { get: (t, p) => (p === "backgroundColor" ? "rgb(18, 18, 18)" : Reflect.get(t, p)) });
        }) as typeof window.getComputedStyle;

        await app.start();
        assert.equal(app.settings.get().theme, "auto");
        assert.equal(doc.documentElement.getAttribute("data-fi-theme"), "light");
        const afterStart = calls;
        assert.ok(afterStart > 0, "checked once at start");

        dark = true;
        // 主題檢查每 1.5 秒一次，但背景檢查要等 15 秒
        for (const ahead of [2_000, 5_000, 10_000, 14_000]) {
            withClockAhead(ahead, () => app.tick());
            assert.equal(calls, afterStart, `no getComputedStyle at +${ahead}ms`);
            assert.equal(doc.documentElement.getAttribute("data-fi-theme"), "light");
        }

        withClockAhead(16_000, () => app.tick());
        assert.ok(calls > afterStart, "background re-checked after 15s");
        assert.equal(doc.documentElement.getAttribute("data-fi-theme"), "dark");

        const afterSecond = calls;
        withClockAhead(20_000, () => app.tick());
        assert.equal(calls, afterSecond, "next check waits another 15s");
    });

    test("有深色標記時完全不呼叫 getComputedStyle", async () => {
        const { env, doc, app } = setup();
        (doc.querySelector(".body") ?? doc.body).classList.add("dark-theme");
        let calls = 0;
        const realGcs = env.window.getComputedStyle.bind(env.window);
        env.window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
            calls++;
            return realGcs(el, pseudo ?? undefined);
        }) as typeof window.getComputedStyle;
        await app.start();
        withClockAhead(20_000, () => app.tick());
        assert.equal(doc.documentElement.getAttribute("data-fi-theme"), "dark");
        assert.equal(calls, 0);
    });
});
