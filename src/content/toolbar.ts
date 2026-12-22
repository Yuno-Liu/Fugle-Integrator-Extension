/**
 * ============================================================================
 * 🔘 工具列
 * ============================================================================
 *
 * 版面：[搜尋] [位置：靠左｜靠右｜嵌入] [彈出] [資訊卡 開關] [設定] ｜ [外部連結…] [更多連結 ▾]
 * - 內部控制放前面，資訊卡浮動時也不會被遮住
 * - 外部網站使用真正的 <a target="_blank" rel="noopener">：可中鍵 / Ctrl 點擊、可看到網址
 *
 * 📌 富果頁首的宿主高度固定且 overflow: hidden，換到第二行的按鈕會被整個裁掉。
 *    因此工具列固定為一行：放不下的連結收進「更多連結」選單；
 *    視窗很窄、連工具列本身都被擠出宿主時，改放到頁首最下方自成一列。
 */

import type { CardPosition, UiSettings } from "../shared/types";
import { FUGLE } from "../shared/constants";
import { EXTERNAL_LINKS } from "../shared/links";
import { html } from "../utils/html";
import type { StockContext } from "./page";

export const TOOLBAR_ID = "fi-toolbar";
export const LINK_MENU_ID = "fi-link-menu";

export interface ToolbarActions {
    search(): void;
    setPosition(position: CardPosition): void;
    popout(): void;
    setVisible(visible: boolean): void;
    openOptions(): void;
}

const POSITIONS: ReadonlyArray<{ value: CardPosition; label: string; title: string }> = [
    { value: "left", label: "靠左", title: "資訊卡固定在畫面左側" },
    { value: "right", label: "靠右", title: "資訊卡固定在畫面右側" },
    { value: "default", label: "嵌入", title: "資訊卡嵌入頁面中（隨頁面捲動）" },
];

const POPPED_OUT_HINT = "資訊卡目前顯示於彈出視窗，按「收回」回到頁面";

/** 與 card.css 的 #fi-toolbar gap 相同 */
const GAP = 6;
/** 工具列下緣超出宿主多少像素以上，視為被裁切 */
const CLIP_TOLERANCE = 10;

/**
 * 計算一行內能直接顯示幾個連結；其餘收進選單。
 * @param room 可用寬度（已扣除內部控制與分隔線）
 */
export function visibleLinkCount(widths: readonly number[], room: number, moreWidth: number): number {
    const total = widths.reduce((sum, w) => sum + w, 0) + GAP * Math.max(0, widths.length - 1);
    if (total <= room) return widths.length;
    let used = moreWidth;
    let count = 0;
    for (const width of widths) {
        used += width + GAP;
        if (used > room) break;
        count++;
    }
    return count;
}

export class Toolbar {
    private el: HTMLElement | null = null;
    private renderedKey = "";
    private stateKey = "";
    private poppedOut = false;
    /** 目前掛載的位置：富果頁首左上區塊，或（被裁切時）頁首最下方 */
    private home: "host" | "header" = "host";
    private host: Element | null = null;
    private hostWidth = -1;
    private resizeObserver: ResizeObserver | null = null;
    private closeMenu: (() => void) | null = null;

    constructor(
        private readonly actions: ToolbarActions,
        private readonly getSettings: () => UiSettings
    ) {}

    get element(): HTMLElement | null {
        return this.el;
    }

    /** 確保工具列存在於富果頁首；內容依股票更新 */
    ensure(ctx: StockContext, doc: Document = document): void {
        const host = doc.querySelector(FUGLE.toolbarHost);
        if (!host) return;
        if (!this.el) this.el = this.create(doc);
        const settings = this.getSettings();
        const key = `${ctx.stockId}|${ctx.name}|${ctx.market}|${settings.hiddenLinks.join(",")}`;
        let relayout = false;
        if (key !== this.renderedKey) {
            this.render(ctx, settings);
            this.renderedKey = key;
            relayout = true;
        }
        this.syncState(settings);
        if (host !== this.host) {
            this.host = host;
            this.observe(host);
            relayout = true;
        }
        if (relayout) this.layout();
        else this.mount();
    }

