/**
 * ============================================================================
 * 📋 資訊卡
 * ============================================================================
 *
 * 流程：偵測到新個股 → 立即顯示骨架（標題用頁面上的名稱）→ 各區塊資料到達即填入。
 *
 * 📌 每次載入遞增 generation；非同步結果回來時若 generation 已變（使用者已切換股票），
 *    結果直接丟棄，不會把上一檔股票的資料畫到新頁面上。
 * 📌 同一檔股票重新整理時保留原內容，資料到達後就地更新不同的部分，
 *    捲動位置、展開的清單、鍵盤焦點與選取的文字都不受影響。
 * 📌 資訊卡關閉且沒有彈出視窗時不載入任何資料（deferred），打開後才開始。
 * 📌 所有互動透過 data-action 事件委派處理，彈出視窗中的同一份 HTML 也共用這套邏輯。
 */

import type { DatasetMap, DatasetName, Meta } from "../shared/messages";
import type { AlertSummary, CardPosition, CategoryType, RelatedGroups, UiSettings } from "../shared/types";
import { FUGLE, LIMITS, TTL } from "../shared/constants";
import { orderSections } from "../shared/settings";
import type { StockRef, UserDataChange } from "../shared/userdata";
import { CHEVRON, DATASET_LABELS, SKELETON, alertBadges, emptyBlock, errorBlock, partialNotice, ratingStats, summaryChips } from "../ui/components";
import type { SummaryItem } from "../ui/components";
import { buildCsv, buildSummaryText } from "../core/exportText";
import type { ExportInput } from "../core/exportText";
import { epochDayMonthsAgo, taipeiDate, taipeiParts } from "../core/session";
import { fmtNumber, fmtPercent, pad2, trendOf } from "../utils/format";
import { SafeHtml, html } from "../utils/html";
import { errorMessage, log } from "../utils/log";
import { ApiError, ExtensionContextError } from "./api";
import type { DatasetResponse } from "./api";
import { morphChildren, parseFragment } from "./morph";
import { shouldInterceptClick } from "./navigation";
import type { StockContext } from "./page";
import { focusSelectorFor } from "./popup";
import { SECTIONS } from "./sections";
import type { SectionDef, SectionLoadContext, SectionView } from "./sections";
import { copyText, downloadCsv } from "./share";

export const CARD_ID = "fi-card";

/** 使用者資料（實作為 shared/userdata.ts，測試時可替換） */
export interface CardUserData {
    loadWatchlist(): Promise<StockRef[]>;
    setWatched(stock: StockRef, watched: boolean): Promise<boolean>;
    loadNote(code: string): Promise<string>;
    saveNote(code: string, text: string): Promise<void>;
}

export interface CardDeps {
    getSettings(): UiSettings;
    updateSettings(patch: Partial<UiSettings>): void;
    setSection(id: string, open: boolean): void;
    fetchDataset<K extends DatasetName>(name: K, stockId: string, force: boolean, freshAfter?: number): Promise<DatasetResponse<K>>;
    fetchRelated(stockId: string, extra: Partial<Record<CategoryType, string[]>>, limit: number): Promise<RelatedGroups>;
    user: CardUserData;
    readPrice(): number | null;
    navigate(code: string): void;
    /** 開啟分類詳情；doc 為點擊發生的文件（頁面或彈出視窗），對話框會開在同一個視窗 */
    openCategory(type: CategoryType, name: string, doc: Document): void;
    /** 開啟多檔比較 */
    openCompare(stockId: string, doc: Document): void;
    popout(): void;
    /** 卡片內容變更（供彈出視窗同步） */
    changed(): void;
    /** 擴充功能 context 失效 */
    contextLost(): void;
    /** 筆記儲存失敗，而且已切換股票或卡片已移除：畫面上不再有這份內容，需另外提示 */
    noteLost(code: string, text: string): void;
    now(): Date;
}

const POSITION_ORDER: readonly CardPosition[] = ["right", "left", "default"];
const POSITION_LABEL: Record<CardPosition, string> = { right: "靠右", left: "靠左", default: "嵌入" };

/** 載入已被新的載入取代（結果會被丟棄） */
class StaleLoadError extends Error {
    constructor() {
        super("stale");
        this.name = "StaleLoadError";
    }
}

/** 內部產生的 id 只含英數與連字號；其他值一律拒絕（避免組出無效選擇器） */
const isSafeId = (id: string): boolean => /^[A-Za-z][\w-]{0,63}$/.test(id);

const isPermissionError = (error: unknown): boolean => error instanceof ApiError && error.code === "permission";

/** 盤中股價跳動時，依股價計算的內容重新計算的最短間隔 */
const PRICE_REFRESH_MS = 5000;
/** 連按「重新整理」時，前一次仍在進行就忽略的時間 */
const REFRESH_GUARD_MS = 3000;
/** 停止輸入多久後自動儲存筆記 */
export const NOTE_SAVE_DELAY_MS = 600;
/** 操作結果提示（已複製、已加入自選…）顯示多久 */
const FLASH_MS = 4000;

/** 資料時間（台北）：今天只顯示時間，其他日子加上日期，避免把昨天的資料看成剛取得 */
export function timeText(ms: number, now: Date): string {
    const p = taipeiParts(new Date(ms));
    const today = taipeiParts(now);
    const time = `${pad2(p.hour)}:${pad2(p.minute)}`;
    if (p.year === today.year && p.month === today.month && p.day === today.day) return `${time}:${pad2(p.second)}`;
    const date = `${pad2(p.month)}/${pad2(p.day)} ${time}`;
    return p.year === today.year ? date : `${p.year}/${date}`;
}

/** 收合時不載入的區塊。選用功能一律先載入：未授權時 background 不會發出請求，才能在使用者點開前就隱藏 */
const isLazy = (def: SectionDef): boolean => def.lazy === true && def.feature === undefined;

/** 切換「顯示全部 / 收合」 */
function setExpanded(root: ParentNode, id: string, open: boolean): void {
    const panel = root.querySelector<HTMLElement>(`#${id}`);
    const button = root.querySelector<HTMLElement>(`[data-action="expand"][data-target="${id}"]`);
    if (!panel || !button) return;
    panel.hidden = !open;
    button.dataset.label ??= button.textContent ?? "";
    button.textContent = open ? "收合" : button.dataset.label;
    button.setAttribute("aria-expanded", open ? "true" : "false");
}

const categoryKey = (head: Element): string => head.querySelector(".fi-cat__name")?.textContent ?? "";

interface NoteState {
    code: string;
    /** 目前的內容（含尚未儲存的） */
    text: string;
    /** 最後一次確認已儲存的內容 */
    saved: string;
    loaded: boolean;
    /** 使用者正在輸入：不套用其他分頁的變更 */
    editing: boolean;
    /** 輸入期間收到其他分頁的變更，結束後再讀取 */
    externalChange: boolean;
}

const emptyNote = (code = ""): NoteState => ({ code, text: "", saved: "", loaded: false, editing: false, externalChange: false });

