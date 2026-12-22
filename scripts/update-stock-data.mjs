/**
 * 更新 stock-data.json（股票基本資料、產業／概念／集團分類、ETF 名稱）
 *
 *   node scripts/update-stock-data.mjs                    以官方清單更新個股、名稱、股本與 ETF；分類沿用舊資料（數秒完成）
 *   node scripts/update-stock-data.mjs --full             連同產業／概念／集團分類一起更新（約 9,500 次請求）
 *   node scripts/update-stock-data.mjs --limit 20         只處理 20 檔並顯示結果，不會寫入 stock-data.json
 *   node scripts/update-stock-data.mjs --out 路徑          寫到其他檔案（仍以 stock-data.json 作為比較基準）
 *   node scripts/update-stock-data.mjs --interval 2000    對玉山的請求間隔（毫秒，預設 1000）
 *
 * 📌 玉山的防火牆會拒絕大量查詢，因此每週排程只使用預設模式；--full 只供手動執行，被拒絕時會立即停止且不寫入。
 *
 * 個股清單來自證交所與櫃買中心的公開資料，分類來自玉山證券的公開網頁資料；不需要登入，也不需要安裝 npm 套件。
 * 資料不合理（清單不完整、超過 2% 失敗、總數大幅減少）時不寫入任何檔案，並以結束代碼 1 結束。
 *
 * 📌 直接匯入 .ts：Node 22.18 以上會自動移除型別。constants.ts 因此不可在執行期匯入其他 src 模組。
 */
import { appendFileSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { API, MARKET_LISTS } from "../src/shared/constants.ts";
import * as lib from "./lib/stock-data.ts";

const CONCURRENCY = 5;
/**
 * 對玉山的請求間隔。完整更新約 9,500 次請求，間隔 1 秒約需 2 小時 40 分鐘。
 * 📌 實測每秒 5 次、連續數百次請求就會被防火牆封鎖；來源沒有公布上限，1 秒是保守估計，尚未以完整更新驗證。
 */
const DEFAULT_INTERVAL_MS = 1_000;
const DB_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "stock-data.json");

function readOptions() {
    const { values } = parseArgs({ options: { limit: { type: "string" }, out: { type: "string" }, interval: { type: "string" }, full: { type: "boolean" }, help: { type: "boolean" } } });
    if (values.help) {
        console.log("用法：node scripts/update-stock-data.mjs [--full] [--limit N] [--out 路徑] [--interval 毫秒]");
        process.exit(0);
    }
    const limit = values.limit === undefined ? null : Number(values.limit);
    if (limit !== null && (!Number.isInteger(limit) || limit < 1)) throw new Error("--limit 必須是正整數");
    const interval = values.interval === undefined ? DEFAULT_INTERVAL_MS : Number(values.interval);
    if (!Number.isInteger(interval) || interval < 0) throw new Error("--interval 必須是 0 以上的整數");
    const out = values.out === undefined ? null : resolve(values.out);
    // 試抓的結果只有少數個股，絕對不可以覆寫正式檔案
    if (limit !== null && out !== null && relative(out, DB_PATH) === "") throw new Error("--limit 不可以寫入 stock-data.json");
    return { limit, interval, full: values.full === true, target: out ?? (limit === null ? DB_PATH : null) };
}

/** 從整份清單平均取樣，讓試抓同時涵蓋上市、上櫃與興櫃 */
const sample = (items, count) => (count >= items.length ? items : Array.from({ length: count }, (_, i) => items[Math.floor((i * items.length) / count)]));

/** 先寫入暫存檔再改名，中途失敗不會留下不完整的檔案 */
function writeAtomically(path, content) {
    const temp = `${path}.tmp`;
    try {
        writeFileSync(temp, content);
        renameSync(temp, path);
    } finally {
        rmSync(temp, { force: true });
    }
}

function writeStepSummary(markdown) {
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}

