/**
 * 備份檔的匯出、驗證、摘要與匯入計畫（src/shared/backup.ts）
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { BACKUP_APP, BACKUP_MAX_BYTES, BACKUP_VERSION, buildBackup, parseBackup, planRestore, summarizeBackup } from "../../src/shared/backup";
import type { BackupData, BackupFile } from "../../src/shared/backup";
import { LIMITS, LOCAL_KEYS, SYNC_KEYS } from "../../src/shared/constants";

const NOW = new Date("2026-12-23T03:00:00Z");
const TOKEN = "secret-finmind-token";
const LOCAL: Record<string, unknown> = {
    [LOCAL_KEYS.position]: "left",
    [LOCAL_KEYS.visible]: false,
    [LOCAL_KEYS.collapsed]: true,
    [LOCAL_KEYS.sections]: { basic: false },
    [LOCAL_KEYS.theme]: "dark",
    [LOCAL_KEYS.hiddenLinks]: ["gemini"],
    [LOCAL_KEYS.sectionOrder]: ["major", "basic"],
    [LOCAL_KEYS.hiddenSections]: ["etf"],
    [LOCAL_KEYS.autoRefresh]: false,
    [LOCAL_KEYS.watchlist]: [{ code: "2330", name: "台積電" }],
    [LOCAL_KEYS.recentStocks]: [{ code: "6488", name: "環球晶" }],
    [LOCAL_KEYS.finmindToken]: TOKEN,
    [LOCAL_KEYS.migrated]: true,
    "fi.note.2330": "第一行\n<b>第二行</b>",
    "fi.note.bad key": "不合法的代碼",
    "fi.lastCachePurge": 123,
};
const SYNC = { [SYNC_KEYS.shortcut]: "Alt+W" };

const file = (patch: Record<string, unknown> = {}): string => JSON.stringify({ app: BACKUP_APP, version: BACKUP_VERSION, ...patch });
function parsed(text: string, reject?: (s: string) => boolean): BackupData {
    const result = parseBackup(text, reject);
    assert.ok(result.ok, result.ok ? "" : result.error);
    return result.data;
}
function parseError(text: string): string {
    const result = parseBackup(text);
    assert.equal(result.ok, false);
    return result.ok ? "" : result.error;
}

describe("buildBackup", () => {
    test("包含設定、快捷鍵、自選、筆記與最近瀏覽", () => {
        const backup = buildBackup(LOCAL, SYNC, NOW);
        assert.deepEqual(backup, {
            app: "fugle-integrator",
            version: 1,
            exportedAt: "2026-12-23T03:00:00.000Z",
            settings: { position: "left", visible: false, collapsed: true, sections: { basic: false }, theme: "dark", shortcut: "Alt+W", hiddenLinks: ["gemini"], sectionOrder: ["major", "basic"], hiddenSections: ["etf"], autoRefresh: false },
            watchlist: [{ code: "2330", name: "台積電" }],
            recentStocks: [{ code: "6488", name: "環球晶" }],
            notes: { "2330": "第一行\n<b>第二行</b>" },
        } satisfies BackupFile);
    });

    test("絕不包含 FinMind Token", () => {
        const text = JSON.stringify(buildBackup(LOCAL, SYNC, NOW));
        assert.equal(text.includes(TOKEN), false);
        assert.equal(/token/i.test(text), false);
    });

    test("空的儲存區 → 預設值與空清單", () => {
        const backup = buildBackup({}, {}, NOW);
        assert.equal(backup.settings.shortcut, "Alt+Q");
        assert.deepEqual([backup.watchlist, backup.recentStocks, backup.notes], [[], [], {}]);
    });

    test("匯出後再匯入可完整還原", () => {
        const data = parsed(JSON.stringify(buildBackup(LOCAL, SYNC, NOW), null, 2));
        assert.equal(data.ignored, 0);
        const plan = planRestore(data, {}, "merge");
        assert.deepEqual(plan.sync, SYNC);
        const restored = buildBackup(plan.local, plan.sync, NOW);
        assert.deepEqual(restored, buildBackup(LOCAL, SYNC, NOW));
    });
});

describe("parseBackup：不可信輸入", () => {
    test("無效的檔案 → 說明原因", () => {
        assert.match(parseError("not json"), /JSON/);
        for (const text of ["null", "[]", "42", "{}", JSON.stringify({ app: "other", version: 1 })]) assert.match(parseError(text), /不是富果整合器/, text);
        for (const version of [undefined, "1", 0, -1, 1.5, null]) assert.match(parseError(file({ version, settings: { visible: true } })), /版本資訊/, String(version));
        assert.match(parseError(file({ version: BACKUP_VERSION + 1 })), /較新版本/);
        for (const patch of [{}, { settings: {} }, { settings: [], watchlist: "x", notes: 1 }]) assert.match(parseError(file(patch)), /沒有可匯入/);
        assert.match(parseError(" ".repeat(BACKUP_MAX_BYTES + 1)), /過大/);
    });

    test("開頭有 BOM 仍可讀取", () => {
        assert.deepEqual(parsed(`\uFEFF${file({ settings: { visible: false } })}`).settings, { visible: false });
    });

    test("未知欄位（含 Token）與格式不符的設定略過，不會變成預設值", () => {
        const data = parsed(
            file({
                finmindToken: TOKEN,
                settings: { position: "top", theme: 1, visible: "yes", shortcut: "Q", sections: [true], hiddenLinks: "gemini", autoRefresh: false, "fi.finmindToken": TOKEN, finmindToken: TOKEN, constructor: "x" },
            })
        );
        assert.deepEqual(data.settings, { autoRefresh: false });
        assert.equal(data.ignored, 10);
        const plan = planRestore(data, {}, "replace");
        assert.deepEqual(plan, { local: { [LOCAL_KEYS.autoRefresh]: false }, remove: [], sync: {} });
    });

    test("__proto__ 不會污染原型", () => {
        const data = parsed(`{"app":"${BACKUP_APP}","version":1,"settings":{"__proto__":{"visible":false},"visible":true},"notes":{"__proto__":"x","2330":"ok"}}`);
        assert.deepEqual(data.notes, { "2330": "ok" });
        assert.deepEqual(data.settings, { visible: true });
        assert.equal(({} as Record<string, unknown>).visible, undefined);
    });

    test("清單去除重複、格式不符與超過上限者", () => {
        const many = Array.from({ length: LIMITS.watchlist + 5 }, (_, i) => ({ code: String(1000 + i), name: "x" }));
        assert.equal(parsed(file({ watchlist: many })).watchlist?.length, LIMITS.watchlist);
        const data = parsed(file({ recentStocks: [{ code: "2330", name: "台積電", extra: 1 }, { code: "2330" }, { code: "<img>" }, null, "2317"] }));
        assert.deepEqual(data.recentStocks, [{ code: "2330", name: "台積電" }]);
        assert.equal(data.ignored, 4);
        const ids = Array.from({ length: 500 }, (_, i) => `s${i}`);
        assert.equal(parsed(file({ settings: { sectionOrder: ids } })).settings.sectionOrder?.length, 100);
    });

    test("筆記：截斷過長內容，略過空白與非文字", () => {
        const data = parsed(file({ notes: { "2330": "字".repeat(LIMITS.noteLength + 10), "2317": "  ", "2454": 5, "bad code": "x" } }));
        assert.deepEqual(Object.keys(data.notes ?? {}), ["2330"]);
        assert.equal(data.notes?.["2330"]?.length, LIMITS.noteLength);
        assert.equal(data.ignored, 3);
    });

    test("快捷鍵正規化；呼叫端拒絕的組合會略過", () => {
        assert.equal(parsed(file({ settings: { shortcut: "shift+ctrl+k" } })).settings.shortcut, "Ctrl+Shift+K");
        const data = parsed(file({ settings: { shortcut: "Ctrl+T", visible: true } }), (s) => s === "Ctrl+T");
        assert.deepEqual(data.settings, { visible: true });
        assert.equal(data.ignored, 1);
    });

    test("匯出時間格式錯誤 → null", () => {
        assert.equal(parsed(file({ exportedAt: "<b>", settings: { visible: true } })).exportedAt, null);
    });
});

describe("summarizeBackup / planRestore", () => {
    const current = { "fi.note.2330": "目前", "fi.note.2317": "相同", "fi.note.1101": "只有目前有", [LOCAL_KEYS.watchlist]: [{ code: "1101", name: "台泥" }] };
    const data: BackupData = { exportedAt: null, settings: { theme: "dark" }, watchlist: [], notes: { "2330": "檔案", "2317": "相同", "2454": "新" }, ignored: 0 };

    test("摘要列出數量與內容不同的筆記；檔案沒有的部分為 null", () => {
        assert.deepEqual(summarizeBackup(data, current), { settings: 1, watchlist: { incoming: 0, current: 1 }, recentStocks: null, notes: { incoming: 3, current: 3, conflicts: 1 }, ignored: 0 });
    });

    test("合併：保留目前的筆記，只加入沒有的", () => {
        assert.deepEqual(planRestore(data, current, "merge"), { local: { [LOCAL_KEYS.theme]: "dark", [LOCAL_KEYS.watchlist]: [], "fi.note.2454": "新" }, remove: [], sync: {} });
    });

    test("取代：以檔案為準，刪除檔案中沒有的筆記", () => {
        const plan = planRestore(data, current, "replace");
        assert.equal(plan.local["fi.note.2330"], "檔案");
        assert.deepEqual(plan.remove, ["fi.note.1101"]);
    });

    test("檔案沒有筆記欄位時，取代模式也不會刪除筆記", () => {
        assert.deepEqual(planRestore({ exportedAt: null, settings: { visible: true }, ignored: 0 }, current, "replace").remove, []);
    });
});
