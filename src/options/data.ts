/**
 * ============================================================================
 * 🗃️ 股票資料庫狀態與最近瀏覽紀錄
 * ============================================================================
 */

import type { StockDbStatus } from "../shared/types";
import { send } from "../shared/runtime";
import { clearRecentStocks, loadRecentStocks, onUserDataChanged } from "../shared/userdata";
import { query } from "../content/api";
import { taipeiDate } from "../core/session";
import { fmtNumber } from "../utils/format";
import { html } from "../utils/html";
import { $, errorText, flash, fmtDateTime } from "./dom";

const DAY_MS = 24 * 60 * 60 * 1000;
/** 資料超過此天數沒有更新時提醒 */
export const DB_WARN_DAYS = 30;

/** 資料日期距今天數；沒有日期或格式錯誤時為 null */
function dataAgeDays(status: StockDbStatus, now: number): number | null {
    const at = Date.parse(status.generatedAt ?? "");
    return Number.isFinite(at) ? Math.floor((now - at) / DAY_MS) : null;
}

/** 顯示資料庫狀態；回傳重新讀取狀態的函式 */
export function setupDatabase(): () => Promise<void> {
    const details = $("db-details");
    const warning = $("db-warning");
    const status = $("db-status");
    const button = $<HTMLButtonElement>("refresh-db");
    let sequence = 0;

    const render = (s: StockDbStatus): void => {
        const age = dataAgeDays(s, Date.now());
        const rows: Array<[string, string]> = [
            ["個股清單", age === null ? "未提供（舊版資料檔沒有日期）" : taipeiDate(new Date(Date.parse(s.generatedAt ?? "")))],
            ["分類更新", s.categoriesAt ? taipeiDate(new Date(s.categoriesAt)) : "沿用較早的版本（檔案沒有記錄日期）"],
            ["下載時間", s.source === "remote" && s.fetchedAt !== null ? fmtDateTime(s.fetchedAt) : "使用擴充功能內建的版本"],
            ["筆數", `${fmtNumber(s.stocks)} 檔個股、${fmtNumber(s.categories)} 個分類`],
        ];
        details.innerHTML = html`${rows.map(([label, value]) => html`<dt>${label}</dt><dd>${value}</dd>`)}`.value;
        const old = age !== null && age > DB_WARN_DAYS;
        warning.hidden = !old;
        warning.textContent = old ? `⚠ 這份資料已有 ${age} 天沒有更新，可能缺少新上市櫃的個股。可按「立即更新」取得最新版本。` : "";
    };

    /** 📌 較早送出的查詢可能較晚回來，只採用最後一次 */
    const show = async (load: () => Promise<StockDbStatus>): Promise<void> => {
        const current = ++sequence;
        const s = await load();
        if (typeof s?.stocks !== "number" || typeof s.categories !== "number") throw new Error("背景服務的回應格式不正確");
        if (current === sequence) render(s);
    };

    const reload = async (): Promise<void> => {
        try {
            await show(() => query({ type: "dbStatus" }));
        } catch (error) {
            details.innerHTML = html`<dt>狀態</dt><dd>無法讀取：${errorText(error)}</dd>`.value;
            warning.hidden = true;
        }
    };

    let busy = false;
    button.addEventListener("click", async () => {
        if (busy) return;
        busy = true;
        // 不用 disabled：停用後鍵盤焦點會跳離按鈕
        button.setAttribute("aria-disabled", "true");
        flash(status, "更新中…", true, 0);
        try {
            let updated = false;
            let bundled = false;
            await show(async () => {
                const res = await send({ type: "refreshDb" });
                updated = res.updated;
                bundled = res.status?.source === "bundled";
                return res.status;
            });
            // 下載成功卻仍使用內建版本：遠端的檔案比較舊（例如剛發布新版時）
            if (updated && bundled) flash(status, "✅ 內建版本已是最新，不需要更新", true, 5000);
            else if (updated) flash(status, "✅ 已取得最新版本", true, 5000);
            else flash(status, "❌ 下載失敗，繼續使用目前的版本。請確認網路連線後再試一次", false, 0);
        } catch (error) {
            flash(status, `❌ 更新失敗：${errorText(error)}`, false, 0);
        } finally {
            busy = false;
            button.removeAttribute("aria-disabled");
        }
    });

    void reload();
    return reload;
}

export function setupRecentStocks(): void {
    const count = $("recent-count");
    const status = $("recent-status");
    const refresh = async (): Promise<void> => {
        const n = (await loadRecentStocks()).length;
        count.textContent = n > 0 ? `目前記錄 ${n} 檔` : "目前沒有紀錄";
    };
    $("clear-recent").addEventListener("click", async () => {
        try {
            await clearRecentStocks();
            flash(status, "✅ 已清除最近瀏覽的個股");
        } catch (error) {
            flash(status, `❌ 清除失敗：${errorText(error)}`, false, 5000);
        }
    });
    onUserDataChanged((change) => {
        if (change.recentStocks) void refresh();
    });
    void refresh();
}
