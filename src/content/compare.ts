/**
 * ============================================================================
 * ⚖️ 多檔並排比較（2～5 檔）
 * ============================================================================
 *
 * - 資料來自 background 已快取的全市場清單，加入更多檔不需額外下載
 * - 同一列的資料日期 / 季別相同時標在列標題，不同時逐格標示，避免把不同季的數字直接相比
 * - 只並列數據，不排名、不標示優劣
 * - 「—」（來源沒有資料）、「暫缺」（載入失敗）、「不適用」分開顯示
 */

import type { CompareItem, ContinuousItem, MarketSnapshot, MetricValue } from "../shared/types";
import { LIMITS, stockPath } from "../shared/constants";
import type { MarketListId } from "../shared/constants";
import { loadRecentStocks, loadWatchlist } from "../shared/userdata";
import type { StockRef } from "../shared/userdata";
import { quarterLabel } from "../core/market";
import { normalizeSearchText } from "../core/stockIndex";
import { EMPTY, fmtDate, fmtNumber, fmtPercent } from "../utils/format";
import { peNotApplicable } from "../ui/components";
import { SafeHtml, html } from "../utils/html";
import { errorMessage } from "../utils/log";
import { query } from "./api";
import { isImeComposing, openModal } from "./modal";
import type { ModalHandle } from "./modal";
import { shouldInterceptClick } from "./navigation";
import { lookupStocks, toStockCode } from "./search";

export interface CompareDeps {
    navigate(code: string): void;
}

const MODAL_ID = "fi-compare-modal";
const MAX = LIMITS.compare;

// ============================================================================
// 📊 比較項目
// ============================================================================

interface Cell {
    content: SafeHtml;
    /** 資料日期或季別；沒有數值的儲存格為 null，不參與「日期是否相同」的判斷 */
    date: string | null;
}

interface Metric {
    label: string;
    cell(m: MarketSnapshot): Cell;
}

const muted = (text: string, title: string): SafeHtml => html`<span class="fi-muted" title="${title}">${text}</span>`;
const NO_DATA: Cell = { content: html`<span class="fi-muted"><span aria-hidden="true">${EMPTY}</span><span class="fi-sr-only">來源沒有資料</span></span>`, date: null };
const UNAVAILABLE: Cell = { content: html`<span class="fi-compare__failed" title="資料來源載入失敗，不代表沒有資料">暫缺</span>`, date: null };

const failed = (m: MarketSnapshot, ...ids: MarketListId[]): boolean => ids.some((id) => m.unavailable.includes(id));

function valueCell(m: MarketSnapshot, id: MarketListId, v: MetricValue, percent: boolean, quarterly: boolean): Cell {
    if (v.value === null) return failed(m, id) ? UNAVAILABLE : NO_DATA;
    const notApplicable = id === "pe" ? peNotApplicable(v.value) : null;
    if (notApplicable) return { content: muted("不適用", notApplicable), date: v.date };
    return { content: html`${percent ? fmtPercent(v.value, 2) : fmtNumber(v.value, 2)}`, date: quarterly ? quarterLabel(v.date) : v.date };
}

function streakCell(m: MarketSnapshot, item: ContinuousItem | null, lists: readonly [MarketListId, MarketListId]): Cell {
    if (item) {
        const buy = item.direction === "buy";
        return { content: html`<span class="${buy ? "fi-up" : "fi-down"}">連${buy ? "買" : "賣"} ${item.days} 天</span>`, date: item.date || null };
    }
    if (m.isFund) return { content: muted("未提供", "連續買賣超排行只收錄股票"), date: null };
    return failed(m, ...lists) ? UNAVAILABLE : { content: muted("不在排行中", "未進入連續買賣超排行"), date: null };
}

function holdCell(m: MarketSnapshot, value: number | null, id: MarketListId): Cell {
    if (value === null) return failed(m, id) ? UNAVAILABLE : NO_DATA;
    return { content: html`${fmtPercent(value, 2)}`, date: m.holdDate };
}

