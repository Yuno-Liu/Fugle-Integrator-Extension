/**
 * ============================================================================
 * 🔍 搜尋視窗：個股 / ETF / 概念 / 產業 / 集團
 * ============================================================================
 *
 * - 輸入防抖 120ms，由 background 的資料庫索引排序（完全符合 > 開頭符合 > 包含）
 * - ↑ / ↓ 選擇、Enter 開啟、Esc 關閉；滑鼠中鍵可在新分頁開啟個股
 * - 尚未輸入時列出自選與最近瀏覽，可直接開啟或以 ☆ / ★ 加入、移除自選
 * - 分類詳情可再篩選，返回時保留先前的搜尋結果與捲動位置
 *
 * 📌 role="listbox" 只包住選項本身；篩選框、返回鈕、☆ 按鈕都在它外面，
 *    否則輔助技術會略過這些控制項。
 */

import type { CategoryType, RelatedStock, SearchResults } from "../shared/types";
import { LIMITS, STOCK_ID_PATTERN, stockPath } from "../shared/constants";
import { clearRecentStocks, loadRecentStocks, loadWatchlist, setWatched } from "../shared/userdata";
import type { StockRef } from "../shared/userdata";
import { normalizeSearchText } from "../core/stockIndex";
import { fmtNumber } from "../utils/format";
import { SafeHtml, html } from "../utils/html";
import { debounce } from "../utils/timing";
import { errorMessage, log } from "../utils/log";
import { query } from "./api";
import { isImeComposing, openModal } from "./modal";
import type { ModalHandle } from "./modal";
import { shouldInterceptClick } from "./navigation";

export interface SearchDeps {
    currentStockId: () => string | null;
    navigate: (code: string) => void;
}

const MODAL_ID = "fi-search-modal";
const LIST_ID = "fi-search-list";
const RECENT_KEY = "fi.recentSearches";
const RECENT_LIMIT = 8;
/** 自選預設顯示的檔數，其餘按「顯示全部」展開，最近瀏覽才不會被擠到太下面 */
const WATCH_VISIBLE = 12;

/** 以原字串標示符合的片段（比對使用與索引相同的正規化） */
export function highlight(text: string, query: string): SafeHtml {
    const q = normalizeSearchText(query);
    if (!q) return html`${text}`;
    const normalized = text.normalize("NFKC").toLowerCase().replace(/臺/g, "台");
    // 只有在正規化不改變長度時，索引才能對應回原字串
    if (normalized.length !== text.length) return html`${text}`;
    const at = normalized.replace(/\s/g, " ").indexOf(q);
    if (at < 0) return html`${text}`;
    return html`${text.slice(0, at)}<mark class="fi-mark">${text.slice(at, at + q.length)}</mark>${text.slice(at + q.length)}`;
}

/**
 * 將輸入轉為股票代碼；不像代碼時回傳 null。
 * 📌 必須以數字開頭：「TSMC」「AI」也符合代碼格式，但不是台股代碼。
 */
export function toStockCode(text: string): string | null {
    const code = text.normalize("NFKC").trim().toUpperCase();
    return /^\d/.test(code) && STOCK_ID_PATTERN.test(code) ? code : null;
}

/** 向資料庫查詢最新名稱（自選與最近瀏覽存的是加入當時的名稱）；查詢失敗時回傳已取得的部分 */
export async function lookupStocks(codes: readonly string[]): Promise<Map<string, RelatedStock>> {
    const unique = [...new Set(codes)];
    const found = new Map<string, RelatedStock>();
    try {
        for (let i = 0; i < unique.length; i += LIMITS.watchlist) {
            for (const s of await query({ type: "stocks", codes: unique.slice(i, i + LIMITS.watchlist) })) found.set(s.code, s);
        }
    } catch (error) {
        log.debug("無法更新個股名稱", error);
    }
    return found;
}