    /** 依設定更新按鈕狀態（位置、開關、彈出） */
    syncState(settings: UiSettings = this.getSettings()): void {
        if (!this.el) return;
        // 監看迴圈每 400ms 會呼叫：狀態沒變就不寫入 DOM
        const key = `${settings.position}|${settings.visible}|${this.poppedOut}`;
        if (key === this.stateKey) return;
        this.stateKey = key;
        for (const btn of this.el.querySelectorAll<HTMLButtonElement>("[data-position]")) {
            btn.setAttribute("aria-pressed", btn.dataset.position === settings.position ? "true" : "false");
            btn.disabled = this.poppedOut;
            btn.title = this.poppedOut ? POPPED_OUT_HINT : (POSITIONS.find((p) => p.value === btn.dataset.position)?.title ?? "");
        }
        const toggle = this.el.querySelector<HTMLInputElement>("[data-action='visible']");
        if (toggle) {
            toggle.checked = settings.visible;
            toggle.disabled = this.poppedOut;
            const label = toggle.closest<HTMLElement>(".fi-switch");
            if (label) label.title = this.poppedOut ? POPPED_OUT_HINT : "顯示 / 隱藏資訊卡";
        }
        const popout = this.el.querySelector<HTMLElement>("[data-action='popout']");
        if (popout) {
            const label = this.poppedOut ? "收回" : "彈出";
            const text = popout.querySelector(".fi-btn__text");
            if (text) text.textContent = label;
            popout.setAttribute("aria-label", label);
            popout.setAttribute("aria-pressed", this.poppedOut ? "true" : "false");
            popout.title = this.poppedOut ? "關閉彈出視窗，資訊卡回到頁面" : "在獨立視窗開啟資訊卡（適合多螢幕）";
        }
    }

    /** 資訊卡是否正顯示於彈出視窗（位置與顯示開關暫時沒有作用） */
    setPoppedOut(poppedOut: boolean): void {
        if (this.poppedOut === poppedOut) return;
        this.poppedOut = poppedOut;
        this.syncState();
    }

    remove(): void {
        this.closeMenu?.();
        this.resizeObserver?.disconnect();
        this.resizeObserver = null;
        this.el?.remove();
        this.el = null;
        this.host = null;
        this.hostWidth = -1;
        this.home = "host";
        this.renderedKey = "";
        this.stateKey = "";
    }

    // ------------------------------------------------------------------------
    // 版面
    // ------------------------------------------------------------------------

    private observe(host: Element): void {
        this.resizeObserver?.disconnect();
        this.hostWidth = -1;
        if (typeof ResizeObserver === "undefined") return;
        this.resizeObserver = new ResizeObserver(() => {
            // 只看寬度：工具列移動造成的高度變化不需要重排
            if (host.clientWidth === this.hostWidth) return;
            this.closeMenu?.();
            this.layout();
        });
        this.resizeObserver.observe(host);
    }

    private mount(): void {
        if (!this.el || !this.host) return;
        const parent = this.home === "header" ? (this.host.closest(FUGLE.header) ?? this.host) : this.host;
        if (this.el.parentElement !== parent) parent.appendChild(this.el);
    }

    /** 重新安排一行內顯示的連結；被宿主裁切時改掛到頁首最下方 */
    private layout(): void {
        if (!this.el || !this.host) return;
        this.hostWidth = this.host.clientWidth;
        this.home = "host";
        this.mount();
        this.fitLinks();
        const hostRect = this.host.getBoundingClientRect();
        if (hostRect.height > 0 && this.el.getBoundingClientRect().bottom > hostRect.bottom + CLIP_TOLERANCE) {
            this.home = "header";
            this.mount();
            this.fitLinks();
        }
    }

