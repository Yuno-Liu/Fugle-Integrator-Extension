/**
 * ============================================================================
 * 🚀 content script 控制器
 * ============================================================================
 *
 * 📌 SPA 偵測方式：每 400ms 讀取頁面上的「股票代碼」文字（而非網址）。
 *    - 富果會改寫網址查詢參數（?p=…），以網址判斷會重複載入
 *    - 網址變了但頁面還沒渲染新股票時，讀到的會是舊代碼
 *    以實際顯示的代碼為準即可避免以上問題，也能涵蓋任何導覽方式。
 * 📌 富果重新渲染頁首而移除注入元素時，下一次輪詢會自動重新掛上（不重抓資料）。
 * 📌 離開個股頁超過 1.5 秒，會移除工具列與資訊卡。
 * 📌 分頁在背景時停止輪詢；彈出視窗開著時例外（使用者正看著它），改由彈出視窗的計時器驅動。
 */

import type { CardPosition, CategoryType, ResolvedTheme, UiSettings } from "../shared/types";
import { FUGLE, UNMOUNT_GRACE_MS, WATCH_INTERVAL_MS } from "../shared/constants";
import { addRecentStock, loadNote, loadWatchlist, onUserDataChanged, saveNote, setWatched } from "../shared/userdata";
import { ensureStyles } from "../ui/styles";
import { matchesShortcut } from "../utils/shortcut";
import { log } from "../utils/log";
import { ExtensionContextError, TransientMessageError, fetchDataset, isContextValid, query, send } from "./api";
import { InfoCard } from "./card";
import { openCompare } from "./compare";
import { cancelNavigationFallback, navigateToStock } from "./navigation";
import { findSearchInput, hasDarkMarker, isDarkBackground, readPrice, readStockContext } from "./page";
import type { StockContext } from "./page";
import { PopupMirror } from "./popup";
import { closeAllModals, hasOpenModal } from "./modal";
import { openSearch } from "./search";
import { SettingsStore } from "./settingsStore";
import { Toolbar } from "./toolbar";
import { Clock, EstimateBadge, showNotice } from "./widgets";

const THEME_CHECK_INTERVAL_MS = 1500;
/** 沒有深色標記時，以背景亮度判斷主題（getComputedStyle 較昂貴）的間隔 */
const BACKGROUND_CHECK_INTERVAL_MS = 15_000;
/** 監看迴圈中重新計算浮動卡片位置的最短間隔（捲動 / 縮放事件另外即時處理） */
const POSITION_CHECK_INTERVAL_MS = 2000;
/** 分頁在背景、彈出視窗開著時的監看間隔 */
const POPUP_WATCH_INTERVAL_MS = 1000;
/** 畫面上的代碼維持不變多久後，才記入最近瀏覽（富果路由有時會先切換又改回） */
export const RECENT_STABLE_MS = 2000;
/** 開啟設定頁：等待回應的時間（逾時會重試一次） */
const OPTIONS_TIMEOUT_MS = 2000;

export class App {
    readonly settings = new SettingsStore();
    private readonly toolbar: Toolbar;
    private readonly card: InfoCard;
    private readonly popup: PopupMirror;
    private readonly estimate = new EstimateBadge();
    private readonly clock = new Clock();

    private current: StockContext | null = null;
    /** 儲存失敗、畫面上已看不到的筆記（代號 → 內容） */
    private readonly lostNotes = new Map<string, string>();
    private missingSince: number | null = null;
    private loop: ReturnType<typeof setInterval> | null = null;
    private theme: ResolvedTheme = "light";
    private lastThemeCheck = 0;
    private lastBackgroundCheck = 0;
    private backgroundDark = false;
    private lastPositionCheck = 0;
    private stopped = false;
    private scrollFrame: number | null = null;
    /** 目前個股開始顯示的時間；記入最近瀏覽後為 null */
    private recentSince: number | null = null;
    private unsubscribeUserData: (() => void) | null = null;

