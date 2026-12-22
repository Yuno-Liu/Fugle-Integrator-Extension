/**
 * 設定頁共用的小工具：取得元素、顯示狀態訊息、日期格式。
 */

import { taipeiDate, taipeiParts } from "../core/session";
import { pad2 } from "../utils/format";

export const $ = <T extends HTMLElement>(id: string): T => {
    const el = document.getElementById(id);
    if (!el) throw new Error(`#${id} not found`);
    return el as T;
};

let flashCount = 0;

/** 在狀態列顯示訊息；ms 為 0 時不自動清除 */
export function flash(el: HTMLElement, text: string, ok = true, ms = 2500): void {
    el.textContent = text;
    el.className = `status ${ok ? "ok" : "err"}`;
    // 📌 不可用時間當識別：同一毫秒內的兩則訊息會讓前一則的計時器清掉後一則
    const token = String(++flashCount);
    el.dataset.token = token;
    if (ms > 0) {
        setTimeout(() => {
            if (el.dataset.token === token) el.textContent = "";
        }, ms);
    }
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** 台北時間的「YYYY/MM/DD HH:mm」 */
export function fmtDateTime(ms: number): string {
    const date = new Date(ms);
    const p = taipeiParts(date);
    return `${taipeiDate(date)} ${pad2(p.hour)}:${pad2(p.minute)}`;
}
