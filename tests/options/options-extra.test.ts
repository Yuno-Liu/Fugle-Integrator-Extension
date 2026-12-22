/**
 * 設定頁：選用功能、區塊排序、資料庫狀態、最近瀏覽、備份
 */
import { afterEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setupDom } from "../helpers/dom";
import type { DomEnv } from "../helpers/dom";
import { installFakeChrome } from "../helpers/chrome";
import type { FakeChromeControl, FakeChromeOptions } from "../helpers/chrome";
import { startOptions } from "../../src/options/main";
import { removableOrigins } from "../../src/options/features";
import { SECTIONS } from "../../src/content/sections";
import { BACKUP_MAX_BYTES } from "../../src/shared/backup";
import { LOCAL_KEYS, OPTIONAL_FEATURES, SYNC_KEYS } from "../../src/shared/constants";
import type { OptionalFeatureId } from "../../src/shared/constants";
import type { StockDbStatus } from "../../src/shared/types";

const OPTIONS_HTML = readFileSync(join(process.cwd(), "options.html"), "utf8");
const NOW = Date.parse("2026-12-23T03:00:00Z");
const DB: StockDbStatus = { generatedAt: "2026-12-20T18:00:00Z", categoriesAt: null, fetchedAt: Date.parse("2026-12-22T01:05:00Z"), source: "remote", stocks: 2345, categories: 678 };

let env: DomEnv | null = null;
let fake: FakeChromeControl | null = null;

async function settle(rounds = 15): Promise<void> {
    for (let i = 0; i < rounds; i++) await new Promise<void>((r) => setImmediate(r));
}

async function start(options: FakeChromeOptions = {}): Promise<FakeChromeControl> {
    env = setupDom(OPTIONS_HTML, "http://localhost/options.html");
    fake = installFakeChrome({ handler: (m) => (m.type === "dbStatus" ? { ok: true, data: DB } : undefined), ...options });
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
    await startOptions();
    await settle();
    return fake;
}

const byId = <T extends HTMLElement = HTMLElement>(id: string): T => {
    const el = document.getElementById(id);
    assert.ok(el, `#${id} should exist`);
    return el as T;
};
const text = (id: string): string => byId(id).textContent ?? "";
const find = <T extends HTMLElement = HTMLElement>(selector: string): T => {
    const el = document.querySelector<T>(selector);
    assert.ok(el, `${selector} should exist`);
    return el;
};

afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
    fake?.uninstall();
    fake = null;
    env?.cleanup();
    env = null;
});