    constructor() {
        this.toolbar = new Toolbar(
            {
                search: () => this.openSearch(),
                setPosition: (position: CardPosition) => void this.settings.update({ position }),
                popout: () => (this.popup.isOpen() ? this.closePopup() : this.popout()),
                setVisible: (visible: boolean) => void this.settings.update({ visible }),
                openOptions: () => this.openOptions(),
            },
            () => this.settings.get()
        );

        this.card = new InfoCard({
            getSettings: () => this.settings.get(),
            updateSettings: (patch) => void this.settings.update(patch),
            setSection: (id, open) => void this.settings.setSection(id, open),
            fetchDataset,
            fetchRelated: (stockId, extra, limit) => query({ type: "related", stockId, extra, limit }),
            user: { loadWatchlist, setWatched, loadNote, saveNote },
            readPrice: () => readPrice(),
            navigate: (code) => this.navigate(code),
            openCategory: (type, name, doc) => this.openSearch({ type, name }, doc),
            openCompare: (stockId, doc) => void openCompare({ navigate: (code) => this.navigate(code) }, [stockId], doc),
            popout: () => this.popout(),
            changed: () => this.popup.sync(),
            contextLost: () => this.shutdown(),
            noteLost: (code, text) => {
                this.lostNotes.set(code, text);
                this.showLostNotes();
            },
            now: () => new Date(),
        });

        this.popup = new PopupMirror({
            getCard: () => this.card.element,
            getTitle: () => (this.current ? `${this.current.name || this.current.stockId}（${this.current.stockId}）· 富果整合器` : "富果整合器"),
            getTheme: () => this.theme,
            onAction: (target, event) => this.card.handleAction(target, event),
            onEdit: (target, type) => this.card.handleEdit(target, type),
            onUnload: () => this.tick(),
        });
    }

    async start(): Promise<void> {
        await this.settings.load();
        ensureStyles();
        this.applyTheme(true);
        this.settings.onChange((settings, changed) => this.onSettingsChanged(settings, changed));
        this.unsubscribeUserData = onUserDataChanged((change) => this.card.onUserData(change));

        document.addEventListener("keydown", this.onKeydown, true);
        document.addEventListener("visibilitychange", this.onVisibility);
        window.addEventListener("popstate", this.onNavigationHint);
        window.addEventListener("resize", this.onLayoutChange);
        window.addEventListener("scroll", this.onLayoutChange, { passive: true });
        window.addEventListener("pagehide", this.onPageHide);

        this.tick();
    }

    // ------------------------------------------------------------------------
    // 監看迴圈
    // ------------------------------------------------------------------------

    /** 依分頁是否可見、彈出視窗是否開啟，決定監看迴圈要不要執行 */
    private updateLoop(): void {
        const popupOpen = this.popup.isOpen();
        if (this.stopped || (document.hidden && !popupOpen)) this.stopLoop();
        else this.loop ??= setInterval(this.tick, WATCH_INTERVAL_MS);
        if (!this.stopped && document.hidden && popupOpen) this.popup.startTicker(this.tick, POPUP_WATCH_INTERVAL_MS);
        else this.popup.stopTicker();
    }

    private stopLoop(): void {
        if (this.loop !== null) clearInterval(this.loop);
        this.loop = null;
    }

    private readonly onVisibility = (): void => {
        if (document.hidden) {
            this.clock.pause();
            this.updateLoop();
            return;
        }
        this.tick();
        this.card.refreshIfStale();
        this.card.recheckFeatures();
    };

    private readonly onNavigationHint = (): void => {
        // popstate 後提早檢查一次（富果渲染需要一點時間，交由輪詢接手）
        setTimeout(this.tick, 50);
    };

    readonly tick = (): void => {
        if (this.stopped) return;
        if (!isContextValid()) {
            this.shutdown();
            return;
        }
        try {
            this.updateLoop();
            this.applyTheme();
            this.clock.ensure();

            const ctx = readStockContext();
            if (!ctx) {
                const now = Date.now();
                this.missingSince ??= now;
                if (now - this.missingSince >= UNMOUNT_GRACE_MS) this.unmount();
                return;
            }
            this.missingSince = null;

            if (!this.current || this.current.stockId !== ctx.stockId) {
                this.current = ctx;
                this.recentSince = Date.now();
                this.card.load(ctx);
                this.lastPositionCheck = 0;
            } else if (ctx.name !== this.current.name || ctx.market !== this.current.market) {
                this.current = ctx;
                this.card.updateIdentity(ctx);
            }

            this.toolbar.ensure(ctx);
            this.estimate.update();
            this.card.ensureMounted();
            this.syncPopupState();
            this.popup.ensureContent();
            this.card.syncPrice(readPrice());
            this.card.refreshIfStale(true);
            this.recordRecent(ctx);
            // 位置只在必要時重算（getBoundingClientRect 會強制排版）
            if (Date.now() - this.lastPositionCheck >= POSITION_CHECK_INTERVAL_MS) this.positionCard();
        } catch (error) {
            log.error("監看迴圈錯誤：", error);
        }
    };

    /** 彈出視窗開啟時，頁面上的卡片隱藏、工具列的位置與顯示開關停用 */
    private syncPopupState(): void {
        const open = this.popup.isOpen();
        this.card.setSuppressed(open);
        this.toolbar.setPoppedOut(open);
    }

