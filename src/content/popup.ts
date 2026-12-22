/**
 * ============================================================================
 * ❐ 彈出視窗（資訊卡鏡像）
 * ============================================================================
 *
 * 彈出視窗只是頁面資訊卡的「鏡像」：
 * - 文件與事件委派由每個實例初始化一次（舊版每次重繪都新增 click 監聽器，會重複觸發）
 * - 內容變更時（防抖）就地更新不同的部分，保留捲動位置、鍵盤焦點與輸入中的筆記
 * - 視窗中的點擊轉交頁面上的卡片處理，結果再同步回來
 * - 富果分頁重新整理或關閉時，彈出視窗會顯示「已停止同步」
 */

import type { ResolvedTheme } from "../shared/types";
import { POPUP_STYLESHEET, STYLESHEET } from "../ui/styles";
import { escapeHtml } from "../utils/html";
import { debounce } from "../utils/timing";
import { morphChildren, parseFragment } from "./morph";

export interface PopupDeps {
    getCard(): HTMLElement | null;
    getTitle(): string;
    getTheme(): ResolvedTheme;
    /** 彈出視窗中的互動，交給頁面卡片處理 */
    onAction(target: HTMLElement, event: MouseEvent): void;
    /** 在彈出視窗中編輯筆記（輸入、離開輸入框） */
    onEdit(target: HTMLElement, type: "input" | "blur"): void;
    /** 彈出視窗重新整理或關閉：呼叫端應重新檢查狀態 */
    onUnload(): void;
}

const WINDOW_NAME = "FugleIntegratorCard";

/** 用來在重新渲染後找回「同一個」控制項的屬性 */
const FOCUS_ATTRS = ["data-action", "data-section", "data-target", "aria-controls", "data-type", "data-name", "data-fi-nav"] as const;