async function main() {
    const { limit, interval, full, target } = readOptions();
    const startedAt = Date.now();
    const oldText = readFileSync(DB_PATH, "utf8");
    const old = JSON.parse(oldText);
    if (!old.basicInfo?.length || !old.categories?.length) throw new Error("現有的 stock-data.json 格式錯誤，沒有可比較的基準");

    let retries = 0;
    const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
    const deps = { fetch, sleep, onRetry: () => retries++ };
    const esunDeps = { ...deps, pace: lib.createPacer(interval, { sleep, now: Date.now }) };
    const esun = (url, parse) => lib.requestJson(url, (json) => parse(lib.esunRows(json)), esunDeps);

    // 官方清單缺一份就無法判斷哪些個股已下市，因此任何一份失敗都放棄更新
    const markets = Object.keys(lib.OFFICIAL_LISTS);
    const lists = await Promise.all(
        markets.map((market) =>
            lib.requestJson(lib.OFFICIAL_LISTS[market].url, (json) => lib.parseOfficialList(json, market), deps, { timeoutMs: 60_000 }).catch((error) => {
                throw new lib.UpdateAborted(`無法取得${lib.OFFICIAL_LISTS[market].label}公司清單：${error.message}`);
            })
        )
    );
    const all = lib.mergeOfficial(lists);
    const official = limit === null ? all : sample(all, limit);
    console.log(`官方清單：${markets.map((m, i) => `${lib.OFFICIAL_LISTS[m].label} ${lists[i].length}`).join("、")}；共 ${all.length} 檔，本次處理 ${official.length} 檔`);

    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(new Date()).replaceAll("-", "/");
    const funds = await Promise.all([MARKET_LISTS.trustHold, MARKET_LISTS.foreignHold].map((list) => esun(list.url(today), (rows) => rows)))
        .then(lib.parseFunds)
        .catch((error) => {
            // 完整更新時還要送出數千次請求，被拒絕就立即停止；只更新官方清單時沿用舊的基金清單即可
            if (full && error instanceof lib.SourceBlocked) throw error;
            console.warn(`基金清單下載失敗：${error.message}`);
            return null;
        });

    const fetched = new Map();
    let failed = 0;
    let done = 0;
    await lib.mapLimit(full ? official : [], CONCURRENCY, async ({ code, name }) => {
        try {
            const basic = await esun(API.basic(code), lib.parseBasic);
            const 產業 = await esun(API.industry(code), lib.parseNames);
            const 概念 = await esun(API.concept(code), lib.parseNames);
            const 集團 = await esun(API.group(code), lib.parseNames);
            fetched.set(code, { basic, categories: { 產業, 概念, 集團 } });
        } catch (error) {
            if (error instanceof lib.SourceBlocked) throw new lib.SourceBlocked(`${error.message}（已完成 ${done}/${official.length} 檔）`);
            failed++;
            console.warn(`${code} ${name} 下載失敗：${error.message}`);
            // 來源異常時提早結束，不繼續送出數千個注定失敗的請求
            if (lib.tooManyFailures(failed, official.length)) throw new lib.UpdateAborted(`已有 ${failed}/${official.length} 檔下載失敗`);
        }
        done++;
        if (done % 100 === 0) console.log(`${done}/${official.length}（${Math.round((Date.now() - startedAt) / 1000)} 秒）`);
    });

    // 試抓時只拿同一批個股比較，否則其他個股都會被當成移除
    const codes = new Set(official.map((s) => s.code));
    const base = limit === null ? old : { ...old, basicInfo: old.basicInfo.filter((s) => codes.has(s.股票代碼)), categories: old.categories.filter((c) => codes.has(c.股票代碼)) };
    const { db, report } = lib.buildDatabase({ old: base, official, fetched, funds, now: new Date(), officialOnly: !full });
    const summary = lib.renderSummary(report, [`耗時 ${Math.round((Date.now() - startedAt) / 1000)} 秒，重試 ${retries} 次`, ...(full ? [] : ["產業、概念、集團分類沿用舊資料"]), ...(!full && report.removed.length > 0 ? ["⚠️ 上列「移除」的個股，其分類也一併移除；若並未下市，重新列入後需以 --full 補回分類"] : [])]);
    console.log(`\n${summary}\n`);
    writeStepSummary(`## 股票資料庫更新\n\n${summary}`);
    if (limit === null) lib.assertPlausible(report, official.length, { officialOnly: !full });

    if (target === null) {
        console.log("試抓模式：沒有寫入任何檔案");
        return;
    }
    // 沿用原檔案的換行格式（Windows 上 git 可能轉為 CRLF），差異才會只有真正變動的內容
    const content = lib.serialize(db, oldText.includes("\r\n") ? "\r\n" : "\n");
    writeAtomically(target, content);
    console.log(`已寫入 ${target}（${(Buffer.byteLength(content) / 1024 / 1024).toFixed(2)} MB）`);
}

try {
    await main();
} catch (error) {
    const message = `沒有更新：${error.message}`;
    console.error(message);
    writeStepSummary(`❌ ${message}`);
    process.exitCode = 1;
}