const METRICS: readonly Metric[] = [
    { label: "本益比", cell: (m) => valueCell(m, "pe", m.pe, false, false) },
    { label: "股價淨值比", cell: (m) => valueCell(m, "pb", m.pb, false, false) },
    { label: "殖利率", cell: (m) => valueCell(m, "dividendYield", m.dividendYield, true, false) },
    { label: "EPS（單季）", cell: (m) => valueCell(m, "eps", m.eps, false, true) },
    { label: "毛利率（單季）", cell: (m) => valueCell(m, "grossMargin", m.grossMargin, true, true) },
    { label: "ROE（單季）", cell: (m) => valueCell(m, "roe", m.roe, true, true) },
    { label: "ROA（單季）", cell: (m) => valueCell(m, "roa", m.roa, true, true) },
    { label: "投信連續買賣", cell: (m) => streakCell(m, m.trust, ["trustBuy", "trustSell"]) },
    { label: "投信持股比", cell: (m) => holdCell(m, m.trustHoldPct, "trustHold") },
    { label: "外資連續買賣", cell: (m) => streakCell(m, m.foreign, ["foreignBuy", "foreignSell"]) },
    { label: "外資持股比", cell: (m) => holdCell(m, m.foreignHoldPct, "foreignHold") },
];

/** 所有清單都載入成功、卻沒有任何一項資料：代號可能有誤，或來源沒有收錄（多為興櫃） */
const hasNoMetrics = (m: MarketSnapshot): boolean => m.failed === 0 && !m.trust && !m.foreign && [m.pe, m.pb, m.dividendYield, m.eps, m.grossMargin, m.roe, m.roa, m.nav].every((v) => v.value === null) && m.trustHoldPct === null && m.foreignHoldPct === null;

const refLabel = (s: StockRef): string => (s.name === s.code ? s.code : `${s.name}（${s.code}）`);

// ============================================================================
// 🪟 對話框
// ============================================================================

