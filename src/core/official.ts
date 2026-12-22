/**
 * ============================================================================
 * 🏛️ 官方公開資料解析（證交所、櫃買中心、集保結算所）
 * ============================================================================
 *
 * 皆為純函式。全市場資料先依證券代號建立索引，再取出單一個股；
 * 📌 一律以「代號完全相同」比對：權證、可轉債的代號常以股票代號開頭（6274 與 62746）。
 * 📌 有資料列卻全部無法解析時拋出 PayloadError，不可當成「沒有處置 / 公告」。
 */

import type { Announcement, DisposalInfo, HoldersWeek } from "../shared/types";
import { pad2, toNumber } from "../utils/format";
import { PayloadError } from "./esun";
import { roundTo } from "./finmind";

type Row = Record<string, unknown>;

/** 官方資料把 Big5 以外的字寫成 &#24198; 這類數字實體；還原成文字（輸出時仍會跳脫）。無效的字碼與控制字元保留原文 */
const decodeEntities = (value: string): string =>
    value.replace(/&#(?:(\d{1,7})|x([0-9a-f]{1,6}));/gi, (raw, dec?: string, hex?: string) => {
        const code = dec ? Number(dec) : parseInt(hex ?? "", 16);
        return code < 0x20 || (code >= 0x7f && code < 0xa0) || (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff ? raw : String.fromCodePoint(code);
    });

const text = (value: unknown): string => (typeof value === "string" || typeof value === "number" ? decodeEntities(String(value)).trim() : "");

// ============================================================================
// 民國日期
// ============================================================================

/**
 * 民國日期轉 YYYY-MM-DD；不存在的日期回傳 null。
 * 支援 "115/12/18"、"115.12.18"、"115年12月18日" 與 "1151218"。
 */
export function parseRocDate(value: unknown): string | null {
    const s = text(value);
    const m = /^(\d{2,3})[/.\-年](\d{1,2})[/.\-月](\d{1,2})日?$/.exec(s) ?? /^(\d{2,3})(\d{2})(\d{2})$/.exec(s);
    if (!m) return null;
    const [year, month, day] = [Number(m[1]) + 1911, Number(m[2]), Number(m[3])];
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
    return `${year}-${pad2(month)}-${pad2(day)}`;
}

/** 民國日期區間："115/12/18～115/12/24" 或 "1151223~1151230" */
export function parseRocRange(value: unknown): { start: string; end: string } | null {
    const parts = text(value).split(/[～~〜]/);
    const start = parseRocDate(parts[0]);
    const end = parseRocDate(parts[1]);
    return parts.length === 2 && start && end && start <= end ? { start, end } : null;
}

// ============================================================================
// 共用：資料列與索引
// ============================================================================

/** 證交所 rwd 格式（fields + data 二維陣列）轉為物件列 */
function twseRows(json: unknown, required: readonly string[]): Row[] {
    const j = (typeof json === "object" && json !== null ? json : {}) as { stat?: unknown; fields?: unknown; data?: unknown };
    if (j.stat !== "OK") {
        // 查無資料時 stat 可能是說明文字
        if (/沒有符合/.test(text(j.stat))) return [];
        throw new PayloadError("證交所回應狀態異常");
    }
    if (!Array.isArray(j.data)) throw new PayloadError("證交所回應缺少 data 陣列");
    if (j.data.length === 0) return [];
    const fields = Array.isArray(j.fields) ? j.fields.map(text) : [];
    if (required.some((f) => !fields.includes(f))) throw new PayloadError("證交所回應缺少必要欄位");
    return j.data.filter(Array.isArray).map((cells: unknown[]) => Object.fromEntries(fields.map((f, i) => [f, cells[i]])));
}

/** 開放資料格式（物件陣列）；部分欄位名稱尾端帶空白（「主旨 」），一律去除 */
function openDataRows(json: unknown): Row[] {
    if (!Array.isArray(json)) throw new PayloadError("開放資料回應不是陣列");
    return json.filter((r): r is Row => typeof r === "object" && r !== null && !Array.isArray(r)).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.trim(), v])));
}

/** 將資料列轉換後依證券代號分組；轉換結果為 null 的列略過 */
function indexByCode<T>(rows: readonly Row[], convert: (row: Row) => { code: string; item: T } | null): Map<string, T[]> {
    const index = new Map<string, T[]>();
    for (const row of rows) {
        const r = convert(row);
        if (!r || !r.code) continue;
        const list = index.get(r.code);
        if (list) list.push(r.item);
        else index.set(r.code, [r.item]);
    }
    if (rows.length > 0 && index.size === 0) throw new PayloadError("官方資料欄位格式不符");
    return index;
}

