/**
 * 資訊卡（InfoCard）v2.2.0 新增行為：延後載入、區塊排序與隱藏、展開才載入、部分失敗、
 * 選用功能、保留內容的重新整理、狀態列日期、自選、筆記、複製與匯出。
 */
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { ALL_OPEN, CTX_2330, CTX_2454, DATA_2330, NOW, RELATED, SECTION_IDS, cleanup, hms, meta, setup } from "../helpers/card";
import type { Harness } from "../helpers/card";
import { flush, waitFor } from "../helpers/dom";
import { NOTE_SAVE_DELAY_MS, timeText } from "../../src/content/card";
import { ApiError } from "../../src/content/api";
import { SECTIONS } from "../../src/content/sections";
import { TTL } from "../../src/shared/constants";
import type { DatasetName } from "../../src/shared/messages";

afterEach(cleanup);

const names = (h: Harness, from = 0): DatasetName[] => h.calls.slice(from).map((c) => c.name);
const order = (h: Harness): string[] => [...h.el().querySelectorAll<HTMLElement>(".fi-section")].map((s) => s.dataset.section ?? "");
const denied = (): ApiError => new ApiError("尚未啟用", "permission");
const role = (h: Harness, name: string): HTMLElement => {
    const el = h.el().querySelector<HTMLElement>(`[data-role='${name}']`);
    assert.ok(el, name);
    return el;
};

describe("資訊卡關閉時延後載入", () => {
    test("只記住個股；打開後才載入，且不重複載入", async () => {
        const h = setup({ settings: { visible: false } });
        h.card.load(CTX_2330);
        h.card.load(CTX_2454);
        assert.equal(h.calls.length, 0);
        assert.equal(role(h, "status").textContent, "");

        h.settings.visible = true;
        h.card.applySettings(h.settings);
        assert.ok(h.calls.length > 0);
        assert.ok(h.calls.every((c) => c.stockId === "2454"));
        const count = h.calls.length;
        h.card.applySettings(h.settings);
        assert.equal(h.calls.length, count);
    });

    test("彈出視窗開啟（suppressed）時即使資訊卡關閉也載入", () => {
        const h = setup({ settings: { visible: false } });
        h.card.load(CTX_2330);
        h.card.setSuppressed(true);
        assert.ok(h.calls.length > 0);
        assert.equal(h.el().hidden, true);
    });
});

describe("展開才載入的區塊", () => {
    const lazyClosed = { settings: { sections: { ...ALL_OPEN, etf: false, capacity: false } } };

    test("收合時不請求；第一次展開才載入，再次開關不重複請求", async () => {
        const h = setup(lazyClosed);
        h.card.load(CTX_2330);
        await h.resolveAll();
        assert.equal(h.state("etf"), "idle");
        assert.ok(!names(h).includes("etf") && !names(h).includes("capacity"));
        assert.equal(h.status().textContent, `更新於 ${hms(NOW.getTime() - 5_000)}`, "idle sections do not block the final status");

        const header = ".fi-section[data-section='etf'] .fi-section__header";
        h.click(header);
        assert.equal(h.state("etf"), "loading");
        assert.ok(h.section("etf").querySelector(".fi-skel"));
        assert.deepEqual(
            h.calls.filter((c) => c.name === "etf").map((c) => c.force),
            [false]
        );
        await h.resolve("etf");
        assert.equal(h.state("etf"), "ready");
        h.click(header);
        h.click(header);
        assert.equal(names(h).filter((n) => n === "etf").length, 1);
    });

    test("由其他分頁的設定展開也會載入", () => {
        const h = setup(lazyClosed);
        h.card.load(CTX_2330);
        h.card.applySectionStates(ALL_OPEN);
        assert.ok(names(h).includes("etf") && names(h).includes("capacity"));
    });

    test("失敗後重試；重新整理時已收合的區塊等下次展開再抓最新資料", async () => {
        const h = setup(lazyClosed);
        h.card.load(CTX_2330);
        await h.resolveAll();
        const header = ".fi-section[data-section='capacity'] .fi-section__header";
        h.click(header);
        await h.reject("capacity", new Error("x"));
        assert.equal(h.state("capacity"), "error");
        assert.match(h.status().textContent ?? "", /1 個區塊載入失敗/);
        h.click(".fi-section[data-section='capacity'] [data-action='retry']");
        await h.resolve("capacity");
        assert.equal(h.state("capacity"), "ready");

        h.click(header);
        const before = h.calls.length;
        h.click("[data-action='refresh']");
        assert.ok(!names(h, before).includes("capacity"));
        assert.equal(h.state("capacity"), "idle");
        await h.resolveAll();
        h.click(header);
        const last = h.calls.at(-1);
        assert.equal(last?.name, "capacity");
        assert.equal(last?.force, true, "opened after a forced refresh: must not show older cached data");
        assert.equal(last?.freshAfter, NOW.getTime());
    });
});

