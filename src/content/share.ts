/**
 * ============================================================================
 * 📤 複製文字與下載檔案
 * ============================================================================
 *
 * 一律在「點擊發生的文件」（富果頁面或彈出視窗）執行：
 * 剪貼簿只允許目前聚焦的視窗寫入，跨視窗呼叫會被瀏覽器拒絕。
 */

import { log } from "../utils/log";

/** 複製文字到剪貼簿；失敗時改用選取 + execCommand，仍失敗則回傳 false */
export async function copyText(text: string, doc: Document = document): Promise<boolean> {
    try {
        const clipboard = doc.defaultView?.navigator?.clipboard;
        if (clipboard) {
            await clipboard.writeText(text);
            return true;
        }
    } catch (error) {
        log.debug("clipboard failed", error);
    }
    const active = doc.activeElement as HTMLElement | null;
    const area = doc.createElement("textarea");
    area.value = text;
    area.setAttribute("aria-hidden", "true");
    area.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
    doc.body.appendChild(area);
    try {
        // 規格上 select() 不保證取得焦點，沒有焦點時 execCommand 不會複製
        area.focus({ preventScroll: true });
        area.select();
        return doc.execCommand("copy");
    } catch {
        return false;
    } finally {
        area.remove();
        active?.focus?.({ preventScroll: true });
    }
}

/** 檔名中不可使用的字元一律改為底線 */
export const safeFileName = (name: string): string => name.replace(/[\\/:*?"<>|\s\u0000-\u001f]+/g, "_").slice(0, 100);

/** 下載 CSV（加上 BOM，Excel 才會以 UTF-8 開啟中文） */
export function downloadCsv(fileName: string, csv: string, doc: Document = document): void {
    const content = csv.startsWith("\uFEFF") ? csv : `\uFEFF${csv}`;
    const url = URL.createObjectURL(new Blob([content], { type: "text/csv;charset=utf-8" }));
    const link = doc.createElement("a");
    link.href = url;
    link.download = safeFileName(fileName);
    link.hidden = true;
    doc.body.appendChild(link);
    link.click();
    link.remove();
    // 下載由瀏覽器非同步讀取，稍後再釋放
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