/** 依識別屬性組出選擇器（值含引號或反斜線時放棄，避免組出無效選擇器） */
export function focusSelectorFor(el: Element): string | null {
    let selector = "";
    for (const attr of FOCUS_ATTRS) {
        const value = el.getAttribute(attr);
        if (value === null) continue;
        if (/["\\]/.test(value)) return null;
        selector += `[${attr}="${value}"]`;
    }
    return selector ? `${el.tagName.toLowerCase()}${selector}` : null;
}

export class PopupMirror {
    private win: Window | null = null;
    /** 本實例已初始化過的彈出視窗文件 */
    private readonly prepared = new WeakSet<Document>();
    /** 上次鏡像的卡片內容（未變更就不重寫） */
    private lastHtml: string | null = null;
    /** 由彈出視窗驅動的計時器（見 startTicker） */
    private ticker: { doc: Document; id: number; win: Window } | null = null;
    /** 本實例的識別碼：彈出視窗只回應目前擁有者的事件 */
    private readonly ownerId = `fi-${Math.random().toString(36).slice(2)}`;

    constructor(private readonly deps: PopupDeps) {}

    isOpen(): boolean {
        try {
            return !!this.win && !this.win.closed;
        } catch {
            return false;
        }
    }

    /** 開啟（或聚焦）彈出視窗；被瀏覽器阻擋時回傳 false */
    open(): boolean {
        if (this.isOpen() && this.win) {
            this.win.focus();
            this.syncNow();
            return true;
        }
        const width = Math.round(Math.min(600, Math.max(420, screen.availWidth * 0.32)));
        const height = Math.round(Math.min(960, screen.availHeight - 40));
        const left = Math.max(0, screen.availWidth - width - 24);
        const win = window.open("", WINDOW_NAME, `popup=yes,width=${width},height=${height},left=${left},top=20,scrollbars=yes,resizable=yes`);
        if (!win) return false;
        this.win = win;
        this.prepare(win);
        this.syncNow();
        win.focus();
        return true;
    }

    close(): void {
        this.stopTicker();
        if (this.isOpen()) this.win?.close();
        this.win = null;
    }

    /**
     * 富果分頁在背景時，Chrome 會把它的計時器降到每秒、甚至每分鐘一次；
     * 改用仍看得到的彈出視窗的計時器，切換股票與股價才能即時反映。
     */
    startTicker(fn: () => void, intervalMs: number): void {
        const win = this.win;
        if (!win || !this.isOpen()) return;
        try {
            const doc = win.document;
            // 彈出視窗重新整理後，原本的計時器已隨舊文件消失
            if (this.ticker?.doc === doc) return;
            this.stopTicker();
            this.ticker = { doc, win, id: win.setInterval(fn, intervalMs) };
        } catch {
            // 視窗已不可存取：由頁面自己的計時器接手
        }
    }

    stopTicker(): void {
        const ticker = this.ticker;
        this.ticker = null;
        try {
            ticker?.win.clearInterval(ticker.id);
        } catch {
            // 視窗已關閉，計時器已不存在
        }
    }

    /** 使用者在彈出視窗按重新整理後會變成空白頁：重新建立內容 */
    ensureContent(): void {
        const win = this.win;
        if (!win || !this.isOpen()) return;
        try {
            if (win.document.readyState !== "loading" && !win.document.getElementById("fi-card")) this.syncNow();
        } catch {
            // 視窗正在切換文件：下一次檢查再處理
        }
    }

    /**
     * 富果分頁即將卸載（重新整理、離開或關閉）：停止回應彈出視窗中的操作，並提示使用者。
     * 之後在新頁面按「彈出」會重新接手同一個視窗。
     */
    detach(reason = "富果分頁已重新整理或關閉"): void {
        this.stopTicker();
        const win = this.win;
        this.win = null;
        this.sync.cancel();
        if (!win) return;
        try {
            if (win.closed) return;
            const doc = win.document;
            doc.documentElement.dataset.fiOwner = "";
            const status = doc.querySelector<HTMLElement>("#fi-card [data-role='status']");
            if (status) {
                status.textContent = `⚠ ${reason}，此視窗已停止同步。請在富果頁面重新按「❐ 彈出」。`;
                status.classList.add("fi-card__status--warn");
            }
            // 之後的輸入不會被儲存：改為唯讀（內容仍可複製），也不再顯示「已儲存」
            doc.querySelectorAll<HTMLTextAreaElement>("#fi-card textarea").forEach((area) => (area.readOnly = true));
            const noteStatus = doc.querySelector<HTMLElement>("#fi-card [data-role='note-status']");
            if (noteStatus) noteStatus.textContent = "已停止同步，請回富果頁面編輯筆記";
        } catch {
            // 視窗已不可存取
        }
    }

    /** 內容變更時呼叫（自動防抖） */
    readonly sync = debounce(() => this.syncNow(), 60);

    syncNow(): void {
        const win = this.win;
        if (!win || !this.isOpen()) return;
        const doc = win.document;
        if (!this.prepared.has(doc) || !doc.getElementById("fi-card")) this.prepare(win);
        const target = doc.getElementById("fi-card");
        if (!target) return;

        const theme = this.deps.getTheme();
        if (doc.documentElement.getAttribute("data-fi-theme") !== theme) doc.documentElement.setAttribute("data-fi-theme", theme);
        const title = this.deps.getTitle();
        if (doc.title !== title) doc.title = title;

        const card = this.deps.getCard();
        const scroller = doc.scrollingElement ?? doc.documentElement;
        const scrollTop = scroller.scrollTop;
        if (!card) {
            this.lastHtml = null;
            target.innerHTML = '<div class="fi-card__header"><div class="fi-card__status">目前頁面不是個股頁，請在富果開啟任一檔股票。</div></div>';
            return;
        }
        // 輸入框的內容不在 innerHTML 中，需另外比對與複製
        const values = [...card.querySelectorAll("textarea")].map((area) => area.value);
        const htmlNow = `${card.innerHTML}\n${values.join("\n")}`;
        if (htmlNow === this.lastHtml) return;
        this.lastHtml = htmlNow;

        const active = doc.activeElement;
        const focused = active && active !== doc.body && target.contains(active) ? active : null;
        const focusSelector = focused ? focusSelectorFor(focused) : null;
        const focusSection = focused?.closest<HTMLElement>(".fi-section")?.dataset.section ?? "";

        const next = parseFragment(doc, card.innerHTML);
        // 彈出視窗中不需要的控制項
        next.querySelectorAll("[data-action='popout'], [data-action='cycle-position'], [data-action='hide-card']").forEach((el) => el.remove());
        morphChildren(target, next);
        target.querySelectorAll("textarea").forEach((area, i) => {
            const value = values[i] ?? "";
            // 彈出視窗的輸入會立即回寫到頁面卡片，因此輸入中的內容必定相同、不會被改寫
            if (area.value !== value) area.value = value;
        });
        this.measureHeader(doc);
        if (scroller.scrollTop !== scrollTop) scroller.scrollTop = scrollTop;
        // 聚焦的控制項已被換掉或移除（例如「重試」完成後）：回到同一個控制項或所屬區塊的標題
        if (focused && !target.contains(doc.activeElement)) {
            const again = focusSelector ? target.querySelector<HTMLElement>(focusSelector) : null;
            (again ?? this.sectionOf(doc, focusSection)?.querySelector<HTMLElement>(".fi-section__header"))?.focus({ preventScroll: true });
        }
    }

    /** 區塊標題固定在卡片標題列下方，需要知道標題列目前的高度 */
    private measureHeader(doc: Document): void {
        const header = doc.querySelector<HTMLElement>("#fi-card [data-role='header']");
        if (header) doc.getElementById("fi-card")?.style.setProperty("--fi-header-h", `${header.offsetHeight}px`);
    }

    private sectionOf(doc: Document, id: string): HTMLElement | null {
        return /^[a-z0-9-]{1,32}$/.test(id) ? doc.querySelector<HTMLElement>(`#fi-card .fi-section[data-section="${id}"]`) : null;
    }

    /** 在彈出視窗內捲動到指定區塊（摘要按鈕使用） */
    private scrollToSection(doc: Document, sectionId: string): void {
        const section = this.sectionOf(doc, sectionId);
        if (!section) return;
        const headerHeight = doc.querySelector<HTMLElement>("#fi-card [data-role='header']")?.offsetHeight ?? 0;
        const top = section.getBoundingClientRect().top + (doc.defaultView?.scrollY ?? 0) - headerHeight;
        doc.defaultView?.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
        section.querySelector<HTMLElement>(".fi-section__header")?.focus({ preventScroll: true });
    }

    /**
     * 初始化彈出視窗文件並綁定事件。
     * 📌 富果分頁重新整理後，window.open 會取回既有的彈出視窗；
     *    document.open() 會清除舊頁面留下的監聽器，再由本實例重新綁定，互動才不會失效。
     */
    private prepare(win: Window): void {
        const doc = win.document;
        doc.open();
        doc.write(
            `<!doctype html><html lang="zh-Hant" data-fi-theme="${escapeHtml(this.deps.getTheme())}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(this.deps.getTitle())}</title><style>${STYLESHEET}</style><style>${POPUP_STYLESHEET}</style></head><body><div id="fi-card" class="fi-root"></div></body></html>`
        );
        doc.close();
        this.lastHtml = null;
        const current = win.document;
        current.documentElement.dataset.fiOwner = this.ownerId;
        this.prepared.add(current);
        // 固定的函式參照：同一份文件重複綁定時，瀏覽器會忽略重複的監聽器（不依賴 document.open() 清除監聽器）
        current.addEventListener("click", this.onPopupClick);
        current.addEventListener("input", this.onPopupEdit);
        current.addEventListener("focusout", this.onPopupEdit);
        win.addEventListener("pagehide", this.onPopupUnload);
        win.addEventListener("resize", this.onPopupResize);
    }

    /** 事件是否來自本實例擁有的視窗（舊頁面遺留的監聽器若仍存活，不處理不屬於自己的內容） */
    private owns(doc: Document): boolean {
        return doc.documentElement?.dataset.fiOwner === this.ownerId;
    }

    private readonly onPopupUnload = (): void => {
        // 等新文件就緒後再重建（重新整理），或讓呼叫端發現視窗已關閉
        setTimeout(() => this.deps.onUnload(), 200);
    };

    /** 視窗變窄時標題列會換行變高 */
    private readonly onPopupResize = (event: Event): void => {
        const doc = (event.currentTarget as Window).document;
        if (this.owns(doc)) this.measureHeader(doc);
    };

    private readonly onPopupEdit = (event: Event): void => {
        if (!this.owns(event.currentTarget as Document)) return;
        const target = event.target as HTMLElement | null;
        if (target?.nodeName !== "TEXTAREA") return;
        this.deps.onEdit(target, event.type === "input" ? "input" : "blur");
    };

    private readonly onPopupClick = (event: MouseEvent): void => {
        const doc = event.currentTarget as Document;
        if (!this.owns(doc)) return;
        const target = (event.target as Element | null)?.closest?.<HTMLElement>("[data-action], a[data-fi-nav]");
        if (!target) return;
        const gotoSection = target.dataset.action === "goto" ? (target.dataset.section ?? "") : null;
        this.deps.onAction(target, event);
        if (gotoSection !== null) {
            // 先同步（展開卡片與區塊），再在彈出視窗內捲動
            this.syncNow();
            this.scrollToSection(doc, gotoSection);
        } else if (target.dataset.action === "toggle-note") {
            this.syncNow();
            const area = doc.querySelector<HTMLElement>("#fi-card [data-role='memo']:not([hidden]) textarea");
            if (area) {
                // 筆記欄在內容最上方：捲回頂端才看得到
                (doc.scrollingElement ?? doc.documentElement).scrollTop = 0;
                area.focus({ preventScroll: true });
            }
        } else {
            this.sync();
        }
    };
}