describe("收合後沒有重抓的區塊不影響狀態列時間", () => {
    for (const stale of [true, false]) {
        test(`${stale ? "離線快取" : "一般快取"}的股利區塊收合後重新整理 → 只看這次取得的資料`, async () => {
            const h = setup();
            h.card.load(CTX_2330);
            await h.resolveAll({ meta: (n) => (n === "dividends" ? meta(3_600_000, stale) : meta()) });
            assert.match(h.status().textContent ?? "", stale ? /網路異常/ : /快取資料/);
            h.click(".fi-section[data-section='dividend'] .fi-section__header");
            h.clock.ms += 7_200_000;
            const before = h.calls.length;
            h.click("[data-action='refresh']");
            assert.ok(!names(h, before).includes("dividends"));
            await h.resolveAll({ meta: () => ({ fetchedAt: h.clock.ms, stale: false }) });
            assert.equal(h.status().textContent, `更新於 ${hms(h.clock.ms)}`);
            assert.ok(!h.status().classList.contains("fi-card__status--warn"));
        });
    }
});

describe("區塊排序與隱藏", () => {
    test("依設定排序；隱藏的區塊不建立也不載入專屬資料，摘要不列出它的項目", async () => {
        const h = setup({ settings: { sectionOrder: ["rating", "basic"], hiddenSections: ["major", "capacity"] } });
        h.card.load(CTX_2330);
        assert.ok(order(h).indexOf("rating") < order(h).indexOf("basic"));
        assert.ok(!order(h).includes("major") && !order(h).includes("capacity"));
        assert.equal(order(h).length, SECTIONS.length - 2);
        assert.ok(!names(h).includes("major") && !names(h).includes("capacity"));
        await h.resolveAll();
        assert.ok(!h.summary().some(([label]) => label === "主1"));
        assert.ok(h.summary().some(([label]) => label === "本益比"));
    });

    test("隱藏財務指標：仍由其他區塊載入的資料不產生點了沒反應的摘要按鈕", async () => {
        const h = setup({ settings: { hiddenSections: ["finance"] } });
        h.card.load(CTX_2330);
        await h.resolveAll();
        for (const chip of h.el().querySelectorAll<HTMLElement>(".fi-summary__item")) assert.ok(h.section(chip.dataset.section ?? ""));
        // 其他視窗（彈出視窗）可能還留著舊按鈕：點了不出錯
        const target = h.doc.createElement("button");
        target.dataset.action = "goto";
        target.dataset.section = "finance";
        assert.doesNotThrow(() => h.card.handleAction(target, new h.env.window.MouseEvent("click")));
    });

    test("執行中變更：移動既有節點、移除隱藏的、只載入新顯示的", async () => {
        const h = setup({ settings: { hiddenSections: ["capacity"] } });
        h.card.load(CTX_2330);
        await h.resolveAll();
        const basic = h.section("basic");
        const before = h.calls.length;
        h.settings.sectionOrder = ["related", "basic"];
        h.settings.hiddenSections = ["major"];
        h.card.applyLayout();
        assert.equal(h.section("basic"), basic, "existing sections are moved, not rebuilt");
        assert.equal(h.state("basic"), "ready");
        assert.ok(order(h).indexOf("related") < order(h).indexOf("basic"));
        assert.ok(!order(h).includes("major"));
        assert.deepEqual(names(h, before), ["capacity"]);
        assert.ok(!h.summary().some(([label]) => label === "主1"));
        await h.resolveAll();
        assert.equal(h.state("capacity"), "ready");
        h.settings.sectionOrder = [];
        h.settings.hiddenSections = [];
        h.card.applyLayout();
        assert.deepEqual(order(h), SECTION_IDS);
    });

    test("載入中隱藏區塊：稍後到達的結果不影響狀態列", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        h.settings.hiddenSections = ["capacity"];
        h.card.applyLayout();
        await h.reject("capacity", new Error("x"));
        await h.resolveAll();
        assert.equal(h.status().textContent, `更新於 ${hms(NOW.getTime() - 5_000)}`);
        assert.equal(h.el().querySelector("[data-action='refresh']")?.getAttribute("aria-busy"), "false");
    });
});

