/**
 * ============================================================================
 * 🧩 選用功能：需要額外網站權限，由使用者自行啟用
 * ============================================================================
 *
 * 📌 是否啟用以 chrome.permissions 的授權狀態為準，不另存設定；
 *    使用者在瀏覽器的擴充功能頁面變更權限時，這裡也會同步。
 */

import { OPTIONAL_FEATURES } from "../shared/constants";
import type { OptionalFeatureId } from "../shared/constants";
import { html } from "../utils/html";
import { $, errorText, flash } from "./dom";

const IDS = Object.keys(OPTIONAL_FEATURES) as OptionalFeatureId[];

const DESCRIPTIONS: Record<OptionalFeatureId, string> = {
    alerts: "在資訊卡標示注意股與處置股。開啟個股時，向證交所與櫃買中心下載公開的公告清單。",
    holders: "顯示千張大戶、400 張以上與散戶的持股比，以及逐週變化。每週從集保結算所下載一次全市場檔案，約 2.4 MB；本機只保存彙整後的比例，歷史從啟用後開始累積。",
    announcements: "顯示公司最近一日的重大訊息。開啟個股時，向證交所與櫃買中心下載當日的全市場公告。",
};

const hostOf = (origin: string): string => new URL(origin.replace("*", "")).host;

/** 停用功能時可移除的來源：排除其他已啟用功能仍需要的來源 */
export function removableOrigins(id: OptionalFeatureId, enabled: ReadonlySet<OptionalFeatureId>): string[] {
    const needed = new Set<string>(IDS.filter((other) => other !== id && enabled.has(other)).flatMap((other) => [...OPTIONAL_FEATURES[other].origins]));
    return OPTIONAL_FEATURES[id].origins.filter((origin) => !needed.has(origin));
}

async function readEnabled(): Promise<Set<OptionalFeatureId>> {
    const granted = await Promise.all(IDS.map((id) => chrome.permissions.contains({ origins: [...OPTIONAL_FEATURES[id].origins] })));
    return new Set(IDS.filter((_, i) => granted[i]));
}

export function setupFeatures(): void {
    const list = $("features");
    const status = $("features-status");
    list.innerHTML = html`${IDS.map(
        (id) => html`<li class="item" data-feature="${id}">
            <div class="item__head">
                <span class="item__title">${OPTIONAL_FEATURES[id].title}</span>
                <span class="badge" data-role="state">確認中…</span>
                <button class="btn" type="button" data-role="toggle">啟用</button>
            </div>
            <p class="hint">${DESCRIPTIONS[id]}</p>
            <p class="hint">連線網站：${OPTIONAL_FEATURES[id].origins.map(hostOf).join("、")}</p>
        </li>`
    )}`.value;

    let enabled = new Set<OptionalFeatureId>();
    let sequence = 0;

    const refresh = async (): Promise<void> => {
        const current = ++sequence;
        try {
            const next = await readEnabled();
            if (current !== sequence) return; // 已有較新的查詢
            enabled = next;
        } catch (error) {
            if (current === sequence) flash(status, `❌ 無法確認授權狀態：${errorText(error)}`, false, 0);
            return;
        }
        for (const id of IDS) {
            const item = list.querySelector<HTMLElement>(`[data-feature="${id}"]`);
            const state = item?.querySelector<HTMLElement>('[data-role="state"]');
            const button = item?.querySelector<HTMLButtonElement>('[data-role="toggle"]');
            if (!state || !button) continue;
            const on = enabled.has(id);
            state.textContent = on ? "已啟用" : "未啟用";
            state.classList.toggle("badge--on", on);
            button.textContent = on ? "停用" : "啟用";
            button.setAttribute("aria-label", `${on ? "停用" : "啟用"}「${OPTIONAL_FEATURES[id].title}」`);
        }
    };

    const disable = async (id: OptionalFeatureId): Promise<void> => {
        const { title } = OPTIONAL_FEATURES[id];
        try {
            // 重新讀取授權狀態，避免依過時的狀態移除其他功能仍需要的來源
            const removed = await chrome.permissions.remove({ origins: removableOrigins(id, await readEnabled()) });
            await refresh();
            if (removed) flash(status, `✅ 已停用「${title}」並移除網站權限；已開啟的個股頁在重新整理後生效`, true, 6000);
            else flash(status, `❌ 無法停用「${title}」，請到瀏覽器的擴充功能頁面移除網站權限`, false, 6000);
        } catch (error) {
            flash(status, `❌ 無法停用「${title}」：${errorText(error)}`, false, 6000);
        }
    };

    const afterRequest = async (id: OptionalFeatureId, granted: boolean): Promise<void> => {
        const { title } = OPTIONAL_FEATURES[id];
        await refresh();
        if (granted) flash(status, `✅ 已啟用「${title}」，回到富果頁面即可使用`, true, 6000);
        else flash(status, `「${title}」尚未啟用：你沒有允許存取網站。需要時可再按一次「啟用」`, false, 6000);
    };

    list.addEventListener("click", (event) => {
        const button = (event.target as Element).closest<HTMLButtonElement>('[data-role="toggle"]');
        const id = button?.closest<HTMLElement>("[data-feature]")?.dataset.feature as OptionalFeatureId | undefined;
        if (!id) return;
        if (enabled.has(id)) {
            void disable(id);
            return;
        }
        // 📌 必須在點擊事件中直接呼叫：前面若有 await，瀏覽器會視為沒有使用者操作而拒絕
        chrome.permissions.request({ origins: [...OPTIONAL_FEATURES[id].origins] }).then(
            (granted) => afterRequest(id, granted),
            (error: unknown) => flash(status, `❌ 無法啟用「${OPTIONAL_FEATURES[id].title}」：${errorText(error)}`, false, 6000)
        );
    });

    chrome.permissions.onAdded.addListener(() => void refresh());
    chrome.permissions.onRemoved.addListener(() => void refresh());
    void refresh();
}