// ============================================================================
// 處置股票
// ============================================================================

export type DisposalIndex = Map<string, DisposalInfo[]>;

/** 由公告內文取出撮合頻率，例如「約每二分鐘撮合一次」 */
const matchingInterval = (content: string): string => /約每[^，。；()（）]{1,10}?撮合一次/.exec(content)?.[0] ?? "";

/** 證交所處置公告 */
export function parseTwseDisposals(json: unknown): DisposalIndex {
    return indexByCode(twseRows(json, ["證券代號", "處置起迄時間"]), (r) => {
        const range = parseRocRange(r["處置起迄時間"]);
        if (!range) return null;
        const interval = matchingInterval(text(r["處置內容"]));
        const level = text(r["處置措施"]);
        return { code: text(r["證券代號"]), item: { ...range, reason: text(r["處置條件"]), measure: level && interval ? `${level}（${interval}）` : level || interval } };
    });
}

/** 櫃買中心處置公告（tpex_disposal_information） */
export function parseTpexDisposals(json: unknown): DisposalIndex {
    return indexByCode(openDataRows(json), (r) => {
        const range = parseRocRange(r.DispositionPeriod);
        return range ? { code: text(r.SecuritiesCompanyCode), item: { ...range, reason: text(r.DispositionReasons), measure: matchingInterval(text(r.DisposalCondition)) } } : null;
    });
}

/**
 * 選出要顯示的處置：已結束者排除；優先顯示生效中的，沒有才顯示最近即將開始的。
 * 同時有多筆生效中（處置期間重疊）時，取結束日最晚的一筆。
 * @param today 台北日期 YYYY-MM-DD
 */
export function pickDisposal(items: readonly DisposalInfo[], today: string): DisposalInfo | null {
    const open = items.filter((d) => d.end >= today);
    const active = open.filter((d) => d.start <= today).sort((a, b) => b.end.localeCompare(a.end));
    const upcoming = open.filter((d) => d.start > today).sort((a, b) => a.start.localeCompare(b.start));
    return active[0] ?? upcoming[0] ?? null;
}

// ============================================================================
// 注意股票
// ============================================================================

/** 最近一個公告日的注意股票（證券代號 → 公告日與原因） */
export type AttentionIndex = Map<string, { date: string; reason: string }>;

/** 只保留全市場清單中最新一個公告日的資料；較早的注意公告不代表目前狀態 */
function latestAttention(rows: readonly Row[], fields: { code: string; date: string; reason: string }): AttentionIndex {
    const index = indexByCode(rows, (r) => {
        const date = parseRocDate(r[fields.date]);
        return date ? { code: text(r[fields.code]), item: { date, reason: text(r[fields.reason]) } } : null;
    });
    let latest = "";
    for (const items of index.values()) for (const i of items) if (i.date > latest) latest = i.date;
    const out: AttentionIndex = new Map();
    for (const [code, items] of index) {
        const hit = items.find((i) => i.date === latest);
        if (hit) out.set(code, hit);
    }
    return out;
}

/** 證交所注意股票（查詢必須帶日期區間，否則回傳空清單） */
export const parseTwseAttention = (json: unknown): AttentionIndex => latestAttention(twseRows(json, ["證券代號", "日期"]), { code: "證券代號", date: "日期", reason: "注意交易資訊" });

/** 櫃買中心注意股票（tpex_trading_warning_information，含最近兩個交易日） */
export const parseTpexAttention = (json: unknown): AttentionIndex => latestAttention(openDataRows(json), { code: "SecuritiesCompanyCode", date: "Date", reason: "TradingInformation" });

// ============================================================================
// 重大訊息
// ============================================================================

export type AnnouncementIndex = Map<string, Announcement[]>;

/** 來源在固定字數處硬換行：中文直接接回，英數字之間補一個空白 */
function joinWrapped(value: string): string {
    return value.replace(/\s*[\r\n]+\s*/g, (match, offset: number, whole: string) => (/[\w,.]/.test(whole[offset - 1] ?? "") && /\w/.test(whole[offset + match.length] ?? "") ? " " : "")).trim();
}

/** 時間 "65008" → "06:50"（來源省略開頭的 0） */
function clock(value: unknown): string {
    const s = text(value);
    if (!/^\d{1,6}$/.test(s)) return "";
    const padded = s.padStart(6, "0");
    return `${padded.slice(0, 2)}:${padded.slice(2, 4)}`;
}

