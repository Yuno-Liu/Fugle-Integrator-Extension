/**
 * 股票資料庫更新的純邏輯（解析、重試、合併、安全檢查、輸出格式）。
 *
 * 📌 由 Node 直接執行（內建的型別移除功能），也由測試匯入，因此：
 *    - 只使用可直接移除的 TypeScript 語法（不可用 enum、namespace、建構子參數屬性）
 *    - 只從 src 匯入型別；執行期匯入 src 的模組會因為沒有副檔名而找不到
 */
import type { CategoryType, FundDb, StockBasicInfoDb, StockCategoryDb, StockDatabase } from "../../src/shared/types";

export type Market = "twse" | "tpex" | "emerging";

/** 公開資訊的上市、上櫃、興櫃公司清單 */
export const OFFICIAL_LISTS: Record<Market, { label: string; url: string; min: number }> = {
    twse: { label: "上市", url: "https://openapi.twse.com.tw/v1/opendata/t187ap03_L", min: 950 },
    tpex: { label: "上櫃", url: "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O", min: 750 },
    emerging: { label: "興櫃", url: "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_R", min: 200 },
};

/** 安全上限：超過任一項就放棄更新，保留原檔案 */
export const LIMITS = {
    /** 下載失敗的個股比例 */
    failed: 0.02,
    /** 個股總數減少的比例 */
    stockDrop: 0.05,
    /** 分類筆數（總數與各類型）減少的比例 */
    categoryDrop: 0.1,
    /**
     * 只更新官方清單時，單次可移除的個股檔數。
     * 📌 分類會隨個股移除，之後只有完整更新才能補回；實際下市每週只有幾檔，超過就視為清單不完整。
     */
    officialOnlyRemoved: 20,
    /** 基金清單減少超過此比例時沿用原有清單 */
    fundDrop: 0.1,
} as const;

/** 分類的輸出順序（與原有檔案相同） */
export const CATEGORY_ORDER: readonly CategoryType[] = ["產業", "概念", "集團"];

/** 資料不可信，不寫入檔案 */
export class UpdateAborted extends Error {
    override name = "UpdateAborted";
}

type Row = Record<string, unknown>;

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" || typeof value === "number" ? String(value).trim() : "");
const round2 = (value: number): number => Math.round(value * 100) / 100;
/** 由大到小；代碼只有英數字，直接比較字元即可，不受執行環境的語系影響 */
const byCodeDesc = (a: string, b: string): number => (a < b ? 1 : a > b ? -1 : 0);

// ============================================================================
// 官方公司清單
// ============================================================================

export interface OfficialStock {
    code: string;
    name: string;
    /** 以下只在玉山沒有資料時使用（多數興櫃公司） */
    capital: number;
    chairman: string;
    president: string;
    listedDate: string;
}

/** 20180808 → 2018/08/08；其他格式視為沒有資料 */
function slashDate(value: unknown): string {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(text(value));
    return m ? `${m[1]}/${m[2]}/${m[3]}` : "";
}

/** 解析官方清單，只保留 4 碼代號（排除 DR 等）；筆數或欄位不合理時拋錯 */
export function parseOfficialList(json: unknown, market: Market): OfficialStock[] {
    const { label, min } = OFFICIAL_LISTS[market];
    if (!Array.isArray(json)) throw new Error(`${label}公司清單不是陣列`);
    const list: OfficialStock[] = [];
    for (const row of json.filter(isRow)) {
        const code = text(row.公司代號 ?? row.SecuritiesCompanyCode);
        if (!/^\d{4}$/.test(code)) continue;
        const name = text(row.公司簡稱 ?? row.CompanyAbbreviation);
        if (!name) throw new Error(`${label}公司清單的 ${code} 沒有簡稱`);
        const capital = Number(text(row.實收資本額 ?? row["Paidin.Capital.NTDollars"]));
        list.push({
            code,
            name,
            capital: Number.isFinite(capital) && capital > 0 ? round2(capital / 1e8) : 0,
            chairman: text(row.董事長 ?? row.Chairman),
            president: text(row.總經理 ?? row.GeneralManager),
            listedDate: slashDate(row.上市日期 ?? row.DateOfListing),
        });
    }
    if (list.length < min) throw new Error(`${label}公司清單只有 ${list.length} 檔（至少應有 ${min} 檔）`);
    return list;
}

