/**
 * 資訊卡（InfoCard）測試環境：以假的 CardDeps 控制每個資料集的回應時機，
 * 資料一律由 tests/fixtures 的真實 API 回應經 src/core 解析器產生。
 */
import assert from "node:assert/strict";
import { buildDatasets, majorPeriod } from "./datasets";
import { flush, setupFuglePage } from "./dom";
import type { DomEnv } from "./dom";
import { InfoCard } from "../../src/content/card";
import type { CardDeps } from "../../src/content/card";
import type { DatasetResponse } from "../../src/content/api";
import type { StockContext } from "../../src/content/page";
import { SECTIONS } from "../../src/content/sections";
import { DATASET_NAMES } from "../../src/shared/messages";
import type { DatasetMap, DatasetName, Meta } from "../../src/shared/messages";
import { defaultSettings } from "../../src/shared/settings";
import type { CategoryType, RelatedGroups, UiSettings } from "../../src/shared/types";

// ============================================================================
// 真實資料（fixtures → src/core 解析器）
// ============================================================================

/** 2026-11-05 13:00 台北時間 */
export const NOW = new Date("2026-11-05T05:00:00Z");
export const PRICE = 2260; // fugle-stock-page.html 上的現價

export const DATA_2330: DatasetMap = buildDatasets();

/** 另一檔股票（用來驗證切換股票時不會混用資料） */
export const DATA_2454: DatasetMap = {
    ...DATA_2330,
    basic: DATA_2330.basic ? { ...DATA_2330.basic, shortName: "聯發科", fullName: "聯發科技股份有限公司", listedDate: "2001/07/23" } : null,
    // 以主 5 的真實占比（-17.84%）作為 2454 的主 1，與 2330 的 -21.73% 區分
    major: { periods: [{ ...majorPeriod("major5-2330.json", 5), days: 1 }, null, null, null, null], failedDays: [] },
};

export const RELATED: RelatedGroups = {
    產業: [{ type: "產業", name: "晶圓代工", total: 4, stocks: [{ code: "2303", name: "聯電", capital: 1253 }, { code: "5347", name: "世界", capital: 189 }] }],
    集團: [],
    概念: [],
};
export const EMPTY_RELATED: RelatedGroups = { 產業: [], 集團: [], 概念: [] };

export const CTX_2330: StockContext = { stockId: "2330", name: "台積電", market: "上市" };
export const CTX_2454: StockContext = { stockId: "2454", name: "聯發科", market: "上市" };

export const SECTION_IDS = SECTIONS.map((s) => s.id);

const pad = (n: number): string => String(n).padStart(2, "0");
/** 卡片狀態列使用台北時間 HH:MM:SS */
export const hms = (ms: number): string => {
    // 台北沒有日光節約時間，固定 UTC+8
    const d = new Date(ms + 8 * 3_600_000);
    return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
};
export const meta = (ageMs = 5_000, stale = false): Meta => ({ fetchedAt: NOW.getTime() - ageMs, stale });

// ============================================================================
// 測試替身
// ============================================================================

/** 使用者資料（自選、筆記）替身 */
export interface FakeUser {
    watchlist: string[];
    notes: Map<string, string>;
    saves: Array<[string, string]>;
    watchError: Error | null;
    saveError: Error | null;
}

/** 展開所有區塊（含預設收合、展開才載入的區塊），讓一次載入涵蓋全部資料集 */
export const ALL_OPEN = Object.fromEntries(SECTIONS.map((s) => [s.id, true]));

export interface FetchCall {
    name: DatasetName;
    stockId: string;
    force: boolean;
    freshAfter?: number;
    settled: boolean;
    resolve(value: { data: unknown; meta: Meta }): void;
    reject(error: unknown): void;
}

export interface Harness {
    env: DomEnv;
    doc: Document;
    card: InfoCard;
    settings: UiSettings;
    user: FakeUser;
    calls: FetchCall[];
    /** 頁面股價（deps.readPrice 回傳值） */
    price: { value: number | null };
    /** deps.now 的時間（毫秒） */
    clock: { ms: number };
    log: {
        setSection: Array<[string, boolean]>;
        patches: Array<Partial<UiSettings>>;
        navigate: string[];
        categories: Array<[CategoryType, string]>;
        related: Array<{ stockId: string; limit: number }>;
        compare: string[];
        popout: number;
        contextLost: number;
        noteLost: Array<[string, string]>;
        changed: number;
    };
    el(): HTMLElement;
    section(id: string): HTMLElement;
    state(id: string): string | undefined;
    status(): HTMLElement;
    summary(): Array<[string, string, string]>;
    pending(name: DatasetName, stockId?: string): FetchCall[];
    resolve<K extends DatasetName>(name: K, opts?: { data?: DatasetMap[K]; meta?: Meta; stockId?: string }): Promise<void>;
    reject(name: DatasetName, error: unknown, stockId?: string): Promise<void>;
    resolveAll(opts?: { data?: DatasetMap; meta?: (name: DatasetName) => Meta; stockId?: string; except?: DatasetName[] }): Promise<void>;
    click(selector: string, init?: MouseEventInit): MouseEvent;
}

let current: Harness | null = null;

