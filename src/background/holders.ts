/**
 * ============================================================================
 * 👥 集保股權分散服務（background）
 * ============================================================================
 *
 * 來源每週只提供最新一份全市場 CSV（約 2.4 MB），沒有歷史：
 * - 只保存彙整後的結果（每週約 150 KB），逐週累積、最多 26 週
 * - 使用獨立的 Cache Storage 名稱：歷史無法重新下載，因此「清除資料快取」不會清除它
 * - 一份資料涵蓋全部個股，同時查詢多檔也只下載一次
 * - 下一份資料公布之前不重新下載（包含使用者按重新整理）
 */

import type { HoldersSummary, HoldersWeek } from "../shared/types";
import type { Meta } from "../shared/messages";
import { API } from "../shared/constants";
import { aggregateHolders } from "../core/official";
import type { HoldersAggregate } from "../core/official";
import { settleWithin } from "../utils/timing";
import { HttpError, TimeoutError } from "./cache";
import type { CacheDeps, LoadOptions } from "./cache";

export const HOLDERS_CACHE_NAME = "fugle-integrator-holders";
export const HOLDERS_MAX_WEEKS = 26;
/** 檔案較大且未壓縮，逾時需比一般請求長 */
export const HOLDERS_TIMEOUT_MS = 60_000;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** 應有新資料但來源尚未更新時，隔多久再確認 */
const RECHECK_MS = 6 * HOUR;
/** 使用者主動重新整理、或上次下載失敗時的最短間隔 */
const RETRY_MS = 10 * 60 * 1000;
/** 讀取本機歷史的時間上限 */
const PERSIST_TIMEOUT_MS = 3_000;

const KEY_PREFIX = "https://opendata.tdcc.com.tw/fi-holders/";
const META_KEY = `${KEY_PREFIX}checked`;
const AT_HEADER = "x-fi-fetched-at";

export interface HoldersDeps extends CacheDeps {
    timeoutMs?: number;
    persistTimeoutMs?: number;
}

/**
 * 下一份資料最早可能出現的時間：資料為每週最後一個營業日，
 * 下一份最晚是下週五，因此下週六（台北 00:00）起才需要再下載。
 */
export function nextHoldersDue(date: string): number {
    const day = Date.parse(`${date}T00:00:00Z`);
    const weekday = new Date(day).getUTCDay();
    const friday = day + (5 - weekday) * DAY;
    return friday + 8 * DAY - 8 * HOUR;
}

/** 每檔一行的精簡文字；查詢時只需搜尋字串，不必解析整份資料 */
function serialize(aggregate: HoldersAggregate): string {
    let out = "\n";
    for (const [code, s] of aggregate.stocks) out += `${code},${s.holders},${s.over1000Count},${s.over1000Pct},${s.over400Pct},${s.retailPct}\n`;
    return out;
}

function findWeek(date: string, body: string, stockId: string): HoldersWeek | null {
    const needle = `\n${stockId},`;
    const start = body.indexOf(needle);
    if (start < 0) return null;
    const values = body.slice(start + needle.length, body.indexOf("\n", start + 1)).split(",").map(Number);
    if (values.length !== 5 || values.some((v) => !Number.isFinite(v))) return null;
    const [holders, over1000Count, over1000Pct, over400Pct, retailPct] = values as [number, number, number, number, number];
    return { date, holders, over1000Count, over1000Pct, over400Pct, retailPct };
}

export class HoldersService {
    /** 資料日期 → 精簡文字 */
    private readonly weeks = new Map<string, string>();
    private loaded = false;
    private loading: Promise<void> | null = null;
    private downloading: Promise<void> | null = null;
    /** 上次成功確認來源的時間 */
    private checkedAt = 0;
    private failure: { at: number; error: unknown } | null = null;

    constructor(private readonly deps: HoldersDeps) {}

    async get(stockId: string, options: LoadOptions = {}): Promise<{ data: HoldersSummary | null; meta: Meta }> {
        await this.ensureLoaded();
        if (this.downloading || this.shouldDownload(options)) {
            try {
                await this.download();
            } catch (error) {
                // 有歷史資料時仍可顯示，另以 stale 標示未能更新
                if (this.weeks.size === 0) throw error;
            }
        } else if (this.weeks.size === 0 && this.failure) {
            throw this.failure.error;
        }
        const weeks = this.dates()
            .map((date) => findWeek(date, this.weeks.get(date) ?? "", stockId))
            .filter((w): w is HoldersWeek => w !== null);
        // 沒有失敗時，手上的就是來源目前最新的一份：以現在為準，否則整張卡片會被標示成好幾天前的快取。
        // 資料日期由畫面上的週次標示。
        const now = this.deps.now();
        const meta: Meta = this.failure ? { fetchedAt: this.checkedAt || now, stale: true } : { fetchedAt: now, stale: false };
        return { data: weeks.length > 0 ? { weeks } : null, meta };
    }