    private fitLinks(): void {
        const el = this.el;
        const more = el?.querySelector<HTMLElement>("[data-action='more-links']");
        const controls = el?.querySelector<HTMLElement>(".fi-toolbar__controls");
        if (!el || !controls) return;
        const links = [...el.querySelectorAll<HTMLElement>(".fi-toolbar__links a")];
        el.classList.remove("fi-toolbar--compact");
        for (const link of links) link.hidden = false;
        if (more) more.hidden = false;

        const width = (node: Element): number => node.getBoundingClientRect().width;
        const available = el.clientWidth;
        const moreWidth = more ? width(more) : 0;
        // 尚未排版（分頁在背景、測試環境）：先全部顯示，寬度確定後由 ResizeObserver 重新計算
        if (available === 0) {
            if (more) more.hidden = true;
            return;
        }
        const separator = more ? 2 * GAP + 5 : 0;
        if (width(controls) + separator + moreWidth > available) el.classList.add("fi-toolbar--compact");
        if (!more) return;
        const count = visibleLinkCount(links.map(width), available - width(controls) - separator, moreWidth);
        links.forEach((link, i) => (link.hidden = i >= count));
        more.hidden = count === links.length;
        const label = more.querySelector(".fi-btn__text");
        if (label) label.textContent = count === 0 ? "外部連結" : "更多連結";
    }

    // ------------------------------------------------------------------------
    // 更多連結選單
    // ------------------------------------------------------------------------

