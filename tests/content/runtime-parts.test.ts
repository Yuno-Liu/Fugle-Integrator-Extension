/**
 * content script 的小型元件：就地更新 DOM（morph）、複製 / 下載（share）、頁面提示條（widgets）、
 * 工具列「更多連結」選單（toolbar）。
 */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { flush, setupFuglePage } from "../helpers/dom";
import type { DomEnv } from "../helpers/dom";
import { morphChildren, parseFragment } from "../../src/content/morph";
import { copyText, downloadCsv, safeFileName } from "../../src/content/share";
import { LINK_MENU_ID, TOOLBAR_ID, Toolbar, visibleLinkCount } from "../../src/content/toolbar";
import { NOTICE_ID, showNotice } from "../../src/content/widgets";
import { EXTERNAL_LINKS } from "../../src/shared/links";
import { defaultSettings } from "../../src/shared/settings";

let env: DomEnv;
beforeEach(() => {
    env = setupFuglePage();
});
afterEach(() => env.cleanup());

describe("morphChildren", () => {
    const morph = (before: string, after: string): HTMLElement => {
        const el = document.createElement("div");
        el.innerHTML = before;
        document.body.appendChild(el);
        morphChildren(el, parseFragment(document, after));
        return el;
    };

    const cases: Array<[string, string, string]> = [
        ["文字與屬性", '<p class="a" title="x">1</p>', '<p class="b">2</p>'],
        ["新增與移除", "<p>1</p><ul><li>a</li><li>b</li></ul>", "<h2>t</h2><ul><li>b</li></ul><p>end</p>"],
        ["由空白開始", "", "<b>x</b>y"],
        ["清空", "<b>x</b>y", ""],
        ["順序對調", '<i data-role="a">1</i><i data-role="b">2</i>', '<i data-role="b">2</i><i data-role="a">1</i>'],
        ["SVG", '<svg viewBox="0 0 1 1"><path d="M0"></path></svg>', '<svg viewBox="0 0 2 2"><path d="M1"></path><path d="M2"></path></svg>'],
    ];
    for (const [title, before, after] of cases) {
        test(`${title} → 結果與新內容相同`, () => assert.equal(morph(before, after).innerHTML, after));
    }

    test("前面插入節點時，有識別屬性的節點沿用（焦點不變）", () => {
        const el = document.createElement("div");
        el.innerHTML = '<button data-action="x">舊</button>';
        document.body.appendChild(el);
        const button = el.querySelector("button");
        button?.focus();
        morphChildren(el, parseFragment(document, '<button data-action="new">N</button><button data-action="x">新</button>'));
        assert.equal(el.children[1], button);
        assert.equal(button?.textContent, "新");
        assert.equal(document.activeElement, button);
    });

    test("輸入框中的文字不被覆蓋", () => {
        const el = document.createElement("div");
        el.innerHTML = '<textarea data-role="note"></textarea>';
        const area = el.querySelector("textarea");
        assert.ok(area);
        area.value = "輸入中";
        morphChildren(el, parseFragment(document, '<textarea data-role="note" title="t">別的</textarea>'));
        assert.equal(el.querySelector("textarea"), area);
        assert.equal(area.value, "輸入中");
        assert.equal(area.title, "t");
    });

    test("使用者拖曳輸入框改變的高度不被還原或覆寫；其他元素的 style 照常更新", () => {
        const el = document.createElement("div");
        el.innerHTML = '<textarea data-role="note" style="height: 240px;"></textarea><p style="color: red;">a</p>';
        const area = el.querySelector("textarea");
        morphChildren(el, parseFragment(document, '<textarea data-role="note"></textarea><p>b</p>'));
        assert.equal(el.querySelector("textarea"), area);
        assert.equal(area?.style.height, "240px");
        assert.equal(el.querySelector("p")?.hasAttribute("style"), false);
        morphChildren(el, parseFragment(document, '<textarea data-role="note" style="height: 90px;"></textarea>'));
        assert.equal(area?.style.height, "240px");
    });

    test("內容相同 → 沒有任何 DOM 變動", () => {
        const content = '<p class="a">1</p><ul><li data-code="1">x</li></ul>';
        const el = document.createElement("div");
        el.innerHTML = content;
        const observer = new env.window.MutationObserver(() => undefined);
        observer.observe(el, { childList: true, subtree: true, characterData: true, attributes: true });
        morphChildren(el, parseFragment(document, content));
        assert.equal(observer.takeRecords().length, 0);
        observer.disconnect();
    });
});