describe("選用功能", () => {
    const origins = (id: OptionalFeatureId): string[] => [...OPTIONAL_FEATURES[id].origins];
    const toggle = (id: OptionalFeatureId): HTMLButtonElement => find(`[data-feature="${id}"] [data-role="toggle"]`);
    const state = (id: OptionalFeatureId): string | null => find(`[data-feature="${id}"] [data-role="state"]`).textContent;

    test("顯示授權狀態、連線網站與檔案大小", async () => {
        await start({ granted: origins("holders") });
        assert.deepEqual([state("alerts"), state("holders"), state("announcements")], ["未啟用", "已啟用", "未啟用"]);
        assert.equal(toggle("holders").textContent, "停用");
        assert.equal(toggle("alerts").getAttribute("aria-label"), "啟用「注意 / 處置股標籤」");
        const holders = find('[data-feature="holders"]').textContent ?? "";
        assert.match(holders, /opendata\.tdcc\.com\.tw/);
        assert.match(holders, /每週.*約 2\.4 MB/);
        assert.match(find('[data-feature="alerts"]').textContent ?? "", /www\.twse\.com\.tw、www\.tpex\.org\.tw/);
    });

    test("權限請求在點擊事件中同步送出（不可先 await）", async () => {
        const c = await start();
        toggle("alerts").click();
        assert.deepEqual(c.permissionCalls, [{ type: "request", origins: origins("alerts") }]);
        await settle();
        assert.equal(state("alerts"), "已啟用");
        assert.match(text("features-status"), /已啟用「注意 \/ 處置股標籤」/);
    });

    test("使用者拒絕 → 維持未啟用並說明", async () => {
        const c = await start();
        c.answerPermission(false);
        toggle("holders").click();
        await settle();
        assert.equal(state("holders"), "未啟用");
        assert.match(text("features-status"), /你沒有允許/);
    });

    test("權限 API 失敗 → 顯示錯誤", async () => {
        const c = await start();
        c.answerPermission(new Error("must be called during a user gesture"));
        toggle("holders").click();
        await settle();
        assert.match(text("features-status"), /無法啟用.*user gesture/);
    });

    test("停用時只移除其他已啟用功能不需要的來源", async () => {
        const c = await start({ granted: [...origins("alerts"), ...origins("announcements")] });
        toggle("alerts").click();
        await settle();
        assert.deepEqual(c.permissionCalls, [{ type: "remove", origins: ["https://www.twse.com.tw/*"] }]);
        assert.deepEqual([state("alerts"), state("announcements")], ["未啟用", "已啟用"]);
        toggle("announcements").click();
        await settle();
        assert.equal(c.granted.size, 0);
    });

    test("removableOrigins：每項功能都至少有一個獨有來源", () => {
        const ids = Object.keys(OPTIONAL_FEATURES) as OptionalFeatureId[];
        for (const id of ids) {
            assert.deepEqual(removableOrigins(id, new Set([id])), origins(id));
            assert.ok(removableOrigins(id, new Set(ids)).length > 0, id);
        }
    });

    test("在瀏覽器介面變更權限 → 即時更新，且不影響鍵盤焦點", async () => {
        const c = await start();
        toggle("holders").focus();
        c.grant(...origins("holders"));
        await settle();
        assert.equal(state("holders"), "已啟用");
        assert.equal(document.activeElement, toggle("holders"));
        c.revoke(...origins("holders"));
        await settle();
        assert.equal(state("holders"), "未啟用");
    });
});

describe("區塊顯示與順序", () => {
    const ids = (): string[] => [...document.querySelectorAll<HTMLElement>("#sections [data-section]")].map((el) => el.dataset.section ?? "");
    const move = (id: string, direction: "up" | "down"): HTMLButtonElement => find(`#sections [data-section="${id}"] [data-move="${direction}"]`);
    const show = (id: string): HTMLInputElement => find(`#sections [data-section="${id}"] input`);
    const DEFAULT = SECTIONS.map((s) => s.id);

    test("預設依 SECTIONS 順序、全部顯示", async () => {
        await start();
        assert.deepEqual(ids(), DEFAULT);
        assert.ok(DEFAULT.every((id) => show(id).checked));
        assert.equal(move(DEFAULT[0]!, "up").disabled, true);
        assert.equal(move(DEFAULT.at(-1)!, "down").disabled, true);
        assert.match(move("finance", "up").getAttribute("aria-label") ?? "", /上移「財務指標」/);
    });

    test("套用已儲存的順序與隱藏；未知 id 忽略、新區塊自動補上", async () => {
        await start({ local: { [LOCAL_KEYS.sectionOrder]: ["related", "gone", "basic"], [LOCAL_KEYS.hiddenSections]: ["etf"] } });
        assert.equal(ids()[0], "related");
        assert.equal(ids().length, DEFAULT.length);
        assert.equal(show("etf").checked, false);
    });

    test("上移 / 下移：寫入、朗讀新位置、焦點留在按鈕上", async () => {
        const c = await start();
        const [first, second, third] = DEFAULT as [string, string, string];
        const button = move(third, "up");
        button.focus();
        button.click();
        await settle();
        assert.deepEqual(ids().slice(0, 3), [first, third, second]);
        assert.deepEqual(c.local.get(LOCAL_KEYS.sectionOrder), ids());
        assert.match(text("sections-status"), new RegExp(`已移到第 2 位，共 ${DEFAULT.length} 個`));
        assert.equal(document.activeElement, button);
        // 移到最前面後「上移」停用，焦點交給「下移」
        button.click();
        await settle();
        assert.equal(ids()[0], third);
        assert.equal(button.disabled, true);
        assert.equal(document.activeElement, move(third, "down"));
        move(third, "down").click();
        await settle();
        assert.deepEqual(ids().slice(0, 2), [first, third]);
    });

    test("連續快速點擊不會遺失任何一次移動", async () => {
        const c = await start();
        const last = DEFAULT.at(-1)!;
        for (let i = 0; i < 3; i++) move(last, "up").click();
        await settle();
        assert.equal(ids().indexOf(last), DEFAULT.length - 4);
        assert.deepEqual(c.local.get(LOCAL_KEYS.sectionOrder), ids());
    });

    test("隱藏與重新顯示", async () => {
        const c = await start();
        show("etf").click();
        await settle();
        assert.deepEqual(c.local.get(LOCAL_KEYS.hiddenSections), ["etf"]);
        assert.match(text("sections-status"), /已隱藏「ETF 持股」/);
        show("etf").click();
        await settle();
        assert.deepEqual(c.local.get(LOCAL_KEYS.hiddenSections), []);
    });

    test("恢復預設", async () => {
        const c = await start({ local: { [LOCAL_KEYS.sectionOrder]: ["related"], [LOCAL_KEYS.hiddenSections]: ["etf"] } });
        byId("reset-layout").click();
        await settle();
        assert.deepEqual(ids(), DEFAULT);
        assert.equal(show("etf").checked, true);
        assert.deepEqual([c.local.get(LOCAL_KEYS.sectionOrder), c.local.get(LOCAL_KEYS.hiddenSections)], [[], []]);
    });

    test("寫入失敗 → 顯示錯誤", async () => {
        const c = await start();
        c.chrome.storage.local.set = () => Promise.reject(new Error("QUOTA"));
        show("etf").click();
        await settle();
        assert.match(text("sections-status"), /儲存失敗：QUOTA/);
    });
});