/** 上市（t187ap04_L）與上櫃（mopsfin_t187ap04_O）重大訊息；兩者只有代號的欄位名稱不同。新到舊排序 */
export function parseAnnouncements(json: unknown): AnnouncementIndex {
    const index = indexByCode(openDataRows(json), (r) => {
        const date = parseRocDate(r["發言日期"]);
        const subject = joinWrapped(text(r["主旨"]));
        if (!date || !subject) return null;
        const detail = text(r["說明"]).replace(/\r\n?/g, "\n");
        return { code: text(r["公司代號"]) || text(r.SecuritiesCompanyCode), item: { date, time: clock(r["發言時間"]), subject, detail } };
    });
    for (const list of index.values()) list.sort((a, b) => `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`));
    return index;
}

// ============================================================================
// 集保股權分散（TDCC 開放資料 1-5）
// ============================================================================

/**
 * 持股分級（股）：1 = 1～999、2 = 1,000～5,000、3 = 5,001～10,000、4 = ～15,000、5 = ～20,000、
 * 6 = ～30,000、7 = ～40,000、8 = 40,001～50,000、9 = ～100,000、10 = ～200,000、11 = 200,001～400,000、
 * 12 = 400,001～600,000、13 = ～800,000、14 = ～1,000,000、15 = 1,000,001 以上、
 * 16 = 差異數調整、17 = 合計。
 * 📌 界線已用 2026-12-18 全市場資料核對：各級「股數 ÷ 人數」全部落在上述範圍內。
 */
const RETAIL_MAX_LEVEL = 8;
const OVER_400_MIN_LEVEL = 12;
const OVER_1000_LEVEL = 15;
const TOTAL_LEVEL = 17;

export interface HoldersAggregate {
    /** YYYY-MM-DD */
    date: string;
    stocks: Map<string, Omit<HoldersWeek, "date">>;
}

/**
 * 彙整全市場 CSV（約 7 萬列）為每檔一筆。
 * 比率以第 17 級（集保庫存合計）為分母，與官方「占集保庫存數比例」相同（官方捨去第三位小數，可能相差 0.01）；人數只加總第 1～15 級。
 */
export function aggregateHolders(csv: string): HoldersAggregate {
    const lines = csv.replace(/^\uFEFF/, "").split(/\r?\n/);
    if (!/證券代號,持股分級,人數,股數/.test(lines[0] ?? "")) throw new PayloadError("集保資料欄位不符");

    interface Sums {
        holders: number;
        over1000Count: number;
        over1000: number;
        over400: number;
        retail: number;
        total: number;
    }
    const sums = new Map<string, Sums>();
    let date = "";
    for (const line of lines.slice(1)) {
        const cells = line.split(",");
        const code = (cells[1] ?? "").trim();
        const level = toNumber(cells[2]);
        const people = toNumber(cells[3]);
        const shares = toNumber(cells[4]);
        if (!code || level === null || people === null || shares === null) continue;
        date ||= (cells[0] ?? "").trim();
        let s = sums.get(code);
        if (!s) sums.set(code, (s = { holders: 0, over1000Count: 0, over1000: 0, over400: 0, retail: 0, total: 0 }));
        if (level === TOTAL_LEVEL) s.total = shares;
        if (level < 1 || level > OVER_1000_LEVEL) continue;
        s.holders += people;
        if (level <= RETAIL_MAX_LEVEL) s.retail += shares;
        if (level >= OVER_400_MIN_LEVEL) s.over400 += shares;
        if (level === OVER_1000_LEVEL) {
            s.over1000 += shares;
            s.over1000Count += people;
        }
    }
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(date);
    if (!m) throw new PayloadError("集保資料日期不符");

    const stocks: HoldersAggregate["stocks"] = new Map();
    for (const [code, s] of sums) {
        // 沒有合計列代表內容被截斷或該檔無庫存，不可用部分級距推算
        if (s.total <= 0) continue;
        const pct = (shares: number): number => roundTo((shares / s.total) * 100, 2);
        stocks.set(code, { holders: s.holders, over1000Count: s.over1000Count, over1000Pct: pct(s.over1000), over400Pct: pct(s.over400), retailPct: pct(s.retail) });
    }
    if (stocks.size === 0) throw new PayloadError("集保資料沒有可用的內容");
    return { date: `${m[1]}-${m[2]}-${m[3]}`, stocks };
}
