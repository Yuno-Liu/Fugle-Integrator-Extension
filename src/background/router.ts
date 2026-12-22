/**
 * ============================================================================
 * 🔀 訊息路由（background）
 * ============================================================================
 */

import type { Request, ResponseMap } from "../shared/messages";
import { LIMITS } from "../shared/constants";
import type { JsonCache } from "./cache";
import type { DatasetService } from "./datasets";
import type { StockDbService } from "./stockdb";

export interface RouterServices {
    datasets: DatasetService;
    stockDb: StockDbService;
    cache: JsonCache;
    /** 已儲存的 FinMind Token 是否有效；無法判斷時拋出錯誤 */
    checkToken: () => Promise<boolean>;
    openOptions: () => Promise<void>;
    version: string;
}

/** 處理已驗證的請求，回傳對應資料（錯誤以拋出方式回報） */
export async function route(req: Request, services: RouterServices): Promise<ResponseMap[Request["type"]]> {
    switch (req.type) {
        case "dataset":
            return services.datasets.get(req.name, req.stockId, { force: req.force === true, ...(req.freshAfter === undefined ? {} : { freshAfter: req.freshAfter }) });
        case "related": {
            const index = await services.stockDb.getIndex();
            return index.related(req.stockId, req.extra, req.limit);
        }
        case "category": {
            const index = await services.stockDb.getIndex();
            return index.members(req.categoryType, req.name, req.exclude);
        }
        case "search": {
            const index = await services.stockDb.getIndex();
            return index.search(req.query, LIMITS.searchStocks, LIMITS.searchCategories);
        }
        case "stocks": {
            const index = await services.stockDb.getIndex();
            return index.lookup(req.codes);
        }
        case "compare": {
            // 名稱與股本來自股票資料庫；資料庫無法載入時仍可比較，名稱以代碼代替
            const [snapshots, index] = await Promise.all([services.datasets.snapshots(req.codes), services.stockDb.getIndex().catch(() => null)]);
            const known = new Map(index?.lookup(req.codes).map((s) => [s.code, s]));
            return snapshots.map((market, i) => {
                const code = req.codes[i] ?? "";
                const stock = known.get(code);
                return { code, name: stock?.name ?? code, capital: stock?.capital ?? 0, market };
            });
        }
        case "dbStatus":
            return services.stockDb.status();
        case "refreshDb": {
            const updated = await services.stockDb.refresh();
            return { updated, status: await services.stockDb.status() };
        }
        case "clearCache":
            await Promise.all([services.cache.clear(), services.stockDb.reset()]);
            // 立即重新下載股票資料庫，但不讓使用者等待；下載失敗時會使用內建版本
            void services.stockDb.refresh().catch(() => undefined);
            return { cleared: true };
        case "checkToken":
            return { valid: await services.checkToken() };
        case "openOptions":
            await services.openOptions();
            return { opened: true };
        case "ping":
            return { version: services.version };
    }
}