describe("複製與下載", () => {
    const setClipboard = (writeText: ((text: string) => Promise<void>) | null): void => {
        Object.defineProperty(env.window.navigator, "clipboard", { configurable: true, value: writeText ? { writeText } : undefined });
    };

    test("優先使用剪貼簿 API", async () => {
        const written: string[] = [];
        setClipboard(async (text) => void written.push(text));
        assert.equal(await copyText("台積電"), true);
        assert.deepEqual(written, ["台積電"]);
    });

    test("剪貼簿被拒絕 → 改用 execCommand，並還原焦點、移除暫存輸入框", async () => {
        setClipboard(async () => {
            throw new Error("NotAllowedError");
        });
        const button = document.createElement("button");
        document.body.appendChild(button);
        button.focus();
        const copied: string[] = [];
        document.execCommand = () => {
            copied.push((document.activeElement as HTMLTextAreaElement).value);
            return true;
        };
        const before = document.querySelectorAll("textarea").length;
        assert.equal(await copyText("內容"), true);
        assert.deepEqual(copied, ["內容"]);
        assert.equal(document.activeElement, button);
        assert.equal(document.querySelectorAll("textarea").length, before);
    });

    test("兩種方式都失敗 → false，不拋出例外", async () => {
        setClipboard(null);
        document.execCommand = () => {
            throw new Error("unsupported");
        };
        assert.equal(await copyText("x"), false);
    });

    test("safeFileName 移除不合法字元", () => {
        assert.equal(safeFileName('2330_台/積:電*?"<>| a.csv'), "2330_台_積_電_a.csv");
        assert.ok(safeFileName("長".repeat(500)).length <= 100);
    });

    test("downloadCsv：只有一個 BOM、檔名安全、連結用完即移除", async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const blobs: Blob[] = [];
        t.mock.method(URL, "createObjectURL", (blob: Blob) => {
            blobs.push(blob);
            return "blob:test";
        });
        const revoked = t.mock.method(URL, "revokeObjectURL", () => undefined);
        const names: string[] = [];
        document.addEventListener("click", (event) => {
            names.push((event.target as HTMLAnchorElement).download);
            event.preventDefault();
        });
        downloadCsv("a/b.csv", "代碼,2330");
        downloadCsv("c.csv", "\uFEFF代碼,2330");
        assert.deepEqual(names, ["a_b.csv", "c.csv"]);
        for (const blob of blobs) {
            const bytes = new Uint8Array(await blob.arrayBuffer());
            assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf]);
            assert.notEqual(bytes[3], 0xef);
        }
        assert.equal(document.querySelectorAll("a[download]").length, 0);
        t.mock.timers.tick(10_000);
        assert.equal(revoked.mock.callCount(), 2);
    });
});

describe("showNotice", () => {
    test("文字以純文字顯示；新的取代舊的；沒有按鈕時自動消失", (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        showNotice("第一則");
        showNotice("<b>第二則</b>", { timeoutMs: 1000 });
        const bar = document.getElementById(NOTICE_ID);
        assert.equal(document.querySelectorAll(`#${NOTICE_ID}`).length, 1);
        assert.equal(bar?.textContent, "<b>第二則</b>");
        t.mock.timers.tick(1000);
        assert.equal(document.getElementById(NOTICE_ID), null);
    });

    test("有按鈕時持續顯示，按下執行動作", (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        let runs = 0;
        const bar = showNotice("請重新整理", { action: { label: "重新整理", run: () => runs++ } });
        t.mock.timers.tick(60_000);
        assert.ok(bar.isConnected);
        bar.querySelector("button")?.click();
        assert.equal(runs, 1);
    });
});

describe("visibleLinkCount", () => {
    const cases: Array<[string, number[], number, number]> = [
        ["全部放得下就不需要選單", [50, 50, 50], 162, 3],
        ["差 1px 放不下 → 收起一個並顯示選單按鈕", [50, 50, 50], 161, 2],
        ["要保留選單按鈕的寬度", [50, 50, 50], 151, 1],
        ["一個也放不下", [50, 50], 60, 0],
        ["沒有連結", [], 0, 0],
        ["空間為負", [50], -10, 0],
    ];
    for (const [title, widths, room, expected] of cases) {
        test(title, () => assert.equal(visibleLinkCount(widths, room, 40), expected));
    }
});

