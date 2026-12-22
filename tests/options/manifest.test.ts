/**
 * manifest.json：權限與圖示
 * 必要權限增加會讓既有使用者的擴充功能被停用並要求重新授權，因此在此鎖定。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ALLOWED_HOSTS, OPTIONAL_FEATURES } from "../../src/shared/constants";

const manifest = JSON.parse(readFileSync(join(process.cwd(), "manifest.json"), "utf8"));

test("必要權限沒有增加", () => {
    assert.deepEqual(manifest.permissions, ["storage"]);
    assert.deepEqual(manifest.host_permissions, ["https://sjis.esunsec.com.tw/*", "https://www.fugle.tw/*", "https://api.finmindtrade.com/*", "https://www.findbillion.com/*"]);
    assert.equal(manifest.optional_permissions, undefined);
    assert.deepEqual(manifest.content_scripts.flatMap((c: { matches: string[] }) => c.matches), ["https://www.fugle.tw/*"]);
});

test("optional_host_permissions 與 OPTIONAL_FEATURES 的來源完全一致，且都在允許連線的主機內", () => {
    const origins = [...new Set(Object.values(OPTIONAL_FEATURES).flatMap((f) => [...f.origins]))];
    assert.deepEqual([...manifest.optional_host_permissions].sort(), origins.sort());
    for (const origin of origins) assert.ok(ALLOWED_HOSTS.includes(new URL(origin.replace("*", "")).host), origin);
});

test("工具列圖示：點擊由 background 處理（沒有 popup），圖示為正確尺寸的 PNG", () => {
    assert.equal(manifest.action.default_title, "富果整合器設定");
    assert.equal(manifest.action.default_popup, undefined);
    assert.deepEqual(Object.keys(manifest.icons), ["16", "32", "48", "128"]);
    for (const [size, path] of [...Object.entries(manifest.icons), ...Object.entries(manifest.action.default_icon)] as Array<[string, string]>) {
        const png = readFileSync(join(process.cwd(), path));
        assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", path);
        assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [Number(size), Number(size)], path);
    }
});