interface RenderedView {
    content: SafeHtml | null;
    meta: string;
}

export class InfoCard {
    private el: HTMLElement | null = null;
    private ctx: StockContext | null = null;
    private generation = 0;
    private force = false;
    /** 本次載入開始的時間 */
    private startedAt = 0;
    /** 彈出視窗開啟中（頁面上的卡片暫時隱藏，但仍需載入資料供其鏡像） */
    private suppressed = false;
    /** 只記住個股、尚未載入資料（資訊卡關閉中） */
    private deferred = false;

    private readonly memo = new Map<DatasetName, Promise<unknown>>();
    private readonly resolved: Partial<{ [K in DatasetName]: DatasetMap[K] }> = {};
    private readonly metas = new Map<DatasetName, Meta>();
    private readonly failed = new Set<DatasetName>();
    /** 尚未授權的選用功能資料集 */
    private readonly denied = new Set<DatasetName>();
    /** 重試中的資料集：略過快取，但沿用此時間之後取得的部分 */
    private readonly retries = new Map<DatasetName, number>();

    /** 以下皆以區塊 id 為鍵 */
    private readonly uses = new Map<string, Set<DatasetName>>();
    private readonly views = new Map<string, RenderedView>();
    private readonly bodies = new Map<string, string>();
    private readonly runs = new Map<string, number>();
    private readonly partial = new Map<string, readonly DatasetName[]>();
    private readonly errors = new Set<string>();
    /** 各「依股價計算」區塊渲染時使用的股價 */
    private readonly priceUsed = new Map<string, number | null>();

    /** 尚未完成的工作數（含重試中的區塊）；歸零時才顯示最終狀態 */
    private pending = 0;
    private lastPriceRefresh = 0;
    private resizeObserver: ResizeObserver | null = null;

    private status = { text: "", warn: false };
    private flashing: { text: string; warn: boolean } | null = null;
    private flashTimer: ReturnType<typeof setTimeout> | null = null;

    private watched = false;
    private note: NoteState = emptyNote();
    private noteTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(private readonly deps: CardDeps) {}

    get element(): HTMLElement | null {
        return this.el;
    }

    get stockId(): string | null {
        return this.ctx?.stockId ?? null;
    }

    /** 卡片目前是否顯示在頁面上 */
    get visible(): boolean {
        return this.el !== null && !this.el.hidden;
    }

    /** 尚未儲存的筆記內容 */
    get unsavedNote(): string | null {
        return this.note.text !== this.note.saved ? this.note.text : null;
    }

    // ------------------------------------------------------------------------
    // 載入
    // ------------------------------------------------------------------------

    /** 顯示指定個股；資訊卡關閉中時先記住，等打開或彈出時才載入資料 */
    load(ctx: StockContext): void {
        void this.flushNote();
        this.generation++;
        this.ctx = ctx;
        this.reset();
        this.note = emptyNote(ctx.stockId);

        const el = this.ensureElement();
        el.dataset.stockId = ctx.stockId;
        el.innerHTML = this.shellHtml(ctx).value;
        this.observeHeader();
        this.deferred = true;
        this.applySettings();
        this.deps.changed();
    }

    /** 清除與個股有關的所有狀態 */
    private reset(): void {
        for (const key of Object.keys(this.resolved) as DatasetName[]) delete this.resolved[key];
        for (const map of [this.memo, this.metas, this.retries, this.uses, this.views, this.bodies, this.runs, this.partial, this.priceUsed]) map.clear();
        this.failed.clear();
        this.denied.clear();
        this.errors.clear();
        this.pending = 0;
        this.watched = false;
        this.clearFlash();
        this.status = { text: "", warn: false };
    }

    /** 資訊卡關閉且沒有彈出視窗時，沒有人看得到內容 */
    private isActive(): boolean {
        return this.deps.getSettings().visible || this.suppressed;
    }

    /** 卡片可見後，開始先前延後的載入 */
    private activate(): void {
        if (!this.deferred || !this.ctx || !this.isActive()) return;
        this.deferred = false;
        this.begin(false);
        void this.refreshWatched();
        void this.loadNote();
    }

    /** 開始（重新）載入所有區塊；已有內容的區塊保留到新資料到達 */
    private begin(force: boolean): void {
        const gen = ++this.generation;
        this.force = force;
        this.startedAt = this.deps.now().getTime();
        this.memo.clear();
        this.retries.clear();
        this.failed.clear();
        this.denied.clear();
        this.errors.clear();
        this.partial.clear();
        this.priceUsed.clear();
        this.pending = 0;

        this.setBusy(true);
        if (this.views.size === 0) this.setStatus("載入中…");
        else if (force) this.setStatus("更新中…");
        for (const def of this.visibleSections()) this.startSection(def, gen);
        this.track(this.loadAlerts(gen), gen);
        this.deps.changed();
    }

    /** 重新載入同一檔股票 */
    private reload(force: boolean): void {
        if (!this.ctx || !this.el || this.deferred) return;
        this.begin(force);
    }

    /**
     * 資料已超過籌碼資料的有效時間時，在背景更新（未過期的部分由快取回應，不會多打 API）。
     * @param onlyIfNewDay 只在跨日後更新（分頁一直開著的情況）
     */
    refreshIfStale(onlyIfNewDay = false): void {
        if (!this.ctx || !this.el || this.deferred || this.pending > 0 || !this.isActive()) return;
        if (!this.deps.getSettings().autoRefresh) return;
        const now = this.deps.now();
        if (now.getTime() - this.startedAt < TTL.chip) return;
        if (onlyIfNewDay && taipeiDate(now) === taipeiDate(new Date(this.startedAt))) return;
        this.reload(false);
    }

    /** 使用者可能剛在設定頁啟用選用功能：重新檢查先前未授權的項目（仍未授權時不會發出網路請求） */
    recheckFeatures(): void {
        if (this.denied.size === 0 || this.deferred || !this.el || !this.isActive()) return;
        const names = [...this.denied];
        this.denied.clear();
        for (const name of names) this.memo.delete(name);
        for (const def of this.visibleSections()) {
            if (names.some((name) => this.uses.get(def.id)?.has(name))) this.startSection(def, this.generation);
        }
        if (names.includes("alerts")) this.track(this.loadAlerts(this.generation), this.generation);
    }

    /** 計入「載入中」的工作；全部（含重試）完成後才顯示最終狀態 */
    private track(work: Promise<void>, gen: number): void {
        this.pending++;
        this.setBusy(true);
        void work.finally(() => {
            if (gen !== this.generation) return;
            this.pending--;
            if (this.pending === 0) this.finish();
        });
    }

    private loadContext(gen: number, uses: Set<DatasetName>): SectionLoadContext {
        const stockId = this.ctx?.stockId ?? "";
        return {
            stockId,
            data: <K extends DatasetName>(name: K) => {
                uses.add(name);
                return this.data(name, gen);
            },
            related: (extra) => this.deps.fetchRelated(stockId, extra, LIMITS.relatedPerCategory),
            price: () => this.deps.readPrice(),
            now: () => this.deps.now(),
        };
    }