describe("選用功能", () => {
    test("未授權 → 區塊與標籤都不顯示、不算失敗；重新檢查後出現", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        const holders = h.section("holders");
        assert.ok(holders.hasAttribute("data-probing"), "hidden until we know it is allowed");
        for (const name of ["alerts", "holders", "announcements"] as const) await h.reject(name, denied());
        await h.resolveAll();
        assert.equal(h.state("holders"), "empty");
        assert.equal(h.state("announcements"), "empty");
        assert.equal(role(h, "badges").innerHTML, "");
        assert.equal(h.status().textContent, `更新於 ${hms(NOW.getTime() - 5_000)}`);

        const before = h.calls.length;
        h.card.recheckFeatures();
        assert.deepEqual(names(h, before).sort(), ["alerts", "announcements", "holders"]);
        await h.resolve("holders", { data: { weeks: [{ date: "2026-10-30", holders: 2_000_000, over1000Count: 1500, over1000Pct: 85, over400Pct: 88, retailPct: 6 }] } });
        await h.reject("announcements", denied());
        await h.resolve("alerts", { data: { disposal: null, attention: { date: "2026-11-04", reason: "週轉率過高" }, disposalFailed: false, failed: 0 } });
        assert.equal(h.state("holders"), "ready");
        assert.ok(!holders.hasAttribute("data-probing"));
        assert.equal(h.state("announcements"), "empty");
        assert.match(role(h, "badges").textContent ?? "", /注意/);
    });

    test("收合中的選用功能區塊也先載入，未授權時才不會留下點了就消失的標題", () => {
        const h = setup({ settings: { sections: {} } });
        h.card.load(CTX_2330);
        assert.ok(names(h).includes("announcements"));
    });

    test("處置資訊載入失敗 → 明確標示無法確認", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        await h.reject("alerts", new ApiError("HTTP 500", "http-500"));
        assert.match(role(h, "badges").textContent ?? "", /無法確認/);
    });
});

describe("部分失敗", () => {
    test("基本資料失敗：用到它的區塊各自提示；重試一次後全部恢復", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        await h.reject("basic", new ApiError("HTTP 500", "http-500"));
        await h.resolveAll();
        assert.equal(h.state("basic"), "ready");
        assert.match(h.section("basic").querySelector(".fi-partial")?.textContent ?? "", /基本資料.*重試/);
        assert.ok(h.section("finance").querySelector(".fi-partial"));
        assert.match(h.status().textContent ?? "", /個區塊部分資料載入失敗/);
        assert.ok(h.status().classList.contains("fi-card__status--warn"));

        const before = h.calls.length;
        h.click(".fi-section[data-section='basic'] [data-action='retry']");
        assert.deepEqual(names(h, before), ["basic"]);
        assert.equal(h.state("basic"), "ready", "existing content stays during the retry");
        await h.resolve("basic");
        assert.equal(h.el().querySelectorAll(".fi-partial").length, 0);
        assert.match(h.section("finance").textContent ?? "", /兆/, "market cap appears in the finance section too");
        assert.equal(h.status().textContent, `更新於 ${hms(NOW.getTime() - 5_000)}`);
    });

    test("主力買賣部分區間失敗：摘要保留「主1 暫缺」，重試沿用已取得的部分", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        const fetchedAt = NOW.getTime() - 60_000;
        await h.resolve("major", { data: { periods: [null, ...DATA_2330.major.periods.slice(1)], failedDays: [1] }, meta: { fetchedAt, stale: false } });
        assert.deepEqual(h.summary()[0], ["主1", "暫缺", "fi-flat"]);
        await h.resolveAll();
        const before = h.calls.length;
        h.click(".fi-section[data-section='major'] [data-action='retry']");
        assert.deepEqual(
            h.calls.slice(before).map((c) => [c.name, c.force, c.freshAfter]),
            [["major", true, fetchedAt]]
        );
        await h.resolve("major");
        assert.equal(h.summary()[0]?.[1], "-21.73%");
        assert.equal(h.section("major").querySelector("[data-action='retry']"), null);
    });

    test("重試按鈕消失後，鍵盤焦點移到區塊標題", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        await h.reject("capacity", new Error("x"));
        await h.resolveAll();
        h.section("capacity").querySelector<HTMLElement>("[data-action='retry']")?.focus();
        h.click(".fi-section[data-section='capacity'] [data-action='retry']");
        await h.resolve("capacity");
        assert.equal(h.doc.activeElement, h.section("capacity").querySelector(".fi-section__header"));
    });
});