/** 合併三份清單；轉板期間同一代碼可能同時出現，以上市、上櫃、興櫃的順序為準 */
export function mergeOfficial(lists: readonly OfficialStock[][]): OfficialStock[] {
    const byCode = new Map<string, OfficialStock>();
    for (const stock of lists.flat()) if (!byCode.has(stock.code)) byCode.set(stock.code, stock);
    return [...byCode.values()].sort((a, b) => byCodeDesc(a.code, b.code));
}

// ============================================================================
// 玉山資料
// ============================================================================

/**
 * 取出玉山回應的資料列。
 * 📌 「沒有分類」是 StatusCode 0 加空陣列；其他任何異常都必須拋錯，
 *    否則會被當成「沒有分類」而刪掉既有資料（舊工具的錯誤）。
 */
export function esunRows(json: unknown): Row[] {
    const set = isRow(json) ? json.ResultSet : null;
    if (!isRow(set)) throw new Error("缺少 ResultSet");
    if (set.StatusCode !== 0) throw new Error(`StatusCode 為 ${String(set.StatusCode)}`);
    if (!Array.isArray(set.Result) || !set.Result.every(isRow)) throw new Error("Result 格式錯誤");
    if (typeof set.DataLength === "number" && set.DataLength !== set.Result.length) throw new Error(`資料不完整（${set.Result.length}/${set.DataLength} 筆）`);
    return set.Result;
}

export interface EsunBasic {
    capital: number;
    chairman: string;
    president: string;
    revenue: string;
    listedDate: string;
    factory: string;
}

/** 基本資料；玉山沒有這家公司時為 null */
export function parseBasic(rows: Row[]): EsunBasic | null {
    const row = rows[0];
    if (!row) return null;
    const capital = Number(text(row.V2));
    return {
        // V2 單位為千元 → 億元
        capital: Number.isFinite(capital) && capital > 0 ? round2(capital / 1e5) : 0,
        chairman: text(row.V6),
        president: text(row.V7),
        revenue: text(row.V5),
        listedDate: text(row.V16),
        factory: text(row.V13),
    };
}

/** 分類名稱（V2），去除空白與重複；有資料列卻沒有名稱代表欄位改變 */
export function parseNames(rows: Row[]): string[] {
    const names = rows.map((r) => text(r.V2));
    if (names.some((n) => !n)) throw new Error("分類缺少名稱");
    return [...new Set(names)];
}

/** 由投信與外資持股清單取出 ETF / ETN / REITs（代碼以 AP 開頭），依代碼排序 */
export function parseFunds(lists: readonly Row[][]): FundDb[] {
    const byCode = new Map<string, string>();
    for (const row of lists.flat()) {
        const code = /^AP([0-9A-Z]{4,7})$/.exec(text(row.V2))?.[1];
        const name = text(row.V3);
        if (code && name && !byCode.has(code)) byCode.set(code, name);
    }
    return [...byCode].map(([代碼, 名稱]) => ({ 代碼, 名稱 })).sort((a, b) => byCodeDesc(a.代碼, b.代碼));
}

/** 單一個股的最新資料；四個請求都成功才會有值 */
export interface EsunStock {
    basic: EsunBasic | null;
    categories: Record<CategoryType, string[]>;
}

// ============================================================================
// 請求
// ============================================================================

/** 來源明確拒絕（防火牆阻擋頁、403、429）：重試只會讓封鎖更久，應立即停止整次更新 */
export class SourceBlocked extends UpdateAborted {
    override name = "SourceBlocked";
}