export function setup(options: { settings?: Partial<UiSettings>; related?: RelatedGroups; price?: number | null } = {}): Harness {
    const env = setupFuglePage();
    const settings: UiSettings = { ...defaultSettings(), sections: { ...ALL_OPEN }, ...options.settings };
    const user: FakeUser = { watchlist: [], notes: new Map(), saves: [], watchError: null, saveError: null };
    const calls: FetchCall[] = [];
    const log: Harness["log"] = { setSection: [], patches: [], navigate: [], categories: [], related: [], compare: [], popout: 0, contextLost: 0, noteLost: [], changed: 0 };
    const price = { value: options.price === undefined ? PRICE : options.price };
    const clock = { ms: NOW.getTime() };
    let card: InfoCard | null = null;

    const deps: CardDeps = {
        getSettings: () => settings,
        updateSettings: (patch) => {
            log.patches.push(patch);
            Object.assign(settings, patch);
            card?.applySettings(settings);
        },
        setSection: (id, open) => {
            log.setSection.push([id, open]);
            settings.sections = { ...settings.sections, [id]: open };
        },
        fetchDataset: <K extends DatasetName>(name: K, stockId: string, force: boolean, freshAfter?: number) =>
            new Promise<DatasetResponse<K>>((resolve, reject) => {
                calls.push({ name, stockId, force, freshAfter, settled: false, resolve: resolve as FetchCall["resolve"], reject });
            }),
        fetchRelated: async (stockId, _extra, limit) => {
            log.related.push({ stockId, limit });
            return options.related ?? EMPTY_RELATED;
        },
        user: {
            loadWatchlist: async () => user.watchlist.map((code) => ({ code, name: code })),
            setWatched: async (stock, watched) => {
                if (user.watchError) throw user.watchError;
                user.watchlist = watched ? [...user.watchlist, stock.code] : user.watchlist.filter((c) => c !== stock.code);
                return watched;
            },
            loadNote: async (code) => user.notes.get(code) ?? "",
            saveNote: async (code, text) => {
                user.saves.push([code, text]);
                if (user.saveError) throw user.saveError;
                user.notes.set(code, text);
            },
        },
        readPrice: () => price.value,
        navigate: (code) => log.navigate.push(code),
        openCategory: (type, name) => log.categories.push([type, name]),
        openCompare: (stockId) => log.compare.push(stockId),
        popout: () => log.popout++,
        changed: () => log.changed++,
        contextLost: () => log.contextLost++,
        noteLost: (code, text) => void log.noteLost.push([code, text]),
        now: () => new Date(clock.ms),
    };
    card = new InfoCard(deps);
    const theCard = card;

    const el = (): HTMLElement => {
        const e = theCard.element;
        assert.ok(e, "card element should exist");
        return e;
    };
    const section = (id: string): HTMLElement => {
        const s = el().querySelector<HTMLElement>(`.fi-section[data-section="${id}"]`);
        assert.ok(s, `section ${id} should exist`);
        return s;
    };
    const pending = (name: DatasetName, stockId?: string): FetchCall[] => calls.filter((c) => !c.settled && c.name === name && (stockId === undefined || c.stockId === stockId));

    const h: Harness = {
        env,
        doc: env.document,
        card: theCard,
        settings,
        user,
        calls,
        price,
        clock,
        log,
        el,
        section,
        state: (id) => section(id).dataset.state,
        status: () => {
            const s = el().querySelector<HTMLElement>("[data-role='status']");
            assert.ok(s);
            return s;
        },
        summary: () =>
            [...el().querySelectorAll<HTMLElement>(".fi-summary__item")].map((b) => {
                const value = b.querySelector<HTMLElement>(".fi-summary__value");
                const tone = [...(value?.classList ?? [])].find((c) => /^fi-(up|down|flat)$/.test(c)) ?? "";
                return [b.querySelector(".fi-summary__label")?.textContent ?? "", value?.textContent ?? "", tone];
            }),
        pending,
        async resolve(name, opts = {}) {
            const list = pending(name, opts.stockId);
            assert.ok(list.length > 0, `no pending fetch for ${name}`);
            const source = opts.stockId === "2454" ? DATA_2454 : DATA_2330;
            for (const c of list) {
                c.settled = true;
                c.resolve({ data: opts.data !== undefined ? opts.data : source[name], meta: opts.meta ?? meta() });
            }
            await flush();
        },
        async reject(name, error, stockId) {
            const list = pending(name, stockId);
            assert.ok(list.length > 0, `no pending fetch for ${name}`);
            for (const c of list) {
                c.settled = true;
                c.reject(error);
            }
            await flush();
        },
        async resolveAll(opts = {}) {
            for (const name of DATASET_NAMES) {
                if (opts.except?.includes(name)) continue;
                for (const c of pending(name, opts.stockId)) {
                    const source = opts.data ?? (c.stockId === "2454" ? DATA_2454 : DATA_2330);
                    c.settled = true;
                    c.resolve({ data: source[name], meta: opts.meta ? opts.meta(name) : meta() });
                }
            }
            await flush();
        },
        click(selector, init = {}) {
            const target = el().querySelector<HTMLElement>(selector);
            assert.ok(target, `element ${selector} should exist`);
            const event = new env.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
            target.dispatchEvent(event);
            return event;
        },
    };
    current = h;
    return h;
}

/** 移除卡片並還原 DOM；每個測試結束時呼叫 */
export function cleanup(): void {
    if (!current) return;
    try {
        current.card.remove();
    } finally {
        current.env.cleanup();
        current = null;
    }
}

export const isClean = (): boolean => current === null;