describe("重新整理同一檔股票", () => {
    test("保留捲動位置、展開的清單、分類與焦點；內容相同時不重建節點", async () => {
        const h = setup({ related: RELATED });
        h.card.load(CTX_2330);
        await h.resolveAll();
        h.click("[data-action='expand'][data-target='fi-more-concept']");
        h.click(".fi-cat__head");
        const refresh = h.el().querySelector<HTMLElement>("[data-action='refresh']");
        refresh?.focus();
        h.el().scrollTop = 1500;
        const nodes = [...h.el().querySelectorAll(".fi-section__body > *")];

        h.click("[data-action='refresh']");
        await h.resolveAll();
        assert.equal(h.el().scrollTop, 1500);
        assert.equal(h.doc.activeElement, refresh);
        assert.equal(h.el().querySelector<HTMLElement>("#fi-more-concept")?.hidden, false);
        assert.equal(h.el().querySelector(".fi-cat__head")?.getAttribute("aria-expanded"), "false");
        assert.deepEqual([...h.el().querySelectorAll(".fi-section__body > *")].map((n, i) => n === nodes[i]), nodes.map(() => true));
    });

    test("內容改變時只更新不同的部分，展開狀態與聚焦的連結保留", async () => {
        const h = setup({ related: RELATED });
        h.card.load(CTX_2330);
        await h.resolveAll();
        h.click("[data-action='expand'][data-target='fi-more-concept']");
        const chip = h.section("basic").querySelector<HTMLElement>("[data-action='category'][data-name='晶圓代工']");
        chip?.focus();
        h.click("[data-action='refresh']");
        await h.resolveAll({ data: { ...DATA_2330, concept: ["全新概念", ...DATA_2330.concept] } });
        assert.match(h.section("basic").textContent ?? "", /全新概念/);
        assert.equal(h.el().querySelector<HTMLElement>("#fi-more-concept")?.hidden, false);
        assert.equal(h.el().querySelector("[data-target='fi-more-concept']")?.textContent, "收合");
        assert.equal(h.doc.activeElement, chip);
    });

    test("更新失敗：保留先前內容並提示，時間仍顯示舊資料的時間", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        await h.resolveAll();
        h.clock.ms += 60_000;
        h.click("[data-action='refresh']");
        await h.reject("capacity", new Error("offline"));
        await h.resolveAll();
        assert.equal(h.state("capacity"), "ready");
        assert.match(h.section("capacity").textContent ?? "", /位置/);
        assert.ok(h.section("capacity").querySelector(".fi-partial [data-action='retry']"));
        assert.match(h.status().textContent ?? "", /1 個區塊載入失敗/);
    });

    test("連按重新整理不重複發出請求", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        await h.resolveAll();
        h.click("[data-action='refresh']");
        const count = h.calls.length;
        h.click("[data-action='refresh']");
        assert.equal(h.calls.length, count);
    });

    test("refreshIfStale：載入中、未過期、關閉自動更新時都不動作", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        const count = h.calls.length;
        h.clock.ms += TTL.chip + 1;
        h.card.refreshIfStale();
        assert.equal(h.calls.length, count, "still loading");
        await h.resolveAll();
        h.settings.autoRefresh = false;
        h.card.refreshIfStale();
        assert.equal(h.calls.length, count, "disabled");
        h.settings.autoRefresh = true;
        h.card.refreshIfStale(true);
        assert.equal(h.calls.length, count, "same day");
        const status = h.status().textContent;
        h.card.refreshIfStale();
        assert.ok(h.calls.length > count);
        assert.ok(h.calls.slice(count).every((c) => !c.force && c.freshAfter === undefined));
        assert.equal(h.status().textContent, status, "silent");
    });
});