    private dates(): string[] {
        return [...this.weeks.keys()].sort();
    }

    private shouldDownload({ force, freshAfter }: LoadOptions): boolean {
        const now = this.deps.now();
        if (this.failure && now - this.failure.at < RETRY_MS && !(force && this.failure.at < (freshAfter ?? now))) return false;
        const latest = this.dates().at(-1);
        if (!latest) return true;
        if (now < nextHoldersDue(latest)) return false;
        return now - this.checkedAt >= (force ? RETRY_MS : RECHECK_MS);
    }

    private download(): Promise<void> {
        this.downloading ??= this.fetchLatest()
            .then(
                () => {
                    this.failure = null;
                },
                (error: unknown) => {
                    this.failure = { at: this.deps.now(), error };
                    throw error;
                }
            )
            .finally(() => {
                this.downloading = null;
            });
        return this.downloading;
    }

    private async fetchLatest(): Promise<void> {
        const aggregate = aggregateHolders(await this.fetchText());
        const body = serialize(aggregate);
        this.weeks.set(aggregate.date, body);
        this.checkedAt = this.deps.now();
        const expired = this.dates().slice(0, -HOLDERS_MAX_WEEKS);
        for (const date of expired) this.weeks.delete(date);
        // 必須等寫入完成：Service Worker 可能在回應後就停止，歷史遺失便無法補回
        await settleWithin(this.persist(aggregate.date, body), this.persistLimit());
    }

    private async fetchText(): Promise<string> {
        const controller = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, this.deps.timeoutMs ?? HOLDERS_TIMEOUT_MS);
        try {
            const res = await this.deps.fetch(API.tdccHolders, { credentials: "omit", signal: controller.signal, cache: "no-cache" });
            if (res.redirected && new URL(res.url).origin !== new URL(API.tdccHolders).origin) throw new Error("不允許的重新導向");
            if (!res.ok) throw new HttpError(res.status, new URL(API.tdccHolders).hostname);
            return await res.text();
        } catch (error) {
            if (timedOut) throw new TimeoutError();
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }

    // ------------------------------------------------------------------------

    private persistLimit(): number {
        return this.deps.persistTimeoutMs ?? PERSIST_TIMEOUT_MS;
    }

    /** 讀取本機歷史；逾時或失敗時不記為已載入，下次查詢會再試（不會覆蓋已保存的週次） */
    private ensureLoaded(): Promise<void> {
        if (this.loaded || !this.deps.caches) return Promise.resolve();
        this.loading ??= settleWithin(this.readAll(this.deps.caches), this.persistLimit())
            .then((ok) => {
                this.loaded = ok === true;
            })
            .finally(() => {
                this.loading = null;
            });
        return this.loading;
    }

    private async readAll(storage: CacheStorage): Promise<true> {
        const store = await storage.open(HOLDERS_CACHE_NAME);
        for (const request of await store.keys()) {
            const res = await store.match(request);
            if (!res) continue;
            if (request.url === META_KEY) {
                this.checkedAt = Math.max(this.checkedAt, Number(res.headers.get(AT_HEADER)) || 0);
                continue;
            }
            const date = request.url.slice(KEY_PREFIX.length);
            if (/^\d{4}-\d{2}-\d{2}$/.test(date) && !this.weeks.has(date)) this.weeks.set(date, await res.text());
        }
        return true;
    }

    private async persist(date: string, body: string): Promise<void> {
        if (!this.deps.caches) return;
        const store = await this.deps.caches.open(HOLDERS_CACHE_NAME);
        const headers = { "content-type": "text/plain; charset=utf-8", [AT_HEADER]: String(this.checkedAt) };
        await store.put(KEY_PREFIX + date, new Response(body, { headers }));
        await store.put(META_KEY, new Response("", { headers }));
        // 依實際保存的內容清理（記憶體可能因讀取逾時而不完整）
        const dates = (await store.keys()).map((r) => r.url.slice(KEY_PREFIX.length)).filter((d) => /^\d{4}-/.test(d)).sort();
        for (const old of dates.slice(0, -HOLDERS_MAX_WEEKS)) await store.delete(KEY_PREFIX + old);
    }
}