/** 開啟比較視窗；codes 為預先加入的個股（通常是目前這檔） */
export function openCompare(deps: CompareDeps, codes: string[], doc: Document = document): ModalHandle {
    /** 開啟時的個股：移除後仍可從「目前個股」加回 */
    const initial = [...new Set(codes)].slice(0, MAX);
    let selected = [...initial];
    let watchlist: StockRef[] = [];
    let viewed: StockRef[] = [];
    /** 以名稱搜尋時找到的多個候選 */
    let candidates: StockRef[] = [];
    const items = new Map<string, CompareItem>();
    const pending = new Set<string>();
    const errors = new Map<string, string>();
    const names = new Map<string, string>();

    const modal = openModal({ id: MODAL_ID, title: "⚖️ 並排比較", wide: true, doc });
    modal.body.innerHTML = html`<form class="fi-compare__form" data-form><label class="fi-compare__label" for="fi-compare-input">加入個股</label><input type="text" id="fi-compare-input" class="fi-search__input fi-compare__input" placeholder="輸入代號或名稱，按 Enter 加入" autocomplete="off" spellcheck="false" aria-describedby="fi-compare-status"><button type="submit" class="fi-btn">加入</button></form><div class="fi-compare__status" id="fi-compare-status" role="status" data-status></div><div data-picker></div><div data-error></div><div class="fi-compare__scroll" data-table role="region" aria-label="比較表格，可左右捲動" tabindex="0"></div><div class="fi-note">日期或季別相同時標在項目下方，不同時標在各數值下方。只並列數據，不代表優劣或買賣建議。「暫缺」為載入失敗，「${EMPTY}」為來源沒有資料 · 來源 玉山證券</div>`.value;

    const part = <T extends HTMLElement>(selector: string): T => modal.body.querySelector<T>(selector) as T;
    const form = part<HTMLFormElement>("[data-form]");
    const input = part<HTMLInputElement>("#fi-compare-input");
    const addButton = part<HTMLButtonElement>("button[type='submit']");
    const status = part("[data-status]");
    const picker = part("[data-picker]");
    const errorBox = part("[data-error]");
    const table = part("[data-table]");

    const isOpen = (): boolean => modal.root.isConnected;
    const nameOf = (code: string): string => {
        // 股票資料庫查無時 background 以代碼代替名稱，改用自選或頁面上存下的名稱
        const known = items.get(code)?.name;
        return (known && known !== code ? known : names.get(code)) ?? code;
    };
    const labelOf = (code: string): string => refLabel({ code, name: nameOf(code) });
    const say = (text: string): void => {
        status.textContent = text;
    };

    // ------------------------------------------------------------------------
    // 渲染
    // ------------------------------------------------------------------------

    const renderPicker = (): void => {
        const full = selected.length >= MAX;
        input.disabled = full;
        addButton.disabled = full;
        input.placeholder = full ? `已達 ${MAX} 檔上限，移除後才能再加入` : "輸入代號或名稱，按 Enter 加入";
        if (full) {
            picker.innerHTML = "";
            return;
        }
        const shown = new Set(selected);
        // 同一檔只在第一個符合的來源列出
        const group = (label: string, list: readonly StockRef[]): SafeHtml | null => {
            const rest = list.filter((s) => !shown.has(s.code));
            rest.forEach((s) => shown.add(s.code));
            if (rest.length === 0) return null;
            return html`<div class="fi-compare__group" role="group" aria-label="${label}"><span class="fi-compare__group-label" aria-hidden="true">${label}</span><div class="fi-chips fi-compare__chips">${rest.map((s) => html`<button type="button" class="fi-chip" data-add="${s.code}" aria-label="${`加入 ${refLabel(s)}`}">＋ ${s.name}<span class="fi-chip__sub">${s.name === s.code ? "" : s.code}</span></button>`)}</div></div>`;
        };
        const current = initial.map((code) => ({ code, name: nameOf(code) }));
        picker.innerHTML = html`${group("符合的個股", candidates)}${group("目前個股", current)}${group("自選", watchlist)}${group("最近瀏覽", viewed)}`.value;
    };

    const headerCell = (code: string): SafeHtml => {
        const name = nameOf(code);
        const item = items.get(code);
        // 名稱已知代表代號正確，只是來源沒有收錄，不可要使用者確認代號
        const unknown = item && hasNoMetrics(item.market) ? html`<span class="fi-compare__date">${name === code ? "查無資料，請確認代號" : "來源沒有此標的的指標"}</span>` : null;
        return html`<th scope="col"><span class="fi-compare__head"><a class="fi-link" href="${stockPath(code)}" data-go="${code}">${name}</a><button type="button" class="fi-icon-btn" data-remove="${code}" aria-label="${`移除 ${labelOf(code)}`}" title="移除">✕</button></span>${name === code ? null : html`<span class="fi-compare__date">${code}</span>`}${unknown}</th>`;
    };

    const metricRow = (metric: Metric): SafeHtml => {
        const cells = selected.map((code): Cell | "pending" | "error" => {
            const item = items.get(code);
            if (item) return metric.cell(item.market);
            return errors.has(code) ? "error" : "pending";
        });
        const dates = new Set(cells.flatMap((c) => (typeof c === "object" && c.date ? [c.date] : [])));
        const common = dates.size === 1 ? [...dates][0] : null;
        const cellHtml = (c: Cell | "pending" | "error"): SafeHtml => {
            if (c === "pending") return html`<td><span class="fi-muted" aria-hidden="true">…</span><span class="fi-sr-only">載入中</span></td>`;
            const { content, date } = c === "error" ? UNAVAILABLE : c;
            return html`<td>${content}${dates.size > 1 && date ? html`<span class="fi-compare__date">${fmtDate(date)}</span>` : null}</td>`;
        };
        return html`<tr><th scope="row">${metric.label}${common ? html`<span class="fi-compare__date">${fmtDate(common)}</span>` : null}</th>${cells.map(cellHtml)}</tr>`;
    };

    const renderTable = (): void => {
        // 重繪會換掉表格內的按鈕：記住焦點所在的控制項，重繪後放回去
        const active = doc.activeElement;
        const inside = active && active !== table && table.contains(active) ? active : null;
        const attr = inside?.hasAttribute("data-remove") ? "data-remove" : "data-go";
        const focusedCode = inside?.getAttribute(attr) ?? null;

        table.hidden = selected.length === 0;
        table.setAttribute("aria-busy", String(selected.some((code) => pending.has(code))));
        table.innerHTML = selected.length
            ? html`<table class="fi-compare__table"><caption class="fi-sr-only">${`${selected.map(labelOf).join("、")} 的指標比較`}</caption><thead><tr><th scope="col">項目</th>${selected.map(headerCell)}</tr></thead><tbody>${METRICS.map(metricRow)}</tbody></table>`.value
            : "";

        if (inside) {
            const again = [...table.querySelectorAll<HTMLElement>(`[${attr}]`)].find((el) => el.getAttribute(attr) === focusedCode);
            (again ?? table).focus({ preventScroll: true });
        }
    };

    const renderError = (): void => {
        const failedCode = selected.find((code) => errors.has(code));
        const partial = selected.some((code) => (items.get(code)?.market.failed ?? 0) > 0);
        const message = failedCode !== undefined ? `載入失敗：${errors.get(failedCode)}` : partial ? "部分清單載入失敗，標示「暫缺」的欄位不代表沒有資料" : null;
        // 內容相同時不重寫，避免重複播報
        const next = message ? html`<div class="fi-error" role="alert"><span>⚠ ${message}</span><button type="button" class="fi-link-btn" data-retry>重試</button></div>`.value : "";
        if (errorBox.dataset.message === (message ?? "")) return;
        errorBox.dataset.message = message ?? "";
        errorBox.innerHTML = next;
    };

    const render = (): void => {
        renderPicker();
        renderTable();
        renderError();
    };

    // ------------------------------------------------------------------------
    // 資料
    // ------------------------------------------------------------------------

    /** 載入尚未取得的個股；結果依代碼存放，載入期間增減個股也不會錯置 */
    const load = async (): Promise<void> => {
        const missing = selected.filter((code) => !items.has(code) && !pending.has(code));
        if (missing.length === 0) return;
        missing.forEach((code) => {
            pending.add(code);
            errors.delete(code);
        });
        render();
        try {
            const found = new Map((await query({ type: "compare", codes: missing })).map((item) => [item.code, item]));
            for (const code of missing) {
                const item = found.get(code);
                if (item) items.set(code, item);
                else errors.set(code, "回應中缺少這檔個股");
            }
        } catch (error) {
            missing.forEach((code) => errors.set(code, errorMessage(error)));
        } finally {
            missing.forEach((code) => pending.delete(code));
        }
        if (isOpen()) render();
    };

    const countText = (): string => (selected.length < 2 ? `目前 ${selected.length} 檔，加入 ${2 - selected.length} 檔以上即可比較` : `目前 ${selected.length} / ${MAX} 檔`);

    /** 加入一檔；回傳是否成功 */
    const add = (code: string, name?: string): boolean => {
        if (selected.includes(code)) {
            say(`${labelOf(code)} 已在比較中`);
            return false;
        }
        if (selected.length >= MAX) {
            say(`最多比較 ${MAX} 檔，請先移除其中一檔`);
            return false;
        }
        if (name) names.set(code, name);
        selected = [...selected, code];
        candidates = [];
        say(`已加入 ${labelOf(code)}。${countText()}`);
        render();
        // 達到上限時輸入框停用，焦點改到表格，才不會掉到對話框外
        if (input.disabled) table.focus({ preventScroll: true });
        else input.focus({ preventScroll: true });
        void load();
        return true;
    };

    const remove = (code: string): void => {
        say(`已移除 ${labelOf(code)}`);
        selected = selected.filter((c) => c !== code);
        errors.delete(code);
        say(`${status.textContent}。${countText()}`);
        render();
        input.focus({ preventScroll: true });
    };

    /** 重新載入失敗或不完整的個股；其餘保留 */
    const retry = (): void => {
        for (const code of selected) {
            if ((items.get(code)?.market.failed ?? 0) > 0) items.delete(code);
            errors.delete(code);
        }
        table.focus({ preventScroll: true });
        void load();
    };

    /** 代號直接加入；名稱則先搜尋，只有一檔或名稱完全相同時直接加入，否則列出候選 */
    let submitSeq = 0;
    const submit = async (): Promise<void> => {
        const text = input.value.trim();
        if (!text) return;
        const seq = ++submitSeq;
        const code = toStockCode(text);
        if (code) {
            if (add(code)) input.value = "";
            return;
        }
        say("搜尋中");
        try {
            const { stocks } = await query({ type: "search", query: text.slice(0, 100) });
            // 等待期間又改了輸入：以新的輸入為準
            if (seq !== submitSeq || !isOpen() || input.value.trim() !== text) return;
            const exact = stocks.find((s) => normalizeSearchText(s.name) === normalizeSearchText(text)) ?? (stocks.length === 1 ? stocks[0] : undefined);
            if (exact) {
                if (add(exact.code, exact.name)) input.value = "";
                return;
            }
            candidates = stocks.map(({ code: c, name }) => ({ code: c, name }));
            say(stocks.length ? `找到 ${stocks.length} 檔符合「${text}」，請從下方選擇` : `找不到「${text}」，請改用股票代號`);
            renderPicker();
        } catch (error) {
            if (seq === submitSeq && isOpen()) say(`⚠ 搜尋失敗：${errorMessage(error)}`);
        }
    };

    /** 更新已知名稱；比較中的個股因此有了新名稱時重繪表格 */
    const learnNames = (list: Iterable<StockRef>): void => {
        const before = selected.map(nameOf).join();
        for (const s of list) names.set(s.code, s.name);
        if (isOpen() && selected.map(nameOf).join() !== before) renderTable();
    };

    /** 讀取自選與最近瀏覽，並更新為資料庫中的最新名稱 */
    const loadLists = async (): Promise<void> => {
        [watchlist, viewed] = await Promise.all([loadWatchlist().catch((): StockRef[] => []), loadRecentStocks().catch((): StockRef[] => [])]);
        learnNames([...watchlist, ...viewed].filter((s) => s.name !== s.code && !names.has(s.code)));
        if (!isOpen()) return;
        renderPicker();
        const refs = [...viewed, ...watchlist];
        if (refs.length === 0) return;
        const latest = await lookupStocks(refs.map((s) => s.code));
        if (!isOpen() || latest.size === 0) return;
        learnNames(latest.values());
        // 名稱沒有變動就不重繪，避免打斷正在操作的焦點
        const update = (list: StockRef[]): StockRef[] => list.map((s) => ({ code: s.code, name: latest.get(s.code)?.name ?? s.name }));
        const changed = refs.some((s) => (latest.get(s.code)?.name ?? s.name) !== s.name);
        watchlist = update(watchlist);
        viewed = update(viewed);
        if (!changed) return;
        const active = doc.activeElement;
        const focused = active && picker.contains(active) ? active.getAttribute("data-add") : null;
        renderPicker();
        if (focused) [...picker.querySelectorAll<HTMLElement>("[data-add]")].find((el) => el.dataset.add === focused)?.focus({ preventScroll: true });
    };

    // ------------------------------------------------------------------------
    // 互動
    // ------------------------------------------------------------------------

    input.addEventListener("keydown", (event) => {
        // 選字時的 Enter 屬於輸入法，不送出表單
        if (event.key === "Enter" && isImeComposing(event)) event.preventDefault();
    });
    form.addEventListener("submit", (event) => {
        event.preventDefault();
        void submit();
    });
    modal.body.addEventListener("click", (event) => {
        const target = (event.target as Element).closest<HTMLElement>("[data-add], [data-remove], [data-go], [data-retry]");
        if (!target) return;
        const { add: addCode, remove: removeCode, go } = target.dataset;
        if (addCode) add(addCode, [...candidates, ...watchlist, ...viewed].find((s) => s.code === addCode)?.name);
        else if (removeCode) remove(removeCode);
        else if (go) {
            if (!shouldInterceptClick(event)) return; // 新分頁開啟
            event.preventDefault();
            modal.close();
            deps.navigate(go);
        } else retry();
    });

    say(countText());
    render();
    void load();
    void loadLists();
    setTimeout(() => {
        if (isOpen() && !input.disabled) input.focus();
    }, 0);
    return modal;
}