describe("沒有變化時不碰 DOM", () => {
    test("股價不變、重複套用相同資料 → 沒有任何 DOM 變動", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        await h.resolveAll();
        const observer = new h.env.window.MutationObserver(() => undefined);
        observer.observe(h.el(), { childList: true, subtree: true, characterData: true, attributes: true });
        h.clock.ms += 60_000;
        h.card.syncPrice(h.price.value);
        h.card.ensureMounted();
        h.card.setSuppressed(false);
        await flush();
        assert.equal(observer.takeRecords().length, 0);
        observer.disconnect();
    });

    test("股價變動：聚焦中的摘要按鈕保留焦點，且只更新文字", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        await h.resolveAll();
        const chip = h.el().querySelector<HTMLElement>(".fi-summary__item[data-section='rating']");
        chip?.focus();
        const before = chip?.textContent;
        h.price.value = 1000;
        h.card.syncPrice(1000);
        await flush();
        assert.equal(h.doc.activeElement, chip);
        assert.notEqual(chip?.textContent, before);
    });
});

describe("狀態列時間", () => {
    const now = new Date("2026-12-23T01:00:00Z"); // 台北 09:00
    const cases: Array<[string, string, string]> = [
        ["今天", "2026-12-23T00:05:06Z", "08:05:06"],
        ["昨天（UTC 同一天、台北不同天）", "2026-12-22T15:59:00Z", "12/22 23:59"],
        ["台北已跨日", "2026-12-22T16:00:00Z", "00:00:00"],
        ["去年", "2025-12-23T01:00:00Z", "2025/12/23 09:00"],
    ];
    for (const [title, iso, expected] of cases) {
        test(`${title} → ${expected}`, () => assert.equal(timeText(new Date(iso).getTime(), now), expected));
    }

    test("5 天前的離線快取顯示日期，且只取離線資料的時間", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        const day = 86_400_000;
        await h.resolveAll({ meta: (n) => (n === "market" ? meta(5 * day, true) : n === "ratings" ? meta(6 * day) : meta()) });
        assert.equal(h.status().textContent, "⚠ 網路異常，部分資料為離線快取（10/31 12:59）".replace("12:59", timeText(NOW.getTime() - 5 * day, NOW).slice(6)));
    });
});

describe("自選", () => {
    test("顯示目前狀態並可切換；清單已滿時提示原因", async () => {
        const h = setup();
        h.user.watchlist = ["2330"];
        h.card.load(CTX_2330);
        await h.resolveAll();
        const star = role(h, "watch");
        assert.equal(star.textContent, "★");
        assert.equal(star.getAttribute("aria-pressed"), "true");
        h.click("[data-action='toggle-watch']");
        await flush();
        assert.equal(star.textContent, "☆");
        assert.deepEqual(h.user.watchlist, []);
        assert.match(h.status().textContent ?? "", /台積電 從自選移除/);

        h.user.watchError = new Error("自選最多 300 檔");
        h.click("[data-action='toggle-watch']");
        await flush();
        assert.equal(star.textContent, "☆");
        assert.match(h.status().textContent ?? "", /自選最多 300 檔/);
    });

    test("其他分頁變更自選 → 更新星號；切換股票後重新判斷", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        await flush();
        h.user.watchlist = ["2454"];
        h.card.onUserData({ watchlist: true, recentStocks: false, notes: [] });
        await flush();
        assert.equal(role(h, "watch").textContent, "☆");
        h.card.load(CTX_2454);
        await flush();
        assert.equal(role(h, "watch").textContent, "★");
    });
});