    /** 取得資料集（同一次載入中共用同一個請求） */
    private data<K extends DatasetName>(name: K, gen: number): Promise<DatasetMap[K]> {
        // 已切換到其他股票（或已停止）：不再為舊的載入發出請求
        if (gen !== this.generation) return Promise.reject(new StaleLoadError());
        let pending = this.memo.get(name) as Promise<DatasetMap[K]> | undefined;
        if (!pending) {
            const stockId = this.ctx?.stockId ?? "";
            const retryAfter = this.retries.get(name);
            const force = this.force || retryAfter !== undefined;
            pending = this.deps.fetchDataset(name, stockId, force, force ? (retryAfter ?? this.startedAt) : undefined).then(
                (res) => {
                    if (gen === this.generation) {
                        (this.resolved as Record<string, unknown>)[name] = res.data;
                        this.metas.set(name, res.meta);
                        this.renderSummary();
                        if (name === "basic") this.renderSubtitle();
                    }
                    return res.data;
                },
                (error: unknown) => {
                    if (gen === this.generation) {
                        (isPermissionError(error) ? this.denied : this.failed).add(name);
                        // 「沒有公告」只在剛確認時成立：更新失敗後不可再匯出先前的空清單（舊公告各自帶有日期，可保留）
                        if (name === "announcements" && (isPermissionError(error) || !this.resolved.announcements?.length)) {
                            delete this.resolved.announcements;
                            this.metas.delete(name);
                        }
                    }
                    throw error;
                }
            );
            this.memo.set(name, pending);
        }
        return pending;
    }

    /** 注意 / 處置標籤：未授權時不顯示；無法確認時要明確標示，不能看起來像沒有 */
    private async loadAlerts(gen: number): Promise<void> {
        let alerts: AlertSummary | null = null;
        try {
            alerts = await this.data("alerts", gen);
        } catch (error) {
            if (gen !== this.generation) return;
            if (error instanceof ExtensionContextError) {
                this.deps.contextLost();
                return;
            }
            // 匯出使用同一份結果：不可留下先前的「查無公告」，狀態列也不再計入它的時間
            this.metas.delete("alerts");
            delete this.resolved.alerts;
            if (!isPermissionError(error)) this.resolved.alerts = alerts = { disposal: null, attention: null, disposalFailed: true, failed: 1 };
        }
        if (gen !== this.generation) return;
        const badges = this.role("badges");
        if (badges) this.write(badges, alertBadges(alerts, this.deps.now())?.value ?? "");
        this.deps.changed();
    }

    // ------------------------------------------------------------------------
    // 區塊
    // ------------------------------------------------------------------------

    /** 依設定排序並排除隱藏的區塊 */
    private visibleSections(): SectionDef[] {
        const settings = this.deps.getSettings();
        const hidden = new Set(settings.hiddenSections);
        return orderSections(
            SECTIONS.map((s) => s.id),
            settings.sectionOrder
        )
            .filter((id) => !hidden.has(id))
            .map((id) => SECTIONS.find((s) => s.id === id) as SectionDef);
    }

    private sectionHtml(def: SectionDef): SafeHtml {
        const open = this.deps.getSettings().sections[def.id] ?? def.defaultOpen;
        const loading = open || !isLazy(def);
        return html`<section class="fi-section" data-section="${def.id}" data-state="${loading ? "loading" : "idle"}"${def.feature ? new SafeHtml(" data-probing") : null}${loading ? new SafeHtml(' aria-busy="true"') : null}><button type="button" class="fi-section__header" data-action="toggle-section" data-section="${def.id}" aria-expanded="${open ? "true" : "false"}" aria-controls="fi-sec-${def.id}"><span class="fi-section__icon" aria-hidden="true">${def.icon}</span><span class="fi-section__title">${def.title}</span><span class="fi-section__meta" data-role="meta"></span>${CHEVRON}</button><div class="fi-section__body" id="fi-sec-${def.id}" role="region" aria-label="${def.title}"${open ? "" : new SafeHtml(" hidden")}>${loading ? SKELETON : null}</div></section>`;
    }

    /** 開始載入區塊；收合中的 lazy 區塊等展開時再載入 */
    private startSection(def: SectionDef, gen: number): void {
        const section = this.section(def.id);
        if (!section) return;
        const body = section.querySelector<HTMLElement>(".fi-section__body");
        if (isLazy(def) && body?.hidden) {
            this.views.delete(def.id);
            this.writeSection(section, def, "idle", "", "");
            return;
        }
        this.priceUsed.delete(def.id);
        if (!this.views.has(def.id)) this.showSkeleton(section, def);
        section.setAttribute("aria-busy", "true");
        this.track(this.runSection(def, gen), gen);
    }

    private showSkeleton(section: HTMLElement, def: SectionDef): void {
        this.writeSection(section, def, "loading", SKELETON.value, "");
        section.setAttribute("aria-busy", "true");
    }

    private async runSection(def: SectionDef, gen: number): Promise<void> {
        const run = (this.runs.get(def.id) ?? 0) + 1;
        this.runs.set(def.id, run);
        const uses = new Set<DatasetName>();
        this.uses.set(def.id, uses);
        const price = this.deps.readPrice();

        let view: SectionView | null = null;
        let failure: unknown = null;
        try {
            view = await def.load(this.loadContext(gen, uses));
        } catch (error) {
            failure = error;
        }
        // 已切換股票，或同一區塊有更新的執行（重試、股價更新）
        if (gen !== this.generation || this.runs.get(def.id) !== run) return;
        if (failure instanceof ExtensionContextError) {
            this.deps.contextLost();
            return;
        }
        const section = this.section(def.id);
        if (!section) return;

        this.errors.delete(def.id);
        this.partial.delete(def.id);
        if (view) {
            const failed = view.failed ?? [];
            const content = view.content ?? (def.emptyText && failed.length === 0 ? emptyBlock(def.emptyText) : null);
            this.views.set(def.id, { content, meta: view.meta ?? "" });
            if (failed.length) this.partial.set(def.id, failed);
            this.renderSection(section, def);
            if (def.usesPrice) this.priceUsed.set(def.id, price);
        } else if (isPermissionError(failure)) {
            this.views.set(def.id, { content: null, meta: "" });
            this.renderSection(section, def);
        } else {
            log.debug(`section ${def.id} failed`, failure);
            this.errors.add(def.id);
            if (this.views.get(def.id)?.content) {
                // 更新失敗：保留先前的內容，另外提示
                this.partial.set(def.id, [...uses].filter((name) => this.failed.has(name)));
                this.renderSection(section, def);
            } else {
                this.views.delete(def.id);
                this.writeSection(section, def, "error", errorBlock(errorMessage(failure), def.id).value, "");
            }
        }
        this.deps.changed();
    }

    private renderSection(section: HTMLElement, def: SectionDef): void {
        const view = this.views.get(def.id);
        if (!view) return;
        const failed = this.partial.get(def.id);
        const notice = failed ? partialNotice(def.id, failed.length ? failed.map((name) => DATASET_LABELS[name]) : [def.title]) : null;
        this.writeSection(section, def, view.content || notice ? "ready" : "empty", html`${view.content}${notice}`.value, view.meta);
    }