    /**
     * 選單掛在 body（position: fixed）：宿主會裁切超出範圍的內容，放在工具列內看不到。
     */
    private toggleMenu(button: HTMLElement): void {
        if (this.closeMenu) {
            this.closeMenu();
            return;
        }
        const doc = button.ownerDocument;
        const view = doc.defaultView;
        const overflow = [...(this.el?.querySelectorAll<HTMLElement>(".fi-toolbar__links a[hidden]") ?? [])];
        if (overflow.length === 0) return;
        const menu = doc.createElement("div");
        menu.id = LINK_MENU_ID;
        menu.className = "fi-root";
        menu.setAttribute("role", "group");
        menu.setAttribute("aria-label", "更多外部連結");
        for (const link of overflow) {
            const copy = link.cloneNode(true) as HTMLElement;
            copy.hidden = false;
            menu.appendChild(copy);
        }

        const close = (): void => {
            if (this.closeMenu !== close) return;
            this.closeMenu = null;
            const hadFocus = menu.contains(doc.activeElement);
            menu.remove();
            button.setAttribute("aria-expanded", "false");
            if (hadFocus && button.isConnected) button.focus({ preventScroll: true });
            doc.removeEventListener("pointerdown", onOutside, true);
            doc.removeEventListener("keydown", onKeydown, true);
            view?.removeEventListener("scroll", close, true);
            view?.removeEventListener("resize", close);
        };
        const onOutside = (event: Event): void => {
            const target = event.target as Node | null;
            if (!menu.contains(target) && !button.contains(target)) close();
        };
        const onKeydown = (event: KeyboardEvent): void => {
            const items = [...menu.querySelectorAll<HTMLElement>("a")];
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                close();
            } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && menu.contains(doc.activeElement)) {
                event.preventDefault();
                const index = items.indexOf(doc.activeElement as HTMLElement) + (event.key === "ArrowDown" ? 1 : -1);
                items[(index + items.length) % items.length]?.focus();
            } else if (event.key === "Tab") {
                // 選單位於 body 結尾：先回到按鈕，Tab 才會依工具列的順序前進
                close();
            }
        };
        // 開啟連結後（新分頁）收起選單
        menu.addEventListener("click", () => setTimeout(close, 0));
        doc.addEventListener("pointerdown", onOutside, true);
        doc.addEventListener("keydown", onKeydown, true);
        view?.addEventListener("scroll", close, true);
        view?.addEventListener("resize", close);

        doc.body.appendChild(menu);
        const rect = button.getBoundingClientRect();
        const maxLeft = (view?.innerWidth ?? 0) - menu.offsetWidth - 8;
        menu.style.left = `${Math.max(8, Math.min(rect.left, maxLeft))}px`;
        // 下方放不下時改放按鈕上方（工具列可能位於畫面下緣）
        const below = rect.bottom + 6;
        const fits = below + menu.offsetHeight <= (view?.innerHeight ?? 0) - 8;
        menu.style.top = `${fits ? below : Math.max(8, rect.top - 6 - menu.offsetHeight)}px`;
        button.setAttribute("aria-expanded", "true");
        this.closeMenu = close;
        menu.querySelector<HTMLElement>("a")?.focus({ preventScroll: true });
    }

    // ------------------------------------------------------------------------
    // 建立與渲染
    // ------------------------------------------------------------------------

    private create(doc: Document): HTMLElement {
        const el = doc.createElement("div");
        el.id = TOOLBAR_ID;
        el.className = "fi-root";
        // 未實作方向鍵導覽，因此不使用 role="toolbar"（避免螢幕閱讀器預期錯誤的操作方式）
        el.setAttribute("role", "group");
        el.setAttribute("aria-label", "富果整合器工具列");
        el.addEventListener("click", (event) => {
            const target = (event.target as Element).closest<HTMLElement>("[data-action], [data-position]");
            if (!target) return;
            if (target.dataset.position) {
                this.actions.setPosition(target.dataset.position as CardPosition);
                return;
            }
            switch (target.dataset.action) {
                case "search":
                    this.actions.search();
                    break;
                case "popout":
                    this.actions.popout();
                    break;
                case "options":
                    this.actions.openOptions();
                    break;
                case "more-links":
                    this.toggleMenu(target);
                    break;
            }
        });
        el.addEventListener("change", (event) => {
            const input = event.target;
            if (input instanceof HTMLInputElement && input.dataset.action === "visible") this.actions.setVisible(input.checked);
        });
        return el;
    }

    private render(ctx: StockContext, settings: UiSettings): void {
        if (!this.el) return;
        this.closeMenu?.();
        this.stateKey = ""; // 重新渲染後需重新套用狀態
        const hidden = new Set(settings.hiddenLinks);
        const links = EXTERNAL_LINKS.filter((l) => !hidden.has(l.id)).map((l) => {
            const subject = `${ctx.name || ctx.stockId}（${ctx.stockId}）`;
            return html`<a class="fi-btn" href="${l.url(ctx)}" target="_blank" rel="noopener noreferrer" title="${`${l.title}：${subject}`}">${l.label}<span class="fi-btn__ext" aria-hidden="true">↗</span></a>`;
        });
        this.el.innerHTML = html`<span class="fi-toolbar__group fi-toolbar__controls"><button type="button" class="fi-btn fi-btn--primary" data-action="search" title="搜尋個股、概念股、產業或集團" aria-label="搜尋">🔍 <span class="fi-btn__text">搜尋</span></button><span class="fi-seg" role="group" aria-label="資訊卡位置">${POSITIONS.map(
            (p) => html`<button type="button" class="fi-seg__btn" data-position="${p.value}" aria-pressed="false" title="${p.title}">${p.label}</button>`
        )}</span><button type="button" class="fi-btn" data-action="popout">❐ <span class="fi-btn__text">彈出</span></button><label class="fi-switch"><input type="checkbox" role="switch" data-action="visible" aria-label="資訊卡"><span class="fi-switch__track" aria-hidden="true"></span><span class="fi-btn__text">資訊卡</span></label><button type="button" class="fi-btn" data-action="options" title="開啟設定（快捷鍵、主題、外部連結、Token）" aria-label="設定">⚙️</button></span>${
            links.length
                ? html`<span class="fi-toolbar__sep" aria-hidden="true"></span><span class="fi-toolbar__group fi-toolbar__links" role="group" aria-label="外部分析網站">${links}<button type="button" class="fi-btn" data-action="more-links" aria-expanded="false" aria-controls="${LINK_MENU_ID}" title="顯示其餘外部連結" hidden><span class="fi-btn__text">更多連結</span> ▾</button></span>`
                : null
        }`.value;
    }
}