describe("個股筆記", () => {
    const area = (h: Harness): HTMLTextAreaElement => role(h, "note") as HTMLTextAreaElement;
    const type = (h: Harness, text: string): void => {
        area(h).value = text;
        area(h).dispatchEvent(new h.env.window.Event("input", { bubbles: true }));
    };
    const blur = (h: Harness): void => void area(h).dispatchEvent(new h.env.window.FocusEvent("focusout", { bubbles: true }));
    const external = { watchlist: false, recentStocks: false, notes: ["2330"] };

    test("有筆記時自動展開；沒有時收合，按 ✎ 開啟並聚焦", async () => {
        const h = setup();
        h.user.notes.set("2330", "<b>重點</b>");
        h.card.load(CTX_2330);
        await flush();
        assert.equal(role(h, "memo").hidden, false);
        assert.equal(area(h).value, "<b>重點</b>");
        assert.match(role(h, "note-toggle").title, /已有內容/);

        h.card.load(CTX_2454);
        await flush();
        assert.equal(role(h, "memo").hidden, true);
        assert.equal(area(h).value, "");
        h.click("[data-action='toggle-note']");
        assert.equal(role(h, "memo").hidden, false);
        assert.equal(h.doc.activeElement, area(h));
    });

    test("浮動卡片捲到下方時按 ✎ → 捲回頂端，看得到筆記欄；收合時不捲動", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        await h.resolveAll();
        assert.ok(h.el().classList.contains("fi-card--floating"));
        h.el().scrollTop = 1500;
        h.click("[data-action='toggle-note']");
        assert.equal(h.el().scrollTop, 0);
        assert.equal(h.doc.activeElement, area(h));
        h.el().scrollTop = 1500;
        h.click("[data-action='toggle-note']");
        assert.equal(h.el().scrollTop, 1500);
    });

    test("嵌入的卡片按 ✎ → 筆記欄捲入可見範圍", async (t) => {
        const h = setup({ settings: { position: "default" } });
        h.card.load(CTX_2330);
        await h.resolveAll();
        const scrolled: Array<[unknown, unknown]> = [];
        t.mock.method(h.env.window.HTMLElement.prototype, "scrollIntoView", function (this: HTMLElement, options: unknown) {
            scrolled.push([this.dataset.role, options]);
        });
        h.click("[data-action='toggle-note']");
        assert.deepEqual(scrolled, [["memo", { block: "nearest" }]]);
        assert.equal(h.doc.activeElement, area(h));
        h.click("[data-action='toggle-note']");
        assert.equal(scrolled.length, 1);
    });

    test("停止輸入後自動儲存一次", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        await flush();
        type(h, "a");
        type(h, "ab");
        assert.deepEqual(h.user.saves, []);
        assert.equal(h.card.unsavedNote, "ab");
        await waitFor(() => h.user.saves.length > 0, NOTE_SAVE_DELAY_MS + 1500);
        await flush();
        assert.deepEqual(h.user.saves, [["2330", "ab"]]);
        assert.equal(role(h, "note-status").textContent, "已儲存");
        assert.equal(h.card.unsavedNote, null);
    });

    test("切換股票時立即存到原本那檔", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        await flush();
        type(h, "2330 的筆記");
        h.card.load(CTX_2454);
        await flush();
        assert.deepEqual(h.user.saves, [["2330", "2330 的筆記"]]);
        assert.equal(area(h).value, "");
        assert.equal(area(h).dataset.code, "2454");
    });

    test("輸入期間不被其他分頁的變更覆蓋；離開輸入框後以自己的內容為準", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        await flush();
        type(h, "正在輸入");
        h.user.notes.set("2330", "其他分頁");
        h.card.onUserData(external);
        await flush();
        assert.equal(area(h).value, "正在輸入");
        blur(h);
        await flush();
        assert.equal(h.user.notes.get("2330"), "正在輸入");
        assert.equal(area(h).value, "正在輸入");

        // 沒有在輸入時，其他分頁的變更直接反映
        h.user.notes.set("2330", "新內容");
        h.card.onUserData(external);
        await flush();
        assert.equal(area(h).value, "新內容");
    });

    test("儲存失敗：提示並保留未儲存的內容", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        await flush();
        h.user.saveError = new Error("QUOTA");
        const warn = console.warn;
        console.warn = () => undefined;
        try {
            type(h, "重要");
            blur(h);
            await flush();
        } finally {
            console.warn = warn;
        }
        assert.match(role(h, "note-status").textContent ?? "", /儲存失敗/);
        assert.equal(h.card.unsavedNote, "重要");
        h.user.saveError = null;
    });

    test("切換股票或移除卡片時儲存失敗：交由頁面提示，內容不會遺失", async (t) => {
        t.mock.method(console, "warn", () => undefined);
        const h = setup();
        h.card.load(CTX_2330);
        await flush();
        h.user.saveError = new Error("QUOTA");
        type(h, "想法");
        h.card.load(CTX_2454);
        await flush();
        assert.deepEqual(h.log.noteLost, [["2330", "想法"]]);
        assert.doesNotMatch(role(h, "note-status").textContent ?? "", /失敗/);
        type(h, "另一檔");
        h.card.remove();
        await flush();
        assert.deepEqual(h.log.noteLost.at(-1), ["2454", "另一檔"]);
    });

    test("重新整理資料不影響輸入中的筆記", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        await h.resolveAll();
        h.click("[data-action='toggle-note']");
        const node = area(h);
        type(h, "打到一半");
        assert.equal(h.doc.activeElement, node);
        h.click("[data-action='refresh']");
        await h.resolveAll();
        assert.equal(area(h), node);
        assert.equal(node.value, "打到一半");
        assert.equal(h.doc.activeElement, node);
    });

    test("彈出視窗送來上一檔的輸入 → 存到上一檔，不混入目前這檔", async () => {
        const h = setup();
        h.card.load(CTX_2454);
        await flush();
        const old = h.doc.createElement("textarea");
        old.dataset.role = "note";
        old.dataset.code = "2330";
        old.value = "慢一步";
        h.card.handleEdit(old, "input");
        await flush();
        assert.deepEqual(h.user.saves, [["2330", "慢一步"]]);
        assert.equal(area(h).value, "");
    });
});