export interface RequestDeps {
    fetch: (url: string, init?: RequestInit) => Promise<Response>;
    /** 每次送出請求前（含重試）等待輪到自己 */
    pace?: () => Promise<void>;
    sleep: (ms: number) => Promise<void>;
    random?: () => number;
    onRetry?: () => void;
}

export interface RequestOptions {
    timeoutMs?: number;
    /** 每次重試前的等待時間；長度即重試次數 */
    backoffMs?: readonly number[];
}

/**
 * 限制送出請求的速率：任兩次請求至少間隔 intervalMs。
 * 📌 玉山的回應很快，只限制同時請求數仍會達到每秒數百次而被防火牆封鎖。
 */
export function createPacer(intervalMs: number, deps: { sleep: (ms: number) => Promise<void>; now: () => number }): () => Promise<void> {
    let nextAt = 0;
    return async () => {
        const now = deps.now();
        const at = Math.max(now, nextAt);
        nextAt = at + intervalMs;
        if (at > now) await deps.sleep(at - now);
    };
}

/**
 * 下載並解析 JSON；網路錯誤、逾時、HTTP 錯誤與格式錯誤（parse 拋錯）都會重試。
 * 被來源拒絕時拋出 SourceBlocked，不重試。
 */
export async function requestJson<T>(url: string, parse: (json: unknown) => T, deps: RequestDeps, options: RequestOptions = {}): Promise<T> {
    const { timeoutMs = 20_000, backoffMs = [2_000, 6_000] } = options;
    for (let attempt = 0; ; attempt++) {
        await deps.pace?.();
        try {
            const res = await deps.fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
            if (!res.ok) {
                await res.body?.cancel();
                if (res.status === 403 || res.status === 429) throw new SourceBlocked(`${new URL(url).hostname} 拒絕連線（HTTP ${res.status}）`);
                throw new Error(`HTTP ${res.status}`);
            }
            const body = await res.text();
            // 玉山的防火牆以 HTTP 200 回傳標題為「Block...」的 HTML
            if (/^\s*</.test(body) && /\bBlock\.\.\./.test(body)) throw new SourceBlocked(`${new URL(url).hostname} 的防火牆拒絕連線，請隔一段時間再試`);
            return parse(JSON.parse(body));
        } catch (error) {
            if (error instanceof SourceBlocked) throw error;
            const wait = backoffMs[attempt];
            if (wait === undefined) throw error;
            deps.onRetry?.();
            // 加入隨機時間，避免同時失敗的請求又同時重試
            await deps.sleep(wait * (1 + (deps.random ?? Math.random)() * 0.5));
        }
    }
}