    /** 寫入區塊的狀態、標題附註與內容（只改動不同的部分） */
    private writeSection(section: HTMLElement, def: SectionDef, state: "idle" | "loading" | "ready" | "empty" | "error", content: string, meta: string): void {
        if (section.dataset.state !== state) section.dataset.state = state;
        if (state !== "loading") {
            section.removeAttribute("aria-busy");
            section.removeAttribute("data-probing");
        }
        const metaEl = section.querySelector<HTMLElement>("[data-role='meta']");
        if (metaEl && metaEl.textContent !== meta) metaEl.textContent = meta;
        const body = section.querySelector<HTMLElement>(".fi-section__body");
        if (!body || this.bodies.get(def.id) === content) return;
        this.bodies.set(def.id, content);
        this.write(body, content, section.querySelector<HTMLElement>(".fi-section__header"));
    }

    /**
     * 就地更新容器內容，保留展開中的清單與鍵盤焦點。
     * @param fallback 原本聚焦的控制項被移除時（例如「重試」完成後）改為聚焦的元素
     */
    private write(container: HTMLElement, content: string, fallback: HTMLElement | null = null): void {
        const doc = container.ownerDocument;
        const next = parseFragment(doc, content);

        for (const panel of container.querySelectorAll<HTMLElement>("[id^='fi-more-']")) {
            if (isSafeId(panel.id) && !panel.hidden) setExpanded(next, panel.id, true);
        }
        // 分類的 id 依順序編號，順序可能改變，因此以名稱對應
        const categories = new Map([...container.querySelectorAll<HTMLElement>("[data-action='toggle-cat']")].map((head) => [categoryKey(head), head.getAttribute("aria-expanded") ?? "false"]));
        for (const head of next.querySelectorAll<HTMLElement>("[data-action='toggle-cat']")) {
            const expanded = categories.get(categoryKey(head));
            const id = head.getAttribute("aria-controls") ?? "";
            const panel = expanded !== undefined && isSafeId(id) ? next.querySelector<HTMLElement>(`#${id}`) : null;
            if (!panel || expanded === undefined) continue;
            head.setAttribute("aria-expanded", expanded);
            panel.hidden = expanded !== "true";
        }

        const active = doc.activeElement;
        const focused = active && container.contains(active) ? active : null;
        const selector = focused ? focusSelectorFor(focused) : null;
        morphChildren(container, next);
        if (focused && !container.contains(doc.activeElement)) {
            const again = selector ? container.querySelector<HTMLElement>(selector) : null;
            (again ?? fallback)?.focus({ preventScroll: true });
        }
    }

    /** 展開 / 收合區塊；第一次展開時載入 lazy 區塊 */
    private setOpen(id: string, open: boolean): void {
        const section = this.section(id);
        const def = SECTIONS.find((s) => s.id === id);
        const header = section?.querySelector<HTMLElement>(".fi-section__header");
        const body = section?.querySelector<HTMLElement>(".fi-section__body");
        if (!section || !def || !header || !body) return;
        body.hidden = !open;
        header.setAttribute("aria-expanded", open ? "true" : "false");
        if (open && section.dataset.state === "idle" && !this.deferred) this.startSection(def, this.generation);
    }

    /** 套用各區塊的展開狀態（例如設定頁「重設」或其他分頁的變更） */
    applySectionStates(sections: Record<string, boolean>): void {
        if (!this.el) return;
        for (const def of SECTIONS) {
            const body = this.section(def.id)?.querySelector<HTMLElement>(".fi-section__body");
            const open = sections[def.id] ?? def.defaultOpen;
            if (body && body.hidden === open) this.setOpen(def.id, open);
        }
        this.deps.changed();
    }

    /** 套用區塊的排序與隱藏設定；已載入的區塊只移動位置，新顯示的才載入 */
    applyLayout(): void {
        const container = this.role("body");
        if (!container) return;
        const wanted = this.visibleSections();
        const ids = new Set(wanted.map((def) => def.id));
        for (const section of container.querySelectorAll<HTMLElement>(".fi-section")) {
            const id = section.dataset.section ?? "";
            if (ids.has(id)) continue;
            section.remove();
            this.runs.set(id, (this.runs.get(id) ?? 0) + 1); // 丟棄進行中的結果
            for (const map of [this.uses, this.views, this.bodies, this.partial, this.priceUsed]) map.delete(id);
            this.errors.delete(id);
        }
        const added: SectionDef[] = [];
        let cursor = container.firstElementChild;
        for (const def of wanted) {
            const existing = this.section(def.id);
            if (existing && existing === cursor) {
                cursor = cursor.nextElementSibling;
                continue;
            }
            if (existing) container.insertBefore(existing, cursor);
            else {
                container.insertBefore(parseFragment(container.ownerDocument, this.sectionHtml(def).value), cursor);
                added.push(def);
            }
        }
        if (!this.deferred) {
            for (const def of added) this.startSection(def, this.generation);
            this.renderSummary();
            if (this.pending === 0) this.finish();
        }
        this.deps.changed();
    }

    /**
     * 重試區塊：只重抓失敗的資料集，並重跑所有用到它們的區塊
     * （例如基本資料恢復後，財務指標的市值也要一起更新）。
     */
    private retrySection(id: string): void {
        const def = SECTIONS.find((s) => s.id === id);
        const section = this.section(id);
        if (!def || !section || !this.ctx || this.deferred) return;
        const missing = new Set([...this.failed, ...[...this.partial.values()].flat()]);
        const names = [...(this.uses.get(id) ?? [])].filter((name) => missing.has(name));
        for (const name of names) {
            const meta = this.metas.get(name);
            // 部分成功的資料集：已取得的部分沿用，只重抓失敗的部分
            this.retries.set(name, meta && !meta.stale ? meta.fetchedAt : this.startedAt);
            this.memo.delete(name);
            this.failed.delete(name);
        }
        const gen = this.generation;
        const affected = this.visibleSections().filter((d) => d.id === id || [...(this.uses.get(d.id) ?? [])].some((name) => names.includes(name)));
        for (const d of affected) {
            // 沒有可保留的內容，或按下重試的區塊只顯示說明文字：改為骨架，讓使用者知道正在載入
            if (d.id === id && !this.partial.has(id)) this.views.delete(id);
            this.errors.delete(d.id);
            this.partial.delete(d.id);
            this.startSection(d, gen);
        }
        this.deps.changed();
    }