test("自動更新開關寫入 fi.autoRefresh", async () => {
    const c = await start();
    const box = byId<HTMLInputElement>("auto-refresh");
    assert.equal(box.checked, true);
    box.click();
    await settle();
    assert.equal(c.local.get(LOCAL_KEYS.autoRefresh), false);
});

describe("股票資料庫", () => {
    const withStatus = (status: unknown, refresh?: unknown): FakeChromeOptions => ({ handler: (m) => (m.type === "dbStatus" ? { ok: true, data: status } : m.type === "refreshDb" ? refresh : undefined) });

    test("顯示資料日期、下載時間（台北時間）與筆數", async () => {
        await start();
        const details = text("db-details");
        assert.match(details, /個股清單2026\/12\/21/);
        assert.match(details, /分類更新沿用較早的版本/);
        assert.match(details, /下載時間2026\/12\/22 09:05/);
        assert.match(details, /2,345 檔個股、678 個分類/);
        assert.equal(byId("db-warning").hidden, true);
    });

    test("超過 30 天 → 提醒；剛好 30 天不提醒", async () => {
        await start(withStatus({ ...DB, generatedAt: "2026-11-20T00:00:00Z" }));
        assert.equal(byId("db-warning").hidden, false);
        assert.match(text("db-warning"), /已有 33 天/);
        env?.cleanup();
        fake?.uninstall();
        mock.timers.reset();
        await start(withStatus({ ...DB, generatedAt: new Date(NOW - 30 * 86_400_000).toISOString() }));
        assert.equal(byId("db-warning").hidden, true);
    });

    test("沒有日期的舊資料與內建版本", async () => {
        await start(withStatus({ ...DB, generatedAt: null, fetchedAt: null, source: "bundled" }));
        assert.match(text("db-details"), /個股清單未提供/);
        assert.match(text("db-details"), /使用擴充功能內建的版本/);
        assert.equal(byId("db-warning").hidden, true);
    });

    test("狀態讀取失敗或格式錯誤 → 說明，不拋錯", async () => {
        await start({ handler: () => ({ ok: false, error: "壞掉了" }) });
        assert.match(text("db-details"), /無法讀取：壞掉了/);
        env?.cleanup();
        fake?.uninstall();
        mock.timers.reset();
        await start(withStatus({ foo: 1 }));
        assert.match(text("db-details"), /格式不正確/);
    });

    test("立即更新：成功後更新畫面；進行中不重複送出", async () => {
        const c = await start(withStatus(DB, { ok: true, data: { updated: true, status: { ...DB, stocks: 9999 } } }));
        byId("refresh-db").click();
        byId("refresh-db").click();
        assert.equal(text("db-status"), "更新中…");
        await settle();
        assert.equal(c.sent.filter((m) => m.type === "refreshDb").length, 1);
        assert.match(text("db-details"), /9,999 檔/);
        assert.match(text("db-status"), /已取得最新版本/);
        assert.equal(byId("refresh-db").hasAttribute("aria-disabled"), false);
    });

    test("立即更新：遠端比內建版本舊 → 說明內建版本已是最新，與明細一致", async () => {
        const bundled = { ...DB, fetchedAt: null, source: "bundled" };
        await start(withStatus(bundled, { ok: true, data: { updated: true, status: bundled } }));
        byId("refresh-db").click();
        await settle();
        assert.equal(text("db-status"), "✅ 內建版本已是最新，不需要更新");
        assert.match(text("db-details"), /下載時間使用擴充功能內建的版本/);
    });

    test("立即更新：下載失敗與背景錯誤", async () => {
        const c = await start(withStatus(DB, { ok: true, data: { updated: false, status: DB } }));
        byId("refresh-db").click();
        await settle();
        assert.match(text("db-status"), /下載失敗，繼續使用目前的版本/);
        c.setHandler(() => ({ ok: false, error: "離線" }));
        byId("refresh-db").click();
        await settle();
        assert.match(text("db-status"), /更新失敗：離線/);
    });

    test("清除快取後重新讀取狀態", async () => {
        const c = await start({ handler: (m) => ({ ok: true, data: m.type === "dbStatus" ? DB : { cleared: true } }) });
        byId("clear-cache").click();
        await settle();
        assert.deepEqual(c.sent.map((m) => m.type), ["dbStatus", "clearCache", "dbStatus"]);
    });
});