/** 同時最多執行 limit 個；fn 拋錯時停止派發新的工作並往外拋 */
export async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    let stopped = false;
    const worker = async (): Promise<void> => {
        while (!stopped && next < items.length) {
            const item = items[next++] as T;
            try {
                await fn(item);
            } catch (error) {
                stopped = true;
                throw error;
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** 失敗比例是否超過上限 */
export const tooManyFailures = (failed: number, total: number): boolean => failed > total * LIMITS.failed;

// ============================================================================
// 合併
// ============================================================================

export interface UpdateReport {
    stocks: { before: number; after: number };
    categories: Array<{ label: string; before: number; after: number }>;
    funds: { before: number; after: number; kept: boolean };
    added: string[];
    removed: string[];
    renamed: string[];
    /** 下載失敗：沿用舊資料，或（新個股）這次先不加入 */
    failed: string[];
    /** 內容（不含 generatedAt）是否有變化 */
    changed: boolean;
}

export interface BuildInput {
    old: StockDatabase;
    /** 三份官方清單合併後的結果；不在其中的個股會被移除 */
    official: readonly OfficialStock[];
    /** 沒有對應項目代表下載失敗 */
    fetched: ReadonlyMap<string, EsunStock>;
    /** 下載失敗時為 null */
    funds: FundDb[] | null;
    now: Date;
    /** 只以官方清單更新個股、名稱、股本與基金；分類與其他欄位沿用舊資料，不使用 fetched */
    officialOnly?: boolean;
}

const label = (code: string, name: string): string => `${code} ${name}`;
const dropped = (before: number, after: number, ratio: number): boolean => after < before * (1 - ratio);

function basicInfoOf(stock: OfficialStock, basic: EsunBasic | null, old: StockBasicInfoDb | undefined): StockBasicInfoDb {
    // 鍵的順序與原有檔案相同
    return {
        股票代碼: stock.code,
        股票名稱: stock.name,
        // 玉山有這家公司但欄位空白時維持空白；官方清單此時多為「N/A」「從缺」等文字
        董事長: basic ? basic.chairman : old?.董事長 || stock.chairman,
        總經理: basic ? basic.president : old?.總經理 || stock.president,
        股本_億元: (basic ? basic.capital : old?.股本_億元) || stock.capital,
        營收: (basic ? basic.revenue : old?.營收) || "",
        上市日期: (basic ? basic.listedDate : old?.上市日期) || stock.listedDate,
        工廠: (basic ? basic.factory : old?.工廠) || "",
    };
}

/** 以官方清單為準重建資料庫；不檢查總數是否合理（見 assertPlausible） */
export function buildDatabase({ old, official, fetched, funds, now, officialOnly = false }: BuildInput): { db: StockDatabase; report: UpdateReport } {
    const oldBasic = new Map(old.basicInfo.map((s) => [s.股票代碼, s]));
    const oldCategories = new Map<string, StockCategoryDb[]>();
    for (const c of old.categories) {
        const list = oldCategories.get(c.股票代碼);
        if (list) list.push(c);
        else oldCategories.set(c.股票代碼, [c]);
    }

    const basicInfo: StockBasicInfoDb[] = [];
    const categories: StockCategoryDb[] = [];
    const added: string[] = [];
    const renamed: string[] = [];
    const failed: string[] = [];
    for (const stock of [...official].sort((a, b) => byCodeDesc(a.code, b.code))) {
        const { code, name } = stock;
        const previous = oldBasic.get(code);
        if (officialOnly) {
            if (!previous) added.push(label(code, name));
            else if (previous.股票名稱 !== name) renamed.push(`${code} ${previous.股票名稱} → ${name}`);
            basicInfo.push(basicInfoOf(stock, null, previous && { ...previous, 股本_億元: stock.capital || previous.股本_億元 }));
            categories.push(...(oldCategories.get(code) ?? []));
            continue;
        }
        const latest = fetched.get(code);
        if (!latest) {
            failed.push(label(code, name));
            if (previous) {
                basicInfo.push(previous);
                categories.push(...(oldCategories.get(code) ?? []));
            }
            continue;
        }
        if (!previous) added.push(label(code, name));
        else if (previous.股票名稱 !== name) renamed.push(`${code} ${previous.股票名稱} → ${name}`);
        basicInfo.push(basicInfoOf(stock, latest.basic, previous));
        for (const type of CATEGORY_ORDER) for (const c of latest.categories[type]) categories.push({ 股票代碼: code, 分類名稱: c, 分類類型: type });
    }

    const officialCodes = new Set(official.map((s) => s.code));
    const removed = old.basicInfo.filter((s) => !officialCodes.has(s.股票代碼)).map((s) => label(s.股票代碼, s.股票名稱));

    // 基金只供搜尋：清單失敗或明顯不完整時沿用舊清單即可，不必放棄整次更新
    const oldFunds = old.funds ?? [];
    const kept = !funds || dropped(oldFunds.length, funds.length, LIMITS.fundDrop);
    const nextFunds = kept ? oldFunds : funds;

    const categoriesAt = officialOnly ? old.categoriesAt : now.toISOString();
    const db: StockDatabase = { generatedAt: now.toISOString(), ...(categoriesAt ? { categoriesAt } : {}), basicInfo, categories, funds: nextFunds };
    const count = (list: StockCategoryDb[], type: CategoryType): number => list.filter((c) => c.分類類型 === type).length;
    const content = (d: StockDatabase): string => JSON.stringify([d.basicInfo, d.categories, d.funds ?? []]);
    return {
        db,
        report: {
            stocks: { before: old.basicInfo.length, after: basicInfo.length },
            categories: [
                { label: "分類合計", before: old.categories.length, after: categories.length },
                ...CATEGORY_ORDER.map((type) => ({ label: type, before: count(old.categories, type), after: count(categories, type) })),
            ],
            funds: { before: oldFunds.length, after: nextFunds.length, kept },
            added,
            removed,
            renamed,
            failed,
            changed: content(old) !== content(db),
        },
    };
}

/** 結果與原檔案相差過大時拋出 UpdateAborted（通常代表資料來源異常，而不是真的大量下市） */
export function assertPlausible(report: UpdateReport, total: number, { officialOnly = false }: { officialOnly?: boolean } = {}): void {
    const problems: string[] = [];
    if (tooManyFailures(report.failed.length, total)) problems.push(`${report.failed.length}/${total} 檔下載失敗`);
    if (dropped(report.stocks.before, report.stocks.after, LIMITS.stockDrop)) problems.push(`個股由 ${report.stocks.before} 減為 ${report.stocks.after}`);
    for (const c of report.categories) if (dropped(c.before, c.after, LIMITS.categoryDrop)) problems.push(`${c.label}由 ${c.before} 減為 ${c.after}`);
    if (officialOnly && report.removed.length > LIMITS.officialOnlyRemoved) problems.push(`有 ${report.removed.length} 檔不在官方清單中（單次上限 ${LIMITS.officialOnlyRemoved} 檔），清單可能不完整`);
    if (problems.length > 0) throw new UpdateAborted(problems.join("；"));
}

// ============================================================================
// 輸出
// ============================================================================

/** 與原有檔案相同的格式：兩格縮排、結尾沒有換行 */
export function serialize(db: StockDatabase, eol: "\n" | "\r\n" = "\n"): string {
    const json = JSON.stringify(db, null, 2);
    return eol === "\n" ? json : json.replace(/\n/g, eol);
}

/** 名稱可能含有 *，在 Markdown 中需要跳脫 */
const escapeMarkdown = (value: string): string => value.replace(/[\\`*_|<>[\]]/g, "\\$&");

/** 更新摘要（Markdown，同時用於終端機與 GitHub Actions） */
export function renderSummary(report: UpdateReport, notes: readonly string[] = []): string {
    const lines = ["| 項目 | 更新前 | 更新後 |", "| --- | ---: | ---: |"];
    const rows = [{ label: "個股", ...report.stocks }, ...report.categories, { label: "ETF 等基金", ...report.funds }];
    for (const r of rows) lines.push(`| ${r.label} | ${r.before} | ${r.after} |`);
    lines.push("");
    const list = (title: string, items: readonly string[]): void => {
        if (items.length === 0) return;
        const shown = items.slice(0, 40).map(escapeMarkdown).join("、");
        lines.push(`- ${title}（${items.length}）：${shown}${items.length > 40 ? " …" : ""}`);
    };
    list("新增", report.added);
    list("移除", report.removed);
    list("更名", report.renamed);
    list("下載失敗，沿用舊資料", report.failed);
    if (report.funds.kept) lines.push("- ⚠️ 基金清單無法取得或明顯不完整，沿用舊清單");
    if (!report.changed) lines.push("- 內容沒有變化，只更新檢查時間");
    for (const note of notes) lines.push(`- ${note}`);
    return lines.join("\n");
}