    private recordRecent(ctx: StockContext): void {
        if (this.recentSince === null || Date.now() - this.recentSince < RECENT_STABLE_MS) return;
        this.recentSince = null;
        addRecentStock({ code: ctx.stockId, name: ctx.name || ctx.stockId }).catch((error: unknown) => log.warn("記錄最近瀏覽失敗：", error));
    }

    /** 捲動或調整視窗大小：合併到下一個動畫影格，重新計算浮動卡片的位置 */
    private readonly onLayoutChange = (): void => {
        if (this.scrollFrame !== null) return;
        this.scrollFrame = requestAnimationFrame(() => {
            this.scrollFrame = null;
            this.positionCard();
        });
    };

    /**
     * 浮動資訊卡的頂端對齊「個股頁首（含工具列）」的下緣，捲動時跟著上移到導覽列下方。
     * 不論靠左或靠右，都不會遮住股票名稱、價格與整合器工具列。
     */
    private positionCard(): void {
        this.lastPositionCheck = Date.now();
        const card = this.card.element;
        if (!card || card.hidden || !card.classList.contains("fi-card--floating")) return;
        const nav = document.querySelector("header.header, header");
        const header = document.querySelector(FUGLE.header);
        const navBottom = nav ? Math.max(0, nav.getBoundingClientRect().bottom) : 0;
        const headerBottom = header ? header.getBoundingClientRect().bottom : navBottom;
        const min = Math.round(navBottom + 8);
        const max = Math.max(min, Math.round(window.innerHeight * 0.45));
        const top = Math.min(Math.max(Math.round(headerBottom + 8), min), max);
        const value = `${top}px`;
        if (card.style.getPropertyValue("--fi-card-top") !== value) card.style.setProperty("--fi-card-top", value);
    }

    private unmount(): void {
        if (!this.current && !this.card.element && !this.toolbar.element) return;
        this.current = null;
        this.recentSince = null;
        this.toolbar.remove();
        this.estimate.remove();
        this.card.remove();
        this.popup.sync();
    }

    /**
     * 擴充功能被更新或停用：停止所有計時器並移除注入的元素，
     * 避免舊股票的資料與停住的時鐘留在畫面上；改以獨立的提示條說明（資訊卡可能是關閉的）。
     */
    private shutdown(): void {
        if (this.stopped) return;
        const unsaved = this.card.unsavedNote;
        if (unsaved !== null && this.current) this.lostNotes.set(this.current.stockId, unsaved);
        this.stop();
        closeAllModals();
        this.popup.detach("擴充功能已更新");
        this.toolbar.remove();
        this.estimate.remove();
        this.clock.remove();
        this.card.remove();
        this.current = null;
        this.showLostNotes();
    }

    /** 顯示沒有存成功的筆記供使用者複製；擴充功能已更新時，與「請重新整理」合併成同一則 */
    private showLostNotes(): void {
        const notes = [...this.lostNotes];
        const unsaved = notes.length > 1 ? notes.map(([code, text]) => `【${code}】\n${text}`).join("\n\n") : notes[0]?.[1];
        if (this.stopped) {
            showNotice("富果整合器已更新，請重新整理頁面以繼續使用", { action: { label: "重新整理", run: () => location.reload() }, unsaved });
            return;
        }
        const bar = showNotice(`⚠ ${notes.map(([code]) => code).join("、")} 的筆記儲存失敗`, {
            action: {
                label: "關閉",
                run: () => {
                    this.lostNotes.clear();
                    bar.remove();
                },
            },
            unsaved,
        });
    }

    /** 停止監看與所有計時器、移除事件監聽（保留畫面上的元素） */
    stop(): void {
        this.stopped = true;
        this.updateLoop();
        cancelNavigationFallback();
        this.clock.pause();
        if (this.scrollFrame !== null) cancelAnimationFrame(this.scrollFrame);
        this.scrollFrame = null;
        try {
            this.unsubscribeUserData?.();
        } catch {
            // 擴充功能 context 已失效，監聽器也已不存在
        }
        this.unsubscribeUserData = null;
        document.removeEventListener("keydown", this.onKeydown, true);
        document.removeEventListener("visibilitychange", this.onVisibility);
        window.removeEventListener("popstate", this.onNavigationHint);
        window.removeEventListener("resize", this.onLayoutChange);
        window.removeEventListener("scroll", this.onLayoutChange);
        window.removeEventListener("pagehide", this.onPageHide);
        this.popup.sync.cancel();
    }