async function loadRecent(): Promise<string[]> {
    try {
        const stored = await chrome.storage.local.get(RECENT_KEY);
        const list = stored[RECENT_KEY];
        return Array.isArray(list) ? list.filter((v): v is string => typeof v === "string").slice(0, RECENT_LIMIT) : [];
    } catch {
        return [];
    }
}

async function saveRecent(query: string): Promise<void> {
    const q = query.trim();
    if (!q) return;
    try {
        const list = (await loadRecent()).filter((v) => v !== q);
        await chrome.storage.local.set({ [RECENT_KEY]: [q, ...list].slice(0, RECENT_LIMIT) });
    } catch {
        // 忽略
    }
}

/** 個股列的右側說明；ETF 等沒有股本者略過 */
function stockMeta(stock: RelatedStock, self: string | null): string {
    return [stock.code === self ? "目前" : "", stock.capital > 0 ? `股本 ${fmtNumber(stock.capital, stock.capital >= 100 ? 0 : 1)} 億` : ""].filter(Boolean).join(" · ");
}

export function openSearch(deps: SearchDeps, initialCategory?: { type: CategoryType; name: string }, doc: Document = document): ModalHandle {
    let requestSeq = 0;
    let activeIndex = -1;
    let lastQuery = "";
    let savedResults: { html: string; scroll: number; active: number; query: string | null } | null = null;
    /** 目前畫面上的結果所對應的查詢字串（null 表示畫面上不是這次輸入的結果） */
    let renderedQuery: string | null = null;

    const modal = openModal({ id: MODAL_ID, title: "🔍 搜尋個股 / 概念 / 產業 / 集團", onClose: () => search.cancel(), doc });
    modal.body.innerHTML = html`<div class="fi-search__field"><input type="search" class="fi-search__input" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-label="搜尋關鍵字" placeholder="股票代號、名稱，或 AI、散熱、台積電集團…" autocomplete="off" spellcheck="false"><span class="fi-search__hint">Esc 關閉</span></div><div class="fi-search__status" role="status" data-status></div><div class="fi-search__results" id="fi-search-results"></div>`.value;

    const input = modal.body.querySelector<HTMLInputElement>(".fi-search__input") as HTMLInputElement;
    const results = modal.body.querySelector<HTMLElement>("#fi-search-results") as HTMLElement;
    const status = modal.body.querySelector<HTMLElement>("[data-status]") as HTMLElement;

    /** 分類詳情的篩選框；不在分類詳情時為 null */
    const filterInput = (): HTMLInputElement | null => results.querySelector<HTMLInputElement>("[data-filter]");
    /** 目前以 aria-activedescendant 控制清單的輸入框 */
    const listOwner = (): HTMLInputElement => filterInput() ?? input;
    const options = (): HTMLElement[] => [...results.querySelectorAll<HTMLElement>('[role="option"]:not([hidden])')];

    /** 播報訊息；結果數量畫面上已看得到，只提供給輔助技術 */
    const say = (text: string, visible = false): void => {
        status.classList.toggle("fi-sr-only", !visible);
        status.textContent = text;
    };

    const setExpanded = (owner: HTMLInputElement, expanded: boolean): void => {
        owner.setAttribute("aria-expanded", String(expanded));
        // 清單不存在時不留下指向空氣的參照
        if (expanded) owner.setAttribute("aria-controls", LIST_ID);
        else owner.removeAttribute("aria-controls");
    };

    const clearActive = (): void => {
        activeIndex = -1;
        results.querySelectorAll('[role="option"][aria-selected="true"]').forEach((el) => el.setAttribute("aria-selected", "false"));
        input.removeAttribute("aria-activedescendant");
        filterInput()?.removeAttribute("aria-activedescendant");
    };

    const setActive = (index: number, scroll = true): void => {
        clearActive();
        const list = options();
        if (list.length === 0) return;
        activeIndex = (index + list.length) % list.length;
        const active = list[activeIndex] as HTMLElement;
        active.setAttribute("aria-selected", "true");
        listOwner().setAttribute("aria-activedescendant", active.id);
        if (scroll) active.scrollIntoView({ block: "nearest" });
    };

    /** ↑ / ↓ 移動選取；從「未選取」往上時由最後一項開始 */
    const moveActive = (step: 1 | -1): void => setActive(activeIndex < 0 ? (step > 0 ? 0 : -1) : activeIndex + step);

    const show = (content: SafeHtml): void => {
        results.innerHTML = content.value;
        clearActive();
    };

    // ------------------------------------------------------------------------
    // 尚未輸入：自選、最近瀏覽、最近搜尋
    // ------------------------------------------------------------------------

    const idleRow = (stock: StockRef, watched: boolean): SafeHtml =>
        html`<li class="fi-search__row" data-row="${stock.code}"><a class="fi-search__item" href="${stockPath(stock.code)}" data-kind="stock" data-code="${stock.code}"><span class="fi-tag fi-tag--fund" data-fund hidden>ETF</span><span class="fi-search__name"><span data-name>${stock.name}</span> <span class="fi-muted">${stock.name === stock.code ? "" : stock.code}</span></span>${stock.code === deps.currentStockId() ? html`<span class="fi-search__meta">目前</span>` : null}</a><button type="button" class="fi-icon-btn fi-search__star" data-star="${stock.code}" aria-pressed="${String(watched)}" aria-label="${`自選 ${stock.name}（${stock.code}）`}" title="${watched ? "移除自選" : "加入自選"}">${watched ? "★" : "☆"}</button></li>`;

    const renderIdle = async (): Promise<void> => {
        const seq = ++requestSeq;
        const [searches, watchlist, viewed] = await Promise.all([loadRecent(), loadWatchlist().catch((): StockRef[] => []), loadRecentStocks().catch((): StockRef[] => [])]);
        if (seq !== requestSeq || input.value.trim() || !modal.root.isConnected) return; // 使用者已開始輸入
        const watched = new Set(watchlist.map((s) => s.code));
        const rest = watchlist.slice(WATCH_VISIBLE);
        show(html`<div class="fi-search__empty">輸入股票代號（2330）、名稱（台積電），或概念 / 產業 / 集團關鍵字（AI、散熱、台積電集團）。</div>${
            watchlist.length
                ? html`<section data-list="watch" aria-label="自選"><div class="fi-search__group">自選 · ${watchlist.length}</div><ul class="fi-search__list">${watchlist.slice(0, WATCH_VISIBLE).map((s) => idleRow(s, true))}</ul>${rest.length ? html`<ul class="fi-search__list" id="fi-search-watch-rest" hidden>${rest.map((s) => idleRow(s, true))}</ul><button type="button" class="fi-more" data-show-all aria-expanded="false" aria-controls="fi-search-watch-rest">顯示全部 ${watchlist.length} 檔</button>` : null}</section>`
                : null
        }${
            viewed.length
                ? html`<section data-list="viewed" aria-label="最近瀏覽"><div class="fi-search__group fi-search__group--action"><span>最近瀏覽</span><button type="button" class="fi-link-btn" data-clear-viewed aria-label="清除最近瀏覽">清除</button></div><ul class="fi-search__list">${viewed.map((s) => idleRow(s, watched.has(s.code)))}</ul></section>`
                : null
        }${
            searches.length
                ? html`<section aria-label="最近搜尋"><div class="fi-search__group">最近搜尋</div><div class="fi-chips">${searches.map((q) => html`<button type="button" class="fi-chip" data-recent="${q}">${q}</button>`)}</div></section>`
                : null
        }`);
        say("");
        setExpanded(input, false);

        // 先顯示儲存的名稱，再就地換成最新名稱（不重繪，避免打斷鍵盤焦點）
        const codes = [...viewed, ...watchlist].map((s) => s.code);
        if (codes.length === 0) return;
        const latest = await lookupStocks(codes);
        results.querySelectorAll<HTMLElement>("[data-row]").forEach((el) => {
            const stock = latest.get(el.dataset.row ?? "");
            if (!stock) return;
            const name = el.querySelector("[data-name]");
            const code = name?.nextElementSibling;
            if (name && name.textContent !== stock.name) name.textContent = stock.name;
            if (code) code.textContent = stock.name === stock.code ? "" : stock.code;
            el.querySelector("[data-star]")?.setAttribute("aria-label", `自選 ${stock.name}（${stock.code}）`);
            const fund = el.querySelector<HTMLElement>("[data-fund]");
            if (fund) fund.hidden = stock.isFund !== true;
        });
    };

    /** 加入 / 移除自選；移除後該列仍保留，按錯可以立即加回 */
    const toggleStar = async (button: HTMLElement): Promise<void> => {
        const code = button.dataset.star ?? "";
        const name = button.closest("[data-row]")?.querySelector("[data-name]")?.textContent || code;
        try {
            const on = await setWatched({ code, name }, button.getAttribute("aria-pressed") !== "true");
            results.querySelectorAll<HTMLElement>("[data-star]").forEach((el) => {
                if (el.dataset.star !== code) return;
                el.setAttribute("aria-pressed", String(on));
                el.title = on ? "移除自選" : "加入自選";
                el.textContent = on ? "★" : "☆";
            });
            say(`${name} ${on ? "已加入自選" : "已從自選移除"}`);
        } catch (error) {
            say(`⚠ 無法更新自選：${errorMessage(error)}`, true);
        }
    };

    const clearViewed = async (): Promise<void> => {
        try {
            await clearRecentStocks();
        } catch (error) {
            say(`⚠ 無法清除最近瀏覽：${errorMessage(error)}`, true);
            return;
        }
        results.querySelector("[data-list='viewed']")?.remove();
        say("已清除最近瀏覽");
        input.focus();
    };

    // ------------------------------------------------------------------------
    // 搜尋結果
    // ------------------------------------------------------------------------

    const renderResults = (data: SearchResults, query: string): void => {
        if (data.stocks.length === 0 && data.categories.length === 0) {
            const direct = toStockCode(query);
            show(html`<div class="fi-search__empty">找不到「${query}」的相關結果。<br>試試股票代號、名稱，或「AI」「散熱」等概念關鍵字。</div>${
                direct
                    ? html`<div role="listbox" id="${LIST_ID}" aria-label="搜尋結果"><a role="option" id="fi-opt-0" aria-selected="false" class="fi-search__item" href="${stockPath(direct)}" data-kind="stock" data-code="${direct}"><span class="fi-search__name">直接前往 ${direct}</span><span class="fi-search__meta">不在股票資料庫中</span></a></div>`
                    : null
            }`);
            setExpanded(input, direct !== null);
            if (direct) setActive(0, false);
            say(`找不到「${query}」的相關結果${direct ? `，可直接前往 ${direct}` : ""}`);
            return;
        }
        let n = 0;
        const self = deps.currentStockId();
        const stockItems = data.stocks.map(
            (s) =>
                html`<a role="option" id="fi-opt-${n++}" aria-selected="false" class="fi-search__item" href="${stockPath(s.code)}" data-kind="stock" data-code="${s.code}">${s.isFund ? html`<span class="fi-tag fi-tag--fund">ETF</span>` : html`<span class="fi-tag fi-tag--stock">個股</span>`}<span class="fi-search__name">${highlight(s.name, query)} <span class="fi-muted">${highlight(s.code, query)}</span></span><span class="fi-search__meta">${stockMeta(s, self)}</span></a>`
        );
        const byType: Record<CategoryType, typeof data.categories> = { 概念: [], 產業: [], 集團: [] };
        data.categories.forEach((c) => byType[c.type].push(c));
        // 群組標題不是選項，改由 role="group" 的名稱提供給輔助技術
        const group = (label: string, items: SafeHtml[]): SafeHtml => html`<div role="group" aria-label="${label}"><div class="fi-search__group" aria-hidden="true">${label} · ${items.length}</div>${items}</div>`;
        const groups = (["產業", "概念", "集團"] as const)
            .filter((t) => byType[t].length > 0)
            .map((t) =>
                group(
                    t,
                    byType[t].map(
                        (c) =>
                            html`<button type="button" role="option" id="fi-opt-${n++}" aria-selected="false" class="fi-search__item" data-kind="category" data-type="${c.type}" data-name="${c.name}"><span class="fi-tag fi-tag--${c.type}">${c.type}</span><span class="fi-search__name">${highlight(c.name, query)}</span><span class="fi-search__meta">${c.count} 檔 ›</span></button>`
                    )
                )
            );
        show(html`<div role="listbox" id="${LIST_ID}" aria-label="搜尋結果">${stockItems.length ? group("個股", stockItems) : null}${groups}</div>`);
        setExpanded(input, true);
        setActive(0, false);
        say(`個股 ${data.stocks.length} 筆、分類 ${data.categories.length} 筆`);
    };

    /** 執行搜尋並渲染；回傳結果是否為最新且已顯示 */
    const runSearch = async (text: string): Promise<boolean> => {
        const seq = ++requestSeq;
        try {
            const data = await query({ type: "search", query: text });
            if (seq !== requestSeq || !modal.root.isConnected) return false;
            renderResults(data, text);
            renderedQuery = text;
            return true;
        } catch (error) {
            if (seq !== requestSeq || !modal.root.isConnected) return false;
            show(html`<div class="fi-error" role="alert">搜尋失敗：${errorMessage(error)}</div>`);
            setExpanded(input, false);
            say("");
            renderedQuery = null;
            return false;
        }
    };

    const search = debounce((text: string) => void runSearch(text), 120);

    // ------------------------------------------------------------------------
    // 分類詳情
    // ------------------------------------------------------------------------

    const showCategory = async (type: CategoryType, name: string, fromResults: boolean): Promise<void> => {
        if (fromResults) savedResults = { html: results.innerHTML, scroll: modal.body.scrollTop, active: activeIndex, query: renderedQuery };
        renderedQuery = null;
        const seq = ++requestSeq;
        const back = savedResults ? html`<button type="button" class="fi-link-btn" data-back>← 返回</button>` : null;
        const title = html`${back}<span class="fi-tag fi-tag--${type}">${type}</span><strong>${name}</strong>`;
        setExpanded(input, false);
        show(html`<div class="fi-skel" aria-hidden="true"><span></span><span></span><span></span></div>`);
        say("載入中");
        let stocks: RelatedStock[];
        try {
            stocks = await query({ type: "category", categoryType: type, name });
        } catch (error) {
            if (seq !== requestSeq || !modal.root.isConnected) return;
            show(html`<div class="fi-search__crumb">${title}</div><div class="fi-error" role="alert">載入失敗：${errorMessage(error)}</div>`);
            say("");
            return;
        }
        if (seq !== requestSeq || !modal.root.isConnected) return;
        if (stocks.length === 0) {
            show(html`<div class="fi-search__crumb">${title}</div><div class="fi-search__empty">股票資料庫中沒有這個分類的個股。</div>`);
            say("沒有個股");
            return;
        }
        const self = deps.currentStockId();
        show(html`<div class="fi-search__crumb">${title}<span class="fi-muted" data-count>（${stocks.length} 檔）</span></div><input type="search" class="fi-search__input fi-search__input--filter" data-filter role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="${LIST_ID}" placeholder="在此分類中篩選代號或名稱…" aria-label="篩選分類個股" autocomplete="off" spellcheck="false"><div class="fi-search__grid" role="listbox" id="${LIST_ID}" aria-label="${`${name} 的個股`}">${stocks.map(
            (s, i) =>
                html`<a role="option" id="fi-opt-${i}" aria-selected="false" class="fi-chip${s.code === self ? " fi-chip--self" : ""}" href="${stockPath(s.code)}" data-kind="stock" data-code="${s.code}" data-filter-text="${normalizeSearchText(`${s.code}${s.name}`)}" title="${s.capital > 0 ? `股本 ${fmtNumber(s.capital, 1)} 億` : s.name}">${s.name}<span class="fi-chip__sub">${s.code}${s.code === self ? " · 目前" : ""}</span></a>`
        )}</div><div class="fi-search__empty" data-no-match hidden>沒有符合「<span data-filter-query></span>」的個股。 <button type="button" class="fi-link-btn" data-clear-filter>清除篩選</button></div>`);
        say(`${name}，${stocks.length} 檔`);
        filterInput()?.focus();
    };

    const applyFilter = (filter: HTMLInputElement): void => {
        const q = normalizeSearchText(filter.value);
        const all = [...results.querySelectorAll<HTMLElement>("[data-filter-text]")];
        all.forEach((el) => {
            el.hidden = q !== "" && !(el.dataset.filterText ?? "").includes(q);
        });
        const matched = options().length;
        const count = results.querySelector("[data-count]");
        if (count) count.textContent = q ? `（${matched} / ${all.length} 檔）` : `（${all.length} 檔）`;
        const list = results.querySelector<HTMLElement>(`#${LIST_ID}`);
        if (list) list.hidden = matched === 0;
        const noMatch = results.querySelector<HTMLElement>("[data-no-match]");
        if (noMatch) noMatch.hidden = matched > 0;
        const text = results.querySelector("[data-filter-query]");
        if (text) text.textContent = filter.value.trim();
        setExpanded(filter, matched > 0);
        // 有篩選條件時預選第一檔，Enter 可直接開啟；沒有條件時不預選，避免誤開
        if (q) setActive(0, false);
        else clearActive();
        say(matched > 0 ? `符合 ${matched} 檔，共 ${all.length} 檔` : `沒有符合「${filter.value.trim()}」的個股`);
    };

    const goBack = (): void => {
        if (!savedResults) return;
        const saved = savedResults;
        savedResults = null;
        requestSeq++;
        results.innerHTML = saved.html;
        modal.body.scrollTop = saved.scroll;
        renderedQuery = saved.query;
        setExpanded(input, options().length > 0);
        setActive(saved.active, false);
        say("");
        input.focus();
    };

    // ------------------------------------------------------------------------
    // 互動
    // ------------------------------------------------------------------------

    const activate = (el: HTMLElement): void => {
        if (el.dataset.kind === "stock" && el.dataset.code) {
            void saveRecent(lastQuery);
            modal.close();
            deps.navigate(el.dataset.code);
        } else if (el.dataset.kind === "category" && el.dataset.type && el.dataset.name) {
            void saveRecent(lastQuery);
            void showCategory(el.dataset.type as CategoryType, el.dataset.name, true);
        }
    };

    input.addEventListener("input", () => {
        lastQuery = input.value;
        savedResults = null;
        if (!input.value.trim()) {
            search.cancel();
            renderedQuery = null;
            void renderIdle();
            return;
        }
        search(input.value.trim());
    });

    input.addEventListener("keydown", (event) => {
        // 注音 / 拼音選字時的 Enter、方向鍵屬於輸入法，不是搜尋指令
        if (isImeComposing(event)) return;
        // 分類詳情的清單由篩選框控制
        const count = filterInput() ? 0 : options().length;
        if (event.key === "ArrowDown" && count) {
            event.preventDefault();
            moveActive(1);
        } else if (event.key === "ArrowUp" && count) {
            event.preventDefault();
            moveActive(-1);
        } else if (event.key === "ArrowDown") {
            // 自選 / 最近瀏覽是一般連結（列內另有 ☆ 按鈕），以實際焦點移動
            const first = results.querySelector<HTMLElement>("[data-row] a");
            if (!first) return;
            event.preventDefault();
            first.focus();
        } else if (event.key === "Enter") {
            event.preventDefault();
            const text = input.value.trim();
            if (text && text !== renderedQuery) {
                // 輸入後立刻按 Enter：畫面上還是舊查詢的結果，改為立即查詢並開啟新結果的第一筆
                search.cancel();
                void runSearch(text).then((ok) => {
                    // 等待結果期間又改了輸入：以新的輸入為準，不開啟這次的結果
                    if (!ok || input.value.trim() !== text) return;
                    const first = options()[0];
                    if (first) activate(first);
                });
                return;
            }
            const target = count ? options()[activeIndex] : undefined;
            if (target) activate(target);
        }
    });

    // 📌 可能位於彈出視窗（不同 window），不能用 instanceof 判斷元素類別
    results.addEventListener("keydown", (event) => {
        if (isImeComposing(event) || !["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
        const target = event.target as HTMLElement;
        const step = event.key === "ArrowDown" ? 1 : -1;
        if (target.matches("[data-filter]")) {
            event.preventDefault();
            if (event.key !== "Enter") moveActive(step);
            else {
                const active = options()[activeIndex];
                if (active) activate(active);
            }
            return;
        }
        const row = target.closest("[data-row]");
        if (!row || event.key === "Enter") return; // 連結與按鈕的 Enter 由瀏覽器處理
        event.preventDefault();
        const rows = [...results.querySelectorAll<HTMLElement>("[data-row]")].filter((el) => !el.closest("[hidden]"));
        const next = rows.indexOf(row as HTMLElement) + step;
        // 第一列再往上回到輸入框；停在 ☆ 上時沿著 ☆ 移動
        if (next < 0) input.focus();
        else rows[next]?.querySelector<HTMLElement>(target.matches("[data-star]") ? "[data-star]" : "a")?.focus();
    });

    results.addEventListener("input", (event) => {
        const filter = event.target as Element | null;
        if (filter?.matches?.("input[data-filter]")) applyFilter(filter as HTMLInputElement);
    });

    // 內容更新後，瀏覽器會對沒有移動的游標補發 mousemove；若照單全收，
    // 輸入時選取會跳到游標剛好停留的那一列，按 Enter 就開錯個股
    let pointer = "";
    results.addEventListener("mousemove", (event) => {
        const at = `${event.screenX},${event.screenY}`;
        const moved = pointer !== "" && at !== pointer;
        pointer = at;
        if (!moved) return;
        const option = (event.target as Element).closest<HTMLElement>('[role="option"]');
        if (!option) return;
        const index = options().indexOf(option);
        if (index >= 0 && index !== activeIndex) setActive(index, false);
    });

    results.addEventListener("click", (event) => {
        const target = event.target as Element;
        if (target.closest("[data-back]")) {
            goBack();
            return;
        }
        const star = target.closest<HTMLElement>("[data-star]");
        if (star) {
            void toggleStar(star);
            return;
        }
        if (target.closest("[data-clear-viewed]")) {
            void clearViewed();
            return;
        }
        const showAll = target.closest<HTMLElement>("[data-show-all]");
        if (showAll) {
            const rest = results.querySelector<HTMLElement>("#fi-search-watch-rest");
            if (rest) rest.hidden = false;
            showAll.remove();
            // 按鈕消失後，焦點移到剛展開的第一列
            rest?.querySelector<HTMLElement>("a")?.focus();
            return;
        }
        if (target.closest("[data-clear-filter]")) {
            const filter = filterInput();
            if (!filter) return;
            filter.value = "";
            applyFilter(filter);
            filter.focus();
            return;
        }
        const recent = target.closest<HTMLElement>("[data-recent]");
        if (recent?.dataset.recent) {
            input.value = recent.dataset.recent;
            input.dispatchEvent(new (doc.defaultView?.Event ?? Event)("input"));
            input.focus();
            return;
        }
        const item = target.closest<HTMLElement>("[data-kind]");
        if (!item) return;
        if (item.tagName === "A" && !shouldInterceptClick(event as MouseEvent)) return; // 新分頁開啟
        event.preventDefault();
        activate(item);
    });

    if (initialCategory) {
        void showCategory(initialCategory.type, initialCategory.name, false);
    } else {
        void renderIdle();
        setTimeout(() => input.focus(), 0);
    }
    return modal;
}
