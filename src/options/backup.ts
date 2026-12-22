/**
 * ============================================================================
 * 💾 備份：匯出與匯入
 * ============================================================================
 *
 * 匯入一律先顯示摘要，確認後才寫入；兩邊都有筆記時必須明確選擇取代或合併。
 */

import { BACKUP_MAX_BYTES, buildBackup, parseBackup, planRestore, summarizeBackup } from "../shared/backup";
import type { BackupData, NotesMode } from "../shared/backup";
import { SYNC_KEYS } from "../shared/constants";
import { taipeiDate } from "../core/session";
import { html } from "../utils/html";
import { $, errorText, flash, fmtDateTime } from "./dom";

function download(name: string, text: string): void {
    const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    // 下載開始後才釋放，太早釋放會讓下載失敗
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function setupBackup(isReservedShortcut: (shortcut: string) => boolean): void {
    const status = $("backup-status");
    const file = $<HTMLInputElement>("import-file");
    const panel = $("import-panel");
    const heading = $("import-heading");
    const summaryList = $("import-summary");
    const notesChoice = $("import-notes");
    const importButton = $("import-backup");
    const modes = [...panel.querySelectorAll<HTMLInputElement>('input[name="notes-mode"]')];
    let selected: BackupData | null = null;
    let busy = false;

    const close = (): void => {
        selected = null;
        panel.hidden = true;
        importButton.focus();
    };

    $("export-backup").addEventListener("click", async () => {
        try {
            const [local, sync] = await Promise.all([chrome.storage.local.get(null), chrome.storage.sync.get(SYNC_KEYS.shortcut)]);
            const now = new Date();
            const backup = buildBackup(local, sync, now);
            download(`fugle-integrator-backup-${taipeiDate(now, "")}.json`, JSON.stringify(backup, null, 2));
            flash(status, `✅ 已匯出設定、${backup.watchlist.length} 檔自選與 ${Object.keys(backup.notes).length} 則筆記`, true, 5000);
        } catch (error) {
            flash(status, `❌ 匯出失敗：${errorText(error)}`, false, 6000);
        }
    });

    importButton.addEventListener("click", () => file.click());

    const show = async (data: BackupData): Promise<void> => {
        const s = summarizeBackup(data, await chrome.storage.local.get(null));
        const counts = (label: string, unit: string, c: { incoming: number; current: number } | null): string => (c ? `${label}：${c.incoming} ${unit}，取代目前的 ${c.current} ${unit}` : `${label}：檔案中沒有，不會更動`);
        // 目前沒有筆記或檔案沒有筆記時，兩種方式結果相同，不需要選擇
        const needChoice = !!s.notes && s.notes.incoming > 0 && s.notes.current > 0;
        const lines = [
            `匯出時間：${data.exportedAt ? fmtDateTime(Date.parse(data.exportedAt)) : "未提供"}`,
            s.settings > 0 ? `設定：${s.settings} 項，取代目前的設定` : "設定：檔案中沒有，不會更動",
            counts("自選清單", "檔", s.watchlist),
            counts("最近瀏覽", "檔", s.recentStocks),
            !s.notes || s.notes.incoming === 0 ? "筆記：檔案中沒有，不會更動" : `筆記：檔案中有 ${s.notes.incoming} 則，目前有 ${s.notes.current} 則${s.notes.conflicts > 0 ? `，其中 ${s.notes.conflicts} 檔兩邊內容不同` : ""}`,
            s.ignored > 0 ? `略過 ${s.ignored} 個無法辨識或格式不符的項目` : "",
        ].filter(Boolean);
        summaryList.innerHTML = html`${lines.map((line) => html`<li>${line}</li>`)}`.value;
        notesChoice.hidden = !needChoice;
        modes.forEach((mode) => (mode.checked = false));
        selected = data;
        panel.hidden = false;
        heading.focus();
    };

    file.addEventListener("change", async () => {
        const chosen = file.files?.[0];
        if (!chosen) return;
        selected = null;
        panel.hidden = true;
        flash(status, "", true, 0);
        try {
            // 先檢查大小再讀取，避免把過大的檔案載入記憶體
            const result = chosen.size > BACKUP_MAX_BYTES ? ({ ok: false, error: "檔案過大，不是有效的備份檔" } as const) : parseBackup(await chosen.text(), isReservedShortcut);
            if (result.ok) await show(result.data);
            else flash(status, `❌ 無法匯入：${result.error}`, false, 0);
        } catch (error) {
            flash(status, `❌ 無法讀取檔案：${errorText(error)}`, false, 0);
        } finally {
            file.value = ""; // 讓使用者可以再次選擇同一個檔案
        }
    });

    $("cancel-import").addEventListener("click", () => {
        close();
        flash(status, "已取消匯入，沒有變更任何資料", true, 4000);
    });

    $("confirm-import").addEventListener("click", async () => {
        if (!selected || busy) return;
        const data = selected;
        const mode = modes.find((m) => m.checked)?.value as NotesMode | undefined;
        if (!notesChoice.hidden && !mode) {
            flash(status, "❌ 請先選擇筆記的處理方式", false, 0);
            modes[0]?.focus();
            return;
        }
        busy = true;
        try {
            // 檔案沒有筆記時以 merge 處理：不可因此刪除目前的筆記
            const plan = planRestore(data, await chrome.storage.local.get(null), mode ?? "merge");
            // 先寫入再刪除：空間不足而寫入失敗時，原有的筆記仍保留
            await chrome.storage.local.set(plan.local);
            if (plan.remove.length > 0) await chrome.storage.local.remove(plan.remove);
            if (Object.keys(plan.sync).length > 0) await chrome.storage.sync.set(plan.sync);
            close();
            flash(status, "✅ 匯入完成，已套用到開啟中的富果頁面", true, 6000);
        } catch (error) {
            flash(status, `❌ 匯入未完成：${errorText(error)}。可再按一次「確認匯入」`, false, 0);
        } finally {
            busy = false;
        }
    });
}