    /**
     * 股價出現或變動時，重新計算依股價計算的內容（市值、目標價潛在空間），不重新抓資料。
     * 📌 富果切換個股時代碼常比股價先出現：區塊若在股價出現前完成，市值會暫時是「—」。
     * 📌 盤中股價持續跳動：最多每 5 秒更新一次；摘要與各區塊一起更新，數字才會一致。
     */
    syncPrice(price: number | null): void {
        if (price === null || !this.el) return;
        const gen = this.generation;
        const now = this.deps.now().getTime();
        let updated = false;
        for (const def of SECTIONS) {
            if (!def.usesPrice || !this.priceUsed.has(def.id)) continue;
            const used = this.priceUsed.get(def.id) ?? null;
            if (used === price || (used !== null && now - this.lastPriceRefresh < PRICE_REFRESH_MS)) continue;
            this.priceUsed.delete(def.id);
            void this.runSection(def, gen);
            updated = true;
        }
        if (updated) {
            this.lastPriceRefresh = now;
            this.renderSummary();
        }
    }

    // ------------------------------------------------------------------------
    // 標題列與狀態
    // ------------------------------------------------------------------------

    /** 富果稍晚才更新名稱 / 市場別時，同步更新標題 */
    updateIdentity(ctx: StockContext): void {
        if (!this.el || !this.ctx || ctx.stockId !== this.ctx.stockId) return;
        this.ctx = ctx;
        const name = this.role("name");
        const code = this.role("code");
        if (name && !this.resolved.basic?.shortName && ctx.name) name.textContent = ctx.name;
        if (code) code.textContent = [ctx.stockId, ctx.market].filter(Boolean).join(" · ");
        this.deps.changed();
    }

    private shellHtml(ctx: StockContext): SafeHtml {
        return html`<div class="fi-card__header" data-role="header"><div class="fi-card__top"><button type="button" class="fi-icon-btn fi-card__star" data-action="toggle-watch" data-role="watch" aria-pressed="false" title="加入自選" aria-label="加入自選">☆</button><div class="fi-card__titles" data-action="toggle-card" title="點擊收合 / 展開"><div class="fi-card__name"><span class="fi-card__name-text" data-role="name">${ctx.name || ctx.stockId}</span><span class="fi-card__code" data-role="code">${[ctx.stockId, ctx.market].filter(Boolean).join(" · ")}</span></div><div class="fi-card__sub" data-role="sub"></div></div><div class="fi-card__actions"><button type="button" class="fi-icon-btn" data-action="toggle-note" data-role="note-toggle" aria-expanded="false" aria-controls="fi-memo" title="個股筆記" aria-label="個股筆記">✎</button><button type="button" class="fi-icon-btn" data-action="toggle-more" data-role="more-toggle" aria-expanded="false" aria-controls="fi-more-actions" title="更多：複製文字、下載 CSV、比較" aria-label="更多動作">⋯</button><button type="button" class="fi-icon-btn" data-action="refresh" title="重新整理（略過快取）" aria-label="重新整理"><span class="fi-spin" aria-hidden="true">⟳</span></button><button type="button" class="fi-icon-btn" data-action="cycle-position" data-role="position" title="切換位置" aria-label="切換資訊卡位置">⇄</button><button type="button" class="fi-icon-btn" data-action="popout" title="在獨立視窗開啟" aria-label="在獨立視窗開啟">❐</button><button type="button" class="fi-icon-btn" data-action="toggle-card" data-role="collapse" aria-expanded="true" title="收合" aria-label="收合資訊卡">▴</button><button type="button" class="fi-icon-btn" data-action="hide-card" title="隱藏資訊卡（可用工具列的「資訊卡」開關重新顯示）" aria-label="隱藏資訊卡">✕</button></div></div><div class="fi-card__badges" data-role="badges"></div><div class="fi-card__more" id="fi-more-actions" data-role="more" role="group" aria-label="更多動作" hidden><button type="button" class="fi-icon-btn fi-icon-btn--text" data-action="copy-text" title="複製目前已載入的資料摘要">📋 複製文字</button><button type="button" class="fi-icon-btn fi-icon-btn--text" data-action="download-csv" title="下載目前已載入的資料">⬇ 下載 CSV</button><button type="button" class="fi-icon-btn fi-icon-btn--text" data-action="compare" title="與其他個股並排比較">⚖ 比較</button></div><div class="fi-card__status" role="status" aria-live="polite" data-role="status"></div><div class="fi-summary" data-role="summary"></div></div><div class="fi-memo" id="fi-memo" data-role="memo" hidden><textarea class="fi-memo__input" data-role="note" data-code="${ctx.stockId}" rows="3" maxlength="${LIMITS.noteLength}" readonly aria-label="${`${ctx.name || ctx.stockId} 的筆記`}" placeholder="寫下這檔股票的筆記（只存在這台電腦，自動儲存）"></textarea><div class="fi-memo__status" data-role="note-status" aria-live="polite"></div></div><div class="fi-card__body" data-role="body">${this.visibleSections().map((def) => this.sectionHtml(def))}</div>`;
    }

    private finish(): void {
        this.setBusy(false);
        const parts: string[] = [];
        // 只計入這次載入用到的資料集：收合後沒有重抓的區塊，不該讓狀態停在它的舊時間
        const metas = [...this.metas].filter(([name]) => this.memo.has(name)).map(([, meta]) => meta);
        const stale = metas.filter((m) => m.stale);
        if (metas.length > 0) {
            const now = this.deps.now();
            // 有離線快取時只看它們的時間：其他資料可能是剛取得的
            const oldest = Math.min(...(stale.length ? stale : metas).map((m) => m.fetchedAt));
            const time = timeText(oldest, now);
            if (stale.length) parts.push(`⚠ 網路異常，${stale.length < metas.length ? "部分資料為" : "顯示"}離線快取（${time}）`);
            else if (now.getTime() - oldest > 60_000) parts.push(`快取資料 · 取得於 ${time}`);
            else parts.push(`更新於 ${time}`);
            if (this.errors.size > 0) parts.push(`${this.errors.size} 個區塊載入失敗`);
            const partial = [...this.partial.keys()].filter((id) => !this.errors.has(id)).length;
            if (partial > 0) parts.push(`${partial} 個區塊部分資料載入失敗`);
        } else if (this.errors.size > 0) parts.push("⚠ 資料載入失敗，可點區塊內的「重試」");
        this.setStatus(parts.join(" · "), stale.length > 0 || this.errors.size > 0 || this.partial.size > 0);
    }

    private renderSubtitle(): void {
        const sub = this.role("sub");
        const basic = this.resolved.basic;
        if (!sub || !basic) return;
        this.write(sub, html`${basic.fullName ? html`<span>${basic.fullName}</span>` : null}${basic.listedDate ? html`<span>上市櫃 ${basic.listedDate}</span>` : null}`.value);
        const name = this.role("name");
        if (name && basic.shortName && name.textContent !== basic.shortName) name.textContent = basic.shortName;
    }