test("最近瀏覽：顯示數量並可清除", async () => {
    const c = await start({ local: { [LOCAL_KEYS.recentStocks]: [{ code: "2330", name: "台積電" }, { code: "2317", name: "鴻海" }] } });
    assert.equal(text("recent-count"), "目前記錄 2 檔");
    byId("clear-recent").click();
    await settle();
    assert.equal(c.local.has(LOCAL_KEYS.recentStocks), false);
    assert.equal(text("recent-count"), "目前沒有紀錄");
    assert.match(text("recent-status"), /已清除/);
});

describe("備份", () => {
    const LOCAL = { [LOCAL_KEYS.finmindToken]: "secret-token", [LOCAL_KEYS.watchlist]: [{ code: "2330", name: "台積電" }], "fi.note.2330": "目前", "fi.note.1101": "舊筆記" };
    const backup = (patch: Record<string, unknown> = {}): string => JSON.stringify({ app: "fugle-integrator", version: 1, exportedAt: "2026-12-01T00:00:00Z", ...patch });

    async function choose(content: string, size = content.length): Promise<void> {
        const input = byId<HTMLInputElement>("import-file");
        Object.defineProperty(input, "files", { configurable: true, value: [{ size, text: async () => content }] });
        input.dispatchEvent(new Event("change", { bubbles: true }));
        await settle();
    }

    test("匯出：下載 JSON，不含 Token", async () => {
        await start({ local: LOCAL });
        let blob: Blob | undefined;
        mock.method(URL, "createObjectURL", (b: Blob) => ((blob = b), "blob:x"));
        mock.method(URL, "revokeObjectURL", () => undefined);
        let name = "";
        mock.method(HTMLAnchorElement.prototype, "click", function (this: HTMLAnchorElement) {
            name = this.download;
        });
        byId("export-backup").click();
        await settle();
        assert.equal(name, "fugle-integrator-backup-20261223.json");
        const content = (await blob?.text()) ?? "";
        assert.equal(content.includes("secret-token"), false);
        assert.deepEqual(JSON.parse(content).notes, { "1101": "舊筆記", "2330": "目前" });
        assert.match(text("backup-status"), /1 檔自選與 2 則筆記/);
    });

    test("匯入：先顯示摘要，確認前不寫入；兩邊都有筆記時必須選擇", async () => {
        const c = await start({ local: LOCAL });
        const before = JSON.stringify([...c.local]);
        await choose(backup({ settings: { theme: "dark", shortcut: "Alt+W" }, watchlist: [], notes: { "2330": "檔案", "2454": "新" } }));
        assert.equal(byId("import-panel").hidden, false);
        assert.equal(document.activeElement, byId("import-heading"));
        const summary = text("import-summary");
        assert.match(summary, /匯出時間：2026\/12\/01 08:00/);
        assert.match(summary, /設定：2 項/);
        assert.match(summary, /自選清單：0 檔，取代目前的 1 檔/);
        assert.match(summary, /最近瀏覽：檔案中沒有/);
        assert.match(summary, /檔案中有 2 則，目前有 2 則，其中 1 檔兩邊內容不同/);
        byId("confirm-import").click();
        await settle();
        assert.match(text("backup-status"), /請先選擇/);
        assert.equal(JSON.stringify([...c.local]), before);

        find<HTMLInputElement>('input[name="notes-mode"][value="merge"]').checked = true;
        byId("confirm-import").click();
        await settle();
        assert.match(text("backup-status"), /匯入完成/);
        assert.equal(byId("import-panel").hidden, true);
        assert.equal(c.sync.get(SYNC_KEYS.shortcut), "Alt+W");
        assert.equal(c.local.get(LOCAL_KEYS.theme), "dark");
        assert.deepEqual([c.local.get("fi.note.2330"), c.local.get("fi.note.2454"), c.local.get("fi.note.1101")], ["目前", "新", "舊筆記"]);
        assert.equal(c.local.get(LOCAL_KEYS.finmindToken), "secret-token");
        assert.equal(find<HTMLInputElement>('input[name="theme"]:checked').value, "dark");
    });

    test("匯入：選擇取代時刪除檔案中沒有的筆記", async () => {
        const c = await start({ local: LOCAL });
        await choose(backup({ notes: { "2330": "檔案" } }));
        find<HTMLInputElement>('input[name="notes-mode"][value="replace"]').checked = true;
        byId("confirm-import").click();
        await settle();
        assert.equal(c.local.get("fi.note.2330"), "檔案");
        assert.equal(c.local.has("fi.note.1101"), false);
    });

    test("匯入：檔案沒有筆記時不需選擇，也不會刪除目前的筆記", async () => {
        const c = await start({ local: LOCAL });
        await choose(backup({ settings: { visible: false }, notes: {} }));
        assert.equal(byId("import-notes").hidden, true);
        byId("confirm-import").click();
        await settle();
        assert.equal(c.local.get(LOCAL_KEYS.visible), false);
        assert.equal(c.local.get("fi.note.1101"), "舊筆記");
    });

    test("取消不變更資料", async () => {
        const c = await start({ local: LOCAL });
        const before = JSON.stringify([...c.local]);
        await choose(backup({ settings: { visible: false } }));
        byId("cancel-import").click();
        byId("confirm-import").click();
        await settle();
        assert.equal(JSON.stringify([...c.local]), before);
        assert.equal(document.activeElement, byId("import-backup"));
    });

    test("無效、過大或含保留快捷鍵的檔案", async () => {
        const c = await start();
        await choose("{oops");
        assert.match(text("backup-status"), /無法匯入：檔案內容不是有效的 JSON/);
        assert.equal(byId("import-panel").hidden, true);
        await choose(backup({ settings: { visible: false } }), BACKUP_MAX_BYTES + 1);
        assert.match(text("backup-status"), /檔案過大/);
        await choose(backup({ settings: { shortcut: "Ctrl+T", visible: false } }));
        assert.match(text("import-summary"), /略過 1 個/);
        byId("confirm-import").click();
        await settle();
        assert.equal(c.sync.has(SYNC_KEYS.shortcut), false);
    });

    test("寫入失敗：說明原因、保留確認畫面、不刪除原有筆記", async () => {
        const c = await start({ local: LOCAL });
        await choose(backup({ notes: { "2330": "檔案" } }));
        find<HTMLInputElement>('input[name="notes-mode"][value="replace"]').checked = true;
        c.chrome.storage.local.set = () => Promise.reject(new Error("QUOTA_BYTES"));
        byId("confirm-import").click();
        await settle();
        assert.match(text("backup-status"), /匯入未完成：QUOTA_BYTES/);
        assert.equal(byId("import-panel").hidden, false);
        assert.equal(c.local.get("fi.note.1101"), "舊筆記");
    });
});