describe("更多動作", () => {
    test("⋯ 展開後可比較；複製文字使用已載入的資料", async () => {
        const h = setup();
        h.card.load(CTX_2330);
        assert.equal(role(h, "more").hidden, true);
        h.click("[data-action='toggle-more']");
        assert.equal(role(h, "more").hidden, false);
        assert.equal(role(h, "more-toggle").getAttribute("aria-expanded"), "true");
        h.click("[data-action='compare']");
        assert.deepEqual(h.log.compare, ["2330"]);

        h.click("[data-action='copy-text']");
        await flush();
        assert.match(h.status().textContent ?? "", /尚未載入/);

        const written: string[] = [];
        Object.defineProperty(h.env.window.navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => void written.push(text) } });
        await h.resolveAll();
        h.click("[data-action='copy-text']");
        await flush();
        assert.equal(written.length, 1);
        assert.match(written[0] ?? "", /2330/);
        assert.match(h.status().textContent ?? "", /已複製/);
    });

    describe("公告重新整理後沒有取得", () => {
        const copy = async (h: Harness): Promise<string> => {
            let written = "";
            Object.defineProperty(h.env.window.navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => void (written = text) } });
            h.click("[data-action='copy-text']");
            await flush();
            return written;
        };
        const refreshWith = async (error: Error): Promise<Harness> => {
            const h = setup();
            h.card.load(CTX_2330);
            await h.resolveAll();
            h.clock.ms += 7_200_000;
            h.click("[data-action='refresh']");
            await h.reject("alerts", error);
            await h.resolveAll({ meta: () => ({ fetchedAt: h.clock.ms, stale: false }) });
            return h;
        };

        test("載入失敗 → 匯出寫無法確認，狀態列不計入舊公告的時間", async () => {
            const h = await refreshWith(new Error("offline"));
            assert.equal(h.status().textContent, `更新於 ${hms(h.clock.ms)}`);
            const text = await copy(h);
            assert.doesNotMatch(text, /目前查無/);
            assert.match(text, /無法確認（公告載入失敗）/);
        });

        test("授權被撤銷 → 匯出列為未載入", async () => {
            const text = await copy(await refreshWith(denied()));
            assert.doesNotMatch(text, /目前查無|無法確認/);
            assert.match(text, /未載入.*注意/);
        });

        for (const [reason, error] of [["更新失敗", new Error("offline")], ["授權被撤銷", denied()]] as const) {
            test(`重大訊息先前是空的，${reason} → 匯出列為未載入，不寫成沒有公告`, async () => {
                const h = setup({ settings: { sections: { announcements: true } } });
                h.card.load(CTX_2330);
                await h.resolveAll({ data: { ...DATA_2330, announcements: [] } });
                assert.match(await copy(h), /最近一日沒有公告/);
                h.clock.ms += 7_200_000;
                h.click("[data-action='refresh']");
                await h.reject("announcements", error);
                await h.resolveAll();
                const text = await copy(h);
                assert.doesNotMatch(text, /最近一日沒有公告/);
                assert.match(text, /未載入.*重大訊息/);
            });
        }

        test("所有資料都載入失敗 → 仍提示尚未載入，不匯出空內容", async () => {
            const h = setup();
            h.card.load(CTX_2330);
            await h.reject("alerts", new Error("offline"));
            assert.equal(await copy(h), "");
            assert.match(h.status().textContent ?? "", /尚未載入/);
        });
    });
});