    /** 標題列的重點摘要（資料陸續到達時更新）；隱藏的區塊不列出，否則點了沒有地方可跳 */
    private renderSummary(): void {
        const summary = this.role("summary");
        if (!summary) return;
        const items: SummaryItem[] = [];
        const major = this.resolved.major;
        const today = major?.periods[0];
        if (today) items.push({ label: "主1", value: fmtPercent(today.ratio, 2, true), tone: trendOf(today.ratio), section: "major", title: "主力買賣超占成交量（1 日）" });
        else if (major?.failedDays?.includes(1)) items.push({ label: "主1", value: "暫缺", tone: "flat", section: "major", title: "1 日主力買賣載入失敗，可在「主力買賣」區塊重試" });
        const market = this.resolved.market;
        if (market?.trust) items.push({ label: "投信", value: `連${market.trust.direction === "buy" ? "買" : "賣"}${market.trust.days}`, tone: market.trust.direction === "buy" ? "up" : "down", section: "continuous", title: "投信連續買賣超天數" });
        if (market?.foreign) items.push({ label: "外資", value: `連${market.foreign.direction === "buy" ? "買" : "賣"}${market.foreign.days}`, tone: market.foreign.direction === "buy" ? "up" : "down", section: "continuous", title: "外資連續買賣超天數" });
        // 本益比為 0 代表近四季虧損、不適用，不放進摘要
        if (market && market.pe.value !== null && market.pe.value > 0) items.push({ label: "本益比", value: fmtNumber(market.pe.value, 2), tone: "flat", section: "finance", title: "本益比（近四季）" });
        if (market && market.dividendYield.value !== null) items.push({ label: "殖利率", value: fmtPercent(market.dividendYield.value, 2), tone: "flat", section: "finance", title: "現金殖利率" });
        const ratings = this.resolved.ratings;
        const price = this.deps.readPrice();
        if (ratings && price) {
            const stats = ratingStats(ratings, epochDayMonthsAgo(taipeiParts(this.deps.now()), LIMITS.ratingMonths));
            if (stats.avg !== null) {
                const up = ((stats.avg - price) / price) * 100;
                items.push({ label: "目標均價", value: fmtPercent(up, 1, true), tone: trendOf(up), section: "rating", title: `近 ${LIMITS.ratingMonths} 個月平均目標價 ${fmtNumber(stats.avg, 2)}（${stats.count} 筆）相對現價` });
            }
        }
        const hidden = new Set(this.deps.getSettings().hiddenSections);
        this.write(summary, summaryChips(items.filter((item) => !hidden.has(item.section))).value);
    }

    private setStatus(text: string, warn = false): void {
        this.status = { text, warn };
        this.renderStatus();
    }

    /** 短暫顯示操作結果，之後恢復原本的狀態 */
    flash(text: string, warn = false): void {
        this.clearFlash();
        this.flashing = { text, warn };
        this.flashTimer = setTimeout(() => {
            this.clearFlash();
            this.renderStatus();
        }, FLASH_MS);
        this.renderStatus();
    }

    private clearFlash(): void {
        if (this.flashTimer !== null) clearTimeout(this.flashTimer);
        this.flashTimer = null;
        this.flashing = null;
    }

    private renderStatus(): void {
        const el = this.role("status");
        if (!el) return;
        const { text, warn } = this.flashing ?? this.status;
        if (el.textContent === text && el.classList.contains("fi-card__status--warn") === warn) return;
        el.textContent = text;
        el.classList.toggle("fi-card__status--warn", warn);
        this.deps.changed();
    }

    private setBusy(busy: boolean): void {
        this.el?.querySelector("[data-action='refresh']")?.setAttribute("aria-busy", busy ? "true" : "false");
    }

    private section(id: string): HTMLElement | null {
        return isSafeId(id) ? (this.el?.querySelector<HTMLElement>(`.fi-section[data-section="${id}"]`) ?? null) : null;
    }

    private role(name: string): HTMLElement | null {
        return this.el?.querySelector<HTMLElement>(`[data-role='${name}']`) ?? null;
    }

    // ------------------------------------------------------------------------
    // 自選與筆記
    // ------------------------------------------------------------------------

    /** 自選或筆記有變更（本分頁、其他分頁或設定頁） */
    onUserData(change: UserDataChange): void {
        if (!this.ctx || !this.el || this.deferred) return;
        if (change.watchlist) void this.refreshWatched();
        if (!change.notes.includes(this.note.code)) return;
        if (this.note.editing) this.note.externalChange = true;
        else void this.loadNote();
    }

    private stockRef(): StockRef {
        const code = this.ctx?.stockId ?? "";
        return { code, name: this.resolved.basic?.shortName || this.ctx?.name || code };
    }

    private async refreshWatched(): Promise<void> {
        const code = this.ctx?.stockId;
        try {
            const list = await this.deps.user.loadWatchlist();
            if (code === this.ctx?.stockId) this.setWatched(list.some((s) => s.code === code));
        } catch (error) {
            log.warn("讀取自選清單失敗：", error);
        }
    }

    private setWatched(watched: boolean): void {
        this.watched = watched;
        const button = this.role("watch");
        const label = watched ? "從自選移除" : "加入自選";
        if (!button || button.getAttribute("aria-label") === label) return;
        button.textContent = watched ? "★" : "☆";
        button.title = label;
        button.setAttribute("aria-label", label);
        button.setAttribute("aria-pressed", watched ? "true" : "false");
        this.deps.changed();
    }

    private async toggleWatched(): Promise<void> {
        const stock = this.stockRef();
        try {
            const watched = await this.deps.user.setWatched(stock, !this.watched);
            if (stock.code !== this.ctx?.stockId) return;
            this.setWatched(watched);
            this.flash(watched ? `已將 ${stock.name} 加入自選` : `已將 ${stock.name} 從自選移除`);
        } catch (error) {
            if (stock.code === this.ctx?.stockId) this.flash(`⚠ ${errorMessage(error)}`, true);
        }
    }

    private async loadNote(): Promise<void> {
        const note = this.note;
        let text: string;
        try {
            text = await this.deps.user.loadNote(note.code);
        } catch (error) {
            log.warn("讀取筆記失敗：", error);
            if (note === this.note) this.setNoteStatus("⚠ 筆記載入失敗，請重新開啟筆記欄");
            return;
        }
        // 已切換股票，或讀取期間使用者開始輸入
        if (note !== this.note || note.editing || note.text !== note.saved) return;
        const first = !note.loaded;
        note.text = note.saved = text;
        note.loaded = true;
        const area = this.noteArea();
        if (area) {
            area.readOnly = false;
            if (area.value !== text) area.value = text;
        }
        if (first) this.setNoteStatus("");
        // 有筆記時直接顯示，不必記得去打開
        if (first && text) this.setNoteOpen(true);
        this.renderNoteToggle();
        this.deps.changed();
    }

    private noteArea(): HTMLTextAreaElement | null {
        return this.role("note") as HTMLTextAreaElement | null;
    }

    private setNoteOpen(open: boolean): void {
        const panel = this.role("memo");
        if (!panel) return;
        panel.hidden = !open;
        this.role("note-toggle")?.setAttribute("aria-expanded", open ? "true" : "false");
        if (open && !this.note.loaded && !this.deferred) void this.loadNote();
    }