describe("Toolbar：更多連結", () => {
    const ctx = { stockId: "2330", name: "台積電", market: "上市", industry: "" };
    const actions = { search: () => undefined, setPosition: () => undefined, popout: () => undefined, setVisible: () => undefined, openOptions: () => undefined };

    /** jsdom 沒有版面：每個按鈕 60px、內部控制 400px，工具列寬度可調 */
    function mountToolbar(width: number): { el: HTMLElement; more: HTMLElement } {
        const proto = env.window.HTMLElement.prototype;
        const rect = (w: number): DOMRect => ({ width: w, height: 26, top: 0, left: 0, right: w, bottom: 26, x: 0, y: 0, toJSON: () => ({}) });
        proto.getBoundingClientRect = function (this: HTMLElement) {
            if (this.matches(".fi-toolbar__controls")) return rect(400);
            return rect(this.matches(".fi-btn") ? 60 : width);
        };
        Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => width });
        const toolbar = new Toolbar(actions, () => defaultSettings());
        toolbar.ensure(ctx);
        const el = document.getElementById(TOOLBAR_ID);
        const more = el?.querySelector<HTMLElement>("[data-action='more-links']");
        assert.ok(el && more);
        return { el, more };
    }
    const hrefs = (root: ParentNode, selector: string): string[] => [...root.querySelectorAll<HTMLAnchorElement>(selector)].map((a) => a.href);
    const key = (name: string): void => void (document.activeElement ?? document.body).dispatchEvent(new env.window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));

    test("寬度足夠 → 全部直接顯示，沒有選單按鈕", () => {
        const { el, more } = mountToolbar(1200);
        assert.equal(el.querySelectorAll(".fi-toolbar__links a:not([hidden])").length, EXTERNAL_LINKS.length);
        assert.equal(more.hidden, true);
    });

    test("寬度不足 → 直接顯示的加上選單中的，等於所有啟用的連結", () => {
        const { el, more } = mountToolbar(700);
        const inline = hrefs(el, ".fi-toolbar__links a:not([hidden])");
        assert.ok(inline.length > 0 && inline.length < EXTERNAL_LINKS.length);
        assert.equal(more.hidden, false);
        more.click();
        const menu = document.getElementById(LINK_MENU_ID);
        assert.ok(menu);
        assert.equal(menu.parentElement, document.body, "outside the clipping host");
        assert.deepEqual([...inline, ...hrefs(menu, "a")], hrefs(el, ".fi-toolbar__links a"));
        for (const a of menu.querySelectorAll("a")) {
            assert.equal(a.hidden, false);
            assert.equal(a.target, "_blank");
            assert.match(a.rel, /noopener/);
        }
    });

    test("鍵盤：開啟後聚焦第一項、方向鍵循環、Esc 關閉並回到按鈕；點外面關閉", async () => {
        const { more } = mountToolbar(700);
        more.click();
        const items = [...document.querySelectorAll<HTMLElement>(`#${LINK_MENU_ID} a`)];
        assert.equal(document.activeElement, items[0]);
        assert.equal(more.getAttribute("aria-expanded"), "true");
        key("ArrowUp");
        assert.equal(document.activeElement, items.at(-1));
        key("ArrowDown");
        assert.equal(document.activeElement, items[0]);
        key("Escape");
        assert.equal(document.getElementById(LINK_MENU_ID), null);
        assert.equal(document.activeElement, more);
        assert.equal(more.getAttribute("aria-expanded"), "false");

        more.click();
        document.body.dispatchEvent(new env.window.Event("pointerdown", { bubbles: true }));
        await flush();
        assert.equal(document.getElementById(LINK_MENU_ID), null);
    });

    test("按鈕靠近畫面下緣 → 選單改放在上方，不超出畫面", () => {
        const { more } = mountToolbar(700);
        Object.defineProperty(env.window, "innerHeight", { configurable: true, value: 500 });
        Object.defineProperty(env.window.HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 138 });
        const at = (top: number): string | undefined => {
            more.getBoundingClientRect = () => ({ width: 60, height: 26, top, left: 0, right: 60, bottom: top + 26, x: 0, y: top, toJSON: () => ({}) });
            more.click();
            const placed = document.getElementById(LINK_MENU_ID)?.style.top;
            more.click();
            return placed;
        };
        assert.equal(at(75), "107px");
        assert.equal(at(470), "326px");
    });

    test("非常窄 → 改用精簡樣式，連結全部收進選單", () => {
        const { el, more } = mountToolbar(420);
        assert.ok(el.classList.contains("fi-toolbar--compact"));
        assert.equal(el.querySelectorAll(".fi-toolbar__links a:not([hidden])").length, 0);
        assert.match(more.textContent ?? "", /外部連結/);
        more.click();
        assert.equal(document.querySelectorAll(`#${LINK_MENU_ID} a`).length, EXTERNAL_LINKS.length);
    });
});
