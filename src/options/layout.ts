/**
 * ============================================================================
 * 🗂️ 資訊卡區塊的顯示與排序
 * ============================================================================
 *
 * 以上移 / 下移按鈕調整，鍵盤與螢幕閱讀器都能操作；每次移動會朗讀新位置。
 */

import type { UiSettings } from "../shared/types";
import { LOCAL_KEYS } from "../shared/constants";
import { orderSections } from "../shared/settings";
import { SECTIONS } from "../content/sections";
import { html } from "../utils/html";
import { $, errorText, flash } from "./dom";

const DEFAULT_ORDER = SECTIONS.map((s) => s.id);
const titleOf = (id: string): string => SECTIONS.find((s) => s.id === id)?.title ?? id;

/** 建立區塊清單，回傳套用設定的函式 */
export function setupLayout(): (settings: UiSettings) => void {
    const list = $("sections");
    const status = $("sections-status");
    /** 尚未寫入完成的變更數；期間不以儲存的內容重繪，避免連續操作時跳回舊順序 */
    let pending = 0;

    list.innerHTML = html`${SECTIONS.map(
        (s) => html`<li class="item item--row" data-section="${s.id}">
            <label class="check"><input type="checkbox" data-role="show" checked /> <span><span aria-hidden="true">${s.icon}</span> ${s.title}${s.feature ? html` <span class="badge">選用功能</span>` : null}</span></label>
            <span class="moves">
                <button class="btn btn--icon" type="button" data-move="up" aria-label="上移「${s.title}」" title="上移">↑</button>
                <button class="btn btn--icon" type="button" data-move="down" aria-label="下移「${s.title}」" title="下移">↓</button>
            </span>
        </li>`
    )}`.value;

    const rows = (): HTMLElement[] => [...list.querySelectorAll<HTMLElement>("[data-section]")];
    const order = (): string[] => rows().map((row) => row.dataset.section ?? "");
    const moveButton = (row: HTMLElement, direction: "up" | "down"): HTMLButtonElement | null => row.querySelector(`[data-move="${direction}"]`);

    const updateButtons = (): void => {
        const all = rows();
        all.forEach((row, i) => {
            const up = moveButton(row, "up");
            const down = moveButton(row, "down");
            if (up) up.disabled = i === 0;
            if (down) down.disabled = i === all.length - 1;
        });
    };

    const save = async (items: Record<string, unknown>, message: string): Promise<void> => {
        pending++;
        try {
            await chrome.storage.local.set(items);
            flash(status, message, true, 4000);
        } catch (error) {
            flash(status, `❌ 儲存失敗：${errorText(error)}`, false, 5000);
        } finally {
            pending--;
        }
    };

    list.addEventListener("click", (event) => {
        const button = (event.target as Element).closest<HTMLButtonElement>("[data-move]");
        const row = button?.closest<HTMLElement>("[data-section]");
        if (!button || !row) return;
        const up = button.dataset.move === "up";
        const neighbour = up ? row.previousElementSibling : row.nextElementSibling;
        if (!neighbour) return;
        // 📌 移動的是相鄰的那一列：被操作的列留在原處，按鈕才不會失去焦點
        if (up) row.after(neighbour);
        else row.before(neighbour);
        // 移到最前或最後時該方向的按鈕會停用，先把焦點交給另一個方向的按鈕
        const atEnd = up ? !row.previousElementSibling : !row.nextElementSibling;
        if (atEnd) {
            const other = moveButton(row, up ? "down" : "up");
            if (other) other.disabled = false;
            other?.focus();
        }
        updateButtons();
        const next = order();
        const id = row.dataset.section ?? "";
        void save({ [LOCAL_KEYS.sectionOrder]: next }, `✅「${titleOf(id)}」已移到第 ${next.indexOf(id) + 1} 位，共 ${next.length} 個區塊`);
    });

    list.addEventListener("change", (event) => {
        const box = event.target as HTMLInputElement;
        const id = box.closest<HTMLElement>("[data-section]")?.dataset.section;
        if (!id) return;
        const hidden = rows()
            .filter((row) => !row.querySelector<HTMLInputElement>('[data-role="show"]')?.checked)
            .map((row) => row.dataset.section ?? "");
        void save({ [LOCAL_KEYS.hiddenSections]: hidden }, box.checked ? `✅ 已顯示「${titleOf(id)}」` : `✅ 已隱藏「${titleOf(id)}」`);
    });

    const render = (settings: Pick<UiSettings, "sectionOrder" | "hiddenSections">): void => {
        const next = orderSections(DEFAULT_ORDER, settings.sectionOrder);
        if (next.join() !== order().join()) {
            for (const id of next) {
                const row = list.querySelector(`[data-section="${id}"]`);
                if (row) list.append(row);
            }
        }
        const hidden = new Set(settings.hiddenSections);
        for (const row of rows()) {
            const box = row.querySelector<HTMLInputElement>('[data-role="show"]');
            if (box) box.checked = !hidden.has(row.dataset.section ?? "");
        }
        updateButtons();
    };

    $("reset-layout").addEventListener("click", () => {
        render({ sectionOrder: [], hiddenSections: [] });
        void save({ [LOCAL_KEYS.sectionOrder]: [], [LOCAL_KEYS.hiddenSections]: [] }, "✅ 已恢復預設的順序，並顯示所有區塊");
    });

    return (settings) => {
        if (pending === 0) render(settings);
    };
}
