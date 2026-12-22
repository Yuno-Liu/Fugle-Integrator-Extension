/**
 * ============================================================================
 * 🔑 FinMind Token 檢查（background）
 * ============================================================================
 *
 * Token 無效時，資料會自動改以不帶 Token 的方式取得，使用者不會察覺；
 * 因此在設定頁儲存時另外確認一次並提示。Token 只傳送給 FinMind，結果只回報是否有效。
 */

import { API, FETCH_TIMEOUT_MS } from "../shared/constants";
import { taipeiDate } from "../core/session";
import { HttpError, TimeoutError, isAuthRejected } from "./cache";
import type { CacheDeps } from "./cache";

/** 含有空白、中文等字元的 Token 必定無效，且無法放入標頭（fetch 會直接拋錯） */
export const isSendableToken = (token: string): boolean => /^[\x21-\x7e]+$/.test(token);

/**
 * 以一天份的成交量查詢確認 Token 是否有效。
 * 📌 HTTP 400 也可能是來源本身異常，因此再以不帶 Token 的相同請求確認；無法判斷時拋出錯誤。
 *    不帶 Token 得到 402 / 429（額度用完）代表來源能正常回應，被拒絕的原因就是 Token。
 */
export async function checkFinmindToken(token: string, deps: Pick<CacheDeps, "fetch" | "now">, timeoutMs = FETCH_TIMEOUT_MS): Promise<boolean> {
    if (!token) throw new Error("尚未設定 Token");
    if (!isSendableToken(token)) return false;
    const date = taipeiDate(new Date(deps.now()), "-");
    const url = API.finmindVolume("2330", date, date);
    // 兩次請求共用同一個時限，才不會超過訊息的等待時間
    const signal = AbortSignal.timeout(timeoutMs);
    const request = async (headers: Record<string, string>): Promise<number> => {
        try {
            const res = await deps.fetch(url, { headers: { accept: "application/json", ...headers }, credentials: "omit", cache: "no-store", signal });
            await res.body?.cancel();
            return res.status;
        } catch (error) {
            if (signal.aborted) throw new TimeoutError();
            throw error;
        }
    };
    const fail = (status: number): never => {
        throw new HttpError(status, new URL(url).hostname);
    };

    const status = await request({ Authorization: `Bearer ${token}` });
    if (status === 200) return true;
    if (!isAuthRejected(status)) return fail(status);
    const anonymous = await request({});
    return [200, 402, 429].includes(anonymous) ? false : fail(anonymous);
}