    /** 開啟筆記後捲到看得見的位置並聚焦：筆記欄在內容最上方，捲到下方時按 ✎ 會看不到它 */
    private revealNote(): void {
        if (!this.el) return;
        if (this.el.classList.contains("fi-card--floating")) this.el.scrollTop = 0;
        else {
            this.el.style.setProperty("--fi-scroll-margin", `${this.stickyOffset()}px`);
            this.role("memo")?.scrollIntoView({ block: "nearest" });
        }
        this.noteArea()?.focus({ preventScroll: true });
    }

    private renderNoteToggle(): void {
        const toggle = this.role("note-toggle");
        const label = this.note.text.trim() ? "個股筆記（已有內容）" : "個股筆記";
        if (!toggle || toggle.title === label) return;
        toggle.title = label;
        toggle.setAttribute("aria-label", label);
        toggle.classList.toggle("fi-icon-btn--on", label !== "個股筆記");
    }

    private setNoteStatus(text: string): void {
        const el = this.role("note-status");
        if (!el || el.textContent === text) return;
        el.textContent = text;
        this.deps.changed();
    }

    /** 編輯筆記；target 可能位於彈出視窗，以 data-code 判斷屬於哪一檔 */
    handleEdit(target: HTMLElement, type: "input" | "blur"): void {
        if (target.dataset.role !== "note") return;
        const code = target.dataset.code ?? "";
        if (code !== this.note.code) {
            // 頁面剛切換股票、彈出視窗還沒更新：內容仍屬於上一檔
            if (type === "input") {
                const text = (target as HTMLTextAreaElement).value;
                this.deps.user.saveNote(code, text).catch((error: unknown) => {
                    log.warn("儲存筆記失敗：", error);
                    this.deps.noteLost(code, text);
                });
            }
            return;
        }
        if (type === "blur") {
            this.note.editing = false;
            void this.flushNote().then(() => {
                if (code !== this.note.code || !this.note.externalChange || this.note.editing) return;
                this.note.externalChange = false;
                return this.loadNote();
            });
            return;
        }
        this.note.editing = true;
        this.note.text = (target as HTMLTextAreaElement).value;
        const area = this.noteArea();
        if (area && area !== target) area.value = this.note.text;
        this.setNoteStatus("儲存中…");
        this.renderNoteToggle();
        if (this.noteTimer !== null) clearTimeout(this.noteTimer);
        this.noteTimer = setTimeout(() => void this.flushNote(), NOTE_SAVE_DELAY_MS);
        this.deps.changed();
    }

    /** 立即儲存尚未寫入的筆記（切換股票、離開頁面、離開輸入框） */
    async flushNote(): Promise<void> {
        if (this.noteTimer !== null) clearTimeout(this.noteTimer);
        this.noteTimer = null;
        const note = this.note;
        const text = note.text;
        if (text === note.saved) return;
        try {
            await this.deps.user.saveNote(note.code, text);
            note.saved = text;
            if (note === this.note && note.text === text) this.setNoteStatus("已儲存");
        } catch (error) {
            log.warn("儲存筆記失敗：", error);
            if (note === this.note && this.el) this.setNoteStatus("⚠ 筆記儲存失敗，請先複製內容再重新整理頁面");
            else this.deps.noteLost(note.code, text);
        }
    }

    // ------------------------------------------------------------------------
    // 複製與匯出
    // ------------------------------------------------------------------------

    /** 匯出目前已載入的資料；沒有任何資料時提示並回傳 null */
    private exportInput(): ExportInput | null {
        if (!this.ctx) return null;
        // 以 metas 判斷：公告載入失敗時 resolved 也會有一筆「無法確認」
        if (this.metas.size === 0) {
            this.flash("⚠ 資料尚未載入，請稍後再試", true);
            return null;
        }
        return { stockId: this.ctx.stockId, name: this.stockRef().name, market: this.ctx.market, price: this.deps.readPrice(), now: this.deps.now(), data: { ...this.resolved } };
    }

    private async copySummary(doc: Document): Promise<void> {
        const input = this.exportInput();
        if (!input) return;
        const ok = await copyText(buildSummaryText(input), doc);
        this.flash(ok ? "已複製到剪貼簿" : "⚠ 瀏覽器不允許寫入剪貼簿，請再試一次", !ok);
    }

    private downloadData(doc: Document): void {
        const input = this.exportInput();
        if (!input) return;
        try {
            downloadCsv(`${input.stockId}_${input.name}_${taipeiDate(input.now, "")}.csv`, buildCsv(input), doc);
            this.flash("已下載 CSV");
        } catch (error) {
            log.warn("下載 CSV 失敗：", error);
            this.flash("⚠ 無法下載檔案", true);
        }
    }

    // ------------------------------------------------------------------------
    // 版面
    // ------------------------------------------------------------------------

    private ensureElement(): HTMLElement {
        if (this.el) return this.el;
        const el = document.createElement("div");
        el.id = CARD_ID;
        el.className = "fi-root";
        el.setAttribute("role", "complementary");
        el.setAttribute("aria-label", "富果整合器資訊卡");
        el.addEventListener("click", (event) => this.handleClick(event));
        el.addEventListener("input", (event) => this.handleEdit(event.target as HTMLElement, "input"));
        el.addEventListener("focusout", (event) => this.handleEdit(event.target as HTMLElement, "blur"));
        this.el = el;
        return el;
    }