    /** 頁面即將卸載（重新整理、離開）：讓彈出視窗顯示「已停止同步」 */
    private readonly onPageHide = (): void => {
        void this.card.flushNote();
        this.popup.detach();
    };

    // ------------------------------------------------------------------------
    // 設定與主題
    // ------------------------------------------------------------------------

    private onSettingsChanged(settings: UiSettings, changed: ReadonlySet<keyof UiSettings>): void {
        if (changed.has("theme")) this.applyTheme(true);
        if (changed.has("position") || changed.has("visible") || changed.has("collapsed")) {
            this.card.applySettings(settings);
            this.toolbar.syncState(settings);
            this.positionCard();
        }
        if (changed.has("hiddenLinks") && this.current) this.toolbar.ensure(this.current);
        if (changed.has("sectionOrder") || changed.has("hiddenSections")) this.card.applyLayout();
        if (changed.has("sections")) this.card.applySectionStates(settings.sections);
        this.popup.sync();
    }

    private applyTheme(force = false): void {
        const now = Date.now();
        if (!force && now - this.lastThemeCheck < THEME_CHECK_INTERVAL_MS) return;
        this.lastThemeCheck = now;
        const pref = this.settings.get().theme;
        let theme: ResolvedTheme;
        if (pref !== "auto") theme = pref;
        else if (hasDarkMarker()) theme = "dark";
        else {
            // 沒有深色標記時才用背景亮度判斷，且降低頻率
            if (force || now - this.lastBackgroundCheck >= BACKGROUND_CHECK_INTERVAL_MS) {
                this.lastBackgroundCheck = now;
                this.backgroundDark = isDarkBackground();
            }
            theme = this.backgroundDark ? "dark" : "light";
        }
        if (theme !== this.theme || document.documentElement.getAttribute("data-fi-theme") !== theme) {
            this.theme = theme;
            document.documentElement.setAttribute("data-fi-theme", theme);
            this.popup.sync();
        }
    }

    // ------------------------------------------------------------------------
    // 動作
    // ------------------------------------------------------------------------

    private navigate(code: string): void {
        navigateToStock(code);
        setTimeout(this.tick, 50);
        try {
            window.focus();
        } catch {
            // 忽略
        }
    }

    /** 開啟搜尋視窗；doc 為要顯示的文件（從彈出視窗點擊時開在彈出視窗內） */
    private openSearch(category?: { type: CategoryType; name: string }, doc: Document = document): void {
        openSearch({ currentStockId: () => this.current?.stockId ?? null, navigate: (code) => this.navigate(code) }, category, doc);
    }

    private popout(): void {
        if (!this.popup.open()) {
            this.notify("⚠ 瀏覽器阻擋了彈出視窗，請允許 www.fugle.tw 開啟彈出視窗");
            return;
        }
        this.syncPopupState();
        this.updateLoop();
    }

    /** 收回：關閉彈出視窗，資訊卡回到頁面 */
    private closePopup(): void {
        this.popup.close();
        this.syncPopupState();
        this.updateLoop();
    }

    /** 顯示警告：資訊卡看得到時用狀態列，否則用頁面提示條 */
    private notify(text: string): void {
        if (this.card.visible) this.card.flash(text, true);
        // 不可蓋掉尚未儲存的筆記
        else if (this.lostNotes.size === 0) showNotice(text);
    }

    private openOptions(retry = true): void {
        // 剛安裝或更新後，背景服務啟動期間訊息偶爾會遺失：重試一次。重複開啟只會切換到同一個設定頁
        send({ type: "openOptions" }, OPTIONS_TIMEOUT_MS).catch((error: unknown) => {
            if (error instanceof ExtensionContextError) this.shutdown();
            else if (retry && error instanceof TransientMessageError) this.openOptions(false);
            else {
                log.warn("無法開啟設定頁：", error);
                this.notify("⚠ 無法開啟設定頁，請再試一次，或在瀏覽器的擴充功能管理頁開啟「擴充功能選項」");
            }
        });
    }

    private readonly onKeydown = (event: KeyboardEvent): void => {
        if (!matchesShortcut(event, this.settings.get().shortcut)) return;
        event.preventDefault();
        event.stopPropagation();
        // 整合器的對話框開著時先關閉，否則焦點會跑到被遮住的富果搜尋框
        if (hasOpenModal()) closeAllModals();
        const input = findSearchInput();
        if (input) {
            input.scrollIntoView({ behavior: "smooth", block: "center" });
            input.focus();
            input.select();
        } else {
            // 找不到富果搜尋框時，改開啟整合器的搜尋視窗
            this.openSearch();
        }
    };
}
