/**
 * background/finmindToken.ts：以小請求確認 Token 是否有效。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { HttpError, TimeoutError } from "../../src/background/cache";
import { checkFinmindToken } from "../../src/background/finmindToken";
import { createFetch } from "../helpers/fakes";

const NOW = Date.UTC(2026, 11, 23, 1);
const OK = { body: { msg: "success", status: 200, data: [] } };

/** 帶 Token 與不帶 Token 的請求分別回應 */
function setup(withToken: { status?: number; body?: unknown }, anonymous: { status?: number; body?: unknown } = OK) {
    const f = createFetch([["api.finmindtrade.com", (_url: string, init?: RequestInit) => ((init?.headers as Record<string, string>).Authorization ? withToken : anonymous)]]);
    return { calls: f.calls, check: (token: string) => checkFinmindToken(token, { fetch: f.fetch, now: () => NOW }) };
}

describe("checkFinmindToken", () => {
    test("有效：只送一次請求；Token 只放在標頭，不帶 Cookie", async () => {
        const { check, calls } = setup(OK);
        assert.equal(await check("good"), true);
        assert.equal(calls.length, 1);
        assert.equal((calls[0]?.init?.headers as Record<string, string>).Authorization, "Bearer good");
        assert.equal(calls[0]?.init?.credentials, "omit");
        assert.ok(!calls[0]?.url.includes("good"));
    });

    test("被拒絕，但不帶 Token 正常 → 無效", async () => {
        for (const status of [400, 401, 403]) assert.equal(await setup({ status }).check("bad"), false);
    });

    test("被拒絕，而不帶 Token 的額度已用完 → 仍是無效", async () => {
        for (const status of [402, 429]) assert.equal(await setup({ status: 400 }, { status }).check("bad"), false);
    });

    test("來源本身異常、額度用盡、沒有 Token → 拋錯（無法判斷），不說成無效", async () => {
        const isStatus = (status: number) => (e: unknown) => e instanceof HttpError && e.status === status;
        await assert.rejects(setup({ status: 400 }, { status: 400 }).check("t"), isStatus(400));
        await assert.rejects(setup({ status: 402 }).check("t"), isStatus(402));
        await assert.rejects(setup({ status: 500 }).check("t"), isStatus(500));
        await assert.rejects(setup(OK).check(""), /尚未設定/);
    });

    test("逾時 → TimeoutError", async () => {
        const f = createFetch([["api.finmindtrade.com", { ...OK, delayMs: 500 }]]);
        await assert.rejects(checkFinmindToken("t", { fetch: f.fetch, now: () => NOW }, 10), TimeoutError);
    });

    test("含有中文或空白 → 無效，不送出請求", async () => {
        const { check, calls } = setup(OK);
        assert.equal(await check("我的 token"), false);
        assert.equal(calls.length, 0);
    });
});