    /**
     * 依設定把卡片放到正確位置（嵌入頁面或浮動於 body）。
     * 📌 嵌入時放在富果個股頁首「之後」：頁首是 sticky，放在裡面會跟著釘住，
     *    捲動時卡片不動，還會蓋住下方的富果內容。
     */
    mount(doc: Document = document): void {
        const el = this.el;
        if (!el) return;
        if (this.deps.getSettings().position !== "default") {
            if (el.parentElement !== doc.body) doc.body.appendChild(el);
            return;
        }
        const header = doc.querySelector(FUGLE.header);
        if (!header) return;
        const following = el.parentElement === header.parentElement && (header.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
        if (!following) header.after(el);
    }

    /** 富果重新渲染頁首時，卡片可能被移除或留在錯誤的位置：重新掛上（不重新載入資料） */
    ensureMounted(): void {
        if (this.el && this.ctx) this.mount();
    }

    /** 套用位置、顯示、收合等設定 */
    applySettings(settings: UiSettings = this.deps.getSettings()): void {
        const el = this.el;
        if (!el) return;
        const wasHidden = el.hidden;
        el.classList.toggle("fi-card--floating", settings.position !== "default");
        el.classList.toggle("fi-card--right", settings.position === "right");
        el.classList.toggle("fi-card--left", settings.position === "left");
        el.hidden = !settings.visible || this.suppressed;

        const body = this.role("body");
        if (body) body.hidden = settings.collapsed;
        const collapse = this.role("collapse");
        if (collapse) {
            collapse.textContent = settings.collapsed ? "▾" : "▴";
            collapse.setAttribute("aria-expanded", settings.collapsed ? "false" : "true");
            collapse.title = settings.collapsed ? "展開" : "收合";
            collapse.setAttribute("aria-label", settings.collapsed ? "展開資訊卡" : "收合資訊卡");
        }
        const position = this.role("position");
        if (position) position.title = `切換位置（目前：${POSITION_LABEL[settings.position]}）`;
        this.mount();
        if (this.deferred) this.activate();
        else if (wasHidden && !el.hidden) this.refreshIfStale();
    }

    /** 彈出視窗開啟時隱藏頁面上的卡片，避免同一份資訊出現兩次 */
    setSuppressed(suppressed: boolean): void {
        if (this.suppressed === suppressed) return;
        this.suppressed = suppressed;
        this.applySettings();
    }

    private observeHeader(): void {
        if (typeof ResizeObserver === "undefined" || !this.el) return;
        this.resizeObserver?.disconnect();
        const header = this.role("header");
        if (!header) return;
        this.resizeObserver = new ResizeObserver(() => {
            this.el?.style.setProperty("--fi-header-h", `${Math.ceil(header.getBoundingClientRect().height)}px`);
        });
        this.resizeObserver.observe(header);
    }

    remove(): void {
        void this.flushNote();
        this.generation++;
        this.clearFlash();
        this.resizeObserver?.disconnect();
        this.resizeObserver = null;
        this.el?.remove();
        this.el = null;
        this.ctx = null;
        this.deferred = false;
        this.deps.changed();
    }

    // ------------------------------------------------------------------------
    // 互動（事件委派；彈出視窗的點擊也會轉到這裡）
    // ------------------------------------------------------------------------

    private handleClick(event: MouseEvent): void {
        const target = (event.target as Element | null)?.closest<HTMLElement>("[data-action], a[data-fi-nav]");
        if (target) this.handleAction(target, event);
    }

    /**
     * 處理互動。target 可能位於彈出視窗中，因此一律以屬性找出本頁卡片中對應的元素。
     */
    handleAction(target: HTMLElement, event: MouseEvent): void {
        if (target.matches("a[data-fi-nav]")) {
            if (!shouldInterceptClick(event)) return;
            event.preventDefault();
            this.deps.navigate(target.dataset.fiNav ?? "");
            return;
        }
        const settings = this.deps.getSettings();
        const doc = target.ownerDocument;
        switch (target.dataset.action) {
            case "toggle-card":
                this.deps.updateSettings({ collapsed: !settings.collapsed });
                break;
            case "toggle-section": {
                const id = target.dataset.section ?? "";
                const body = this.section(id)?.querySelector<HTMLElement>(".fi-section__body");
                if (!body) return;
                const open = Boolean(body.hidden);
                this.setOpen(id, open);
                this.deps.setSection(id, open);
                break;
            }
            case "expand": {
                const id = target.dataset.target ?? "";
                const panel = isSafeId(id) ? this.el?.querySelector<HTMLElement>(`#${id}`) : null;
                if (!panel || !this.el) return;
                setExpanded(this.el, id, Boolean(panel.hidden));
                break;
            }
            case "toggle-cat": {
                const id = target.getAttribute("aria-controls") ?? "";
                const body = isSafeId(id) ? this.el?.querySelector<HTMLElement>(`#${id}`) : null;
                const head = body ? this.el?.querySelector<HTMLElement>(`[aria-controls="${id}"]`) : null;
                if (!body || !head) return;
                body.hidden = !body.hidden;
                head.setAttribute("aria-expanded", body.hidden ? "false" : "true");
                break;
            }
            case "toggle-watch":
                void this.toggleWatched();
                return;
            case "toggle-note": {
                const open = Boolean(this.role("memo")?.hidden);
                this.setNoteOpen(open);
                if (open && doc === this.el?.ownerDocument) this.revealNote();
                break;
            }
            case "toggle-more": {
                const panel = this.role("more");
                if (!panel) return;
                panel.hidden = !panel.hidden;
                this.role("more-toggle")?.setAttribute("aria-expanded", panel.hidden ? "false" : "true");
                break;
            }
            case "copy-text":
                void this.copySummary(doc);
                return;
            case "download-csv":
                this.downloadData(doc);
                return;
            case "compare":
                if (this.ctx) this.deps.openCompare(this.ctx.stockId, doc);
                return;
            case "category":
                if (target.dataset.type && target.dataset.name) this.deps.openCategory(target.dataset.type as CategoryType, target.dataset.name, doc);
                return;
            case "retry":
                this.retrySection(target.dataset.section ?? "");
                return;
            case "refresh":
                // 連按時沿用進行中的更新
                if (this.force && this.pending > 0 && this.deps.now().getTime() - this.startedAt < REFRESH_GUARD_MS) return;
                this.reload(true);
                return;
            case "cycle-position": {
                const next = POSITION_ORDER[(POSITION_ORDER.indexOf(settings.position) + 1) % POSITION_ORDER.length] ?? "right";
                this.deps.updateSettings({ position: next });
                // 卡片被移到新位置（DOM 重新掛載）後焦點會遺失：放回同一個按鈕
                this.el?.querySelector<HTMLElement>("[data-action='cycle-position']")?.focus({ preventScroll: true });
                return;
            }
            case "popout":
                this.deps.popout();
                return;
            case "hide-card":
                this.deps.updateSettings({ visible: false });
                // 卡片隱藏後，把焦點移到工具列的「資訊卡」開關，鍵盤使用者可直接重新開啟
                doc.querySelector<HTMLElement>("#fi-toolbar input[data-action='visible']")?.focus({ preventScroll: true });
                return;
            case "goto":
                this.goto(target.dataset.section ?? "");
                return;
            default:
                return;
        }
        this.deps.changed();
    }

    /** 從摘要跳到對應區塊：自動展開卡片與區塊並捲動（區塊已隱藏時不做事） */
    private goto(id: string): void {
        const section = this.section(id);
        if (!section || !this.el) return;
        if (this.deps.getSettings().collapsed) this.deps.updateSettings({ collapsed: false });
        if (section.querySelector<HTMLElement>(".fi-section__body")?.hidden) {
            this.setOpen(id, true);
            this.deps.setSection(id, true);
        }
        if (this.el.classList.contains("fi-card--floating")) {
            const headerHeight = this.role("header")?.offsetHeight ?? 0;
            this.el.scrollTo({ top: Math.max(0, section.offsetTop - headerHeight), behavior: "smooth" });
        } else {
            this.el.style.setProperty("--fi-scroll-margin", `${this.stickyOffset()}px`);
            section.scrollIntoView({ behavior: "smooth", block: "start" });
        }
        section.querySelector<HTMLElement>(".fi-section__header")?.focus({ preventScroll: true });
        this.deps.changed();
    }

    /** 嵌入時，捲動容器頂端被富果固定頁首遮住的高度 */
    private stickyOffset(): number {
        const header = document.querySelector(FUGLE.header);
        if (!header || !this.el) return 0;
        let scroller: Element | null = this.el.parentElement;
        while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
        const top = scroller && scroller !== document.documentElement && scroller !== document.body ? scroller.getBoundingClientRect().top : 0;
        return Math.max(0, Math.round(header.getBoundingClientRect().bottom - top)) + 8;
    }
}
