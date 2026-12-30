import test from "node:test";
import assert from "node:assert/strict";
import {tkmlogin} from "../apps/teleworkr/3p/tkmlogin.mjs";

const base = "https://example.invalid/apps/teleworkr";
const endpoint = base + "/loginpost";
const jwt = "test.encoded_value.signature";
const callback = base + "/loginresult.html?jwt=" + jwt;
const key = "client-key";

test("verification sends the assertion as JSON and returns session headers without credentials in URLs", async t => {
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json({result: true, id: "fixture"}, {headers: {access_token: "session", token_type: "bearer"}}));
    const result = await tkmlogin.verify(endpoint, callback, key);
    const legacy = await tkmlogin.verify(base + "/login?op=verify&x-api-key=" + key, callback);
    assert.equal(fetch.mock.callCount(), 2);
    for (const {arguments: [url, options]} of fetch.mock.calls) {
        assert.equal(url, endpoint);
        assert.equal(options.method, "POST");
        assert.equal(options.referrerPolicy, "no-referrer");
        assert.equal(options.redirect, "error");
        assert.equal(options.cache, "no-store");
        assert.equal(options.headers["X-API-Key"], key);
        assert.equal(options.headers["Content-Type"], "application/json");
        assert.deepEqual(JSON.parse(options.body), {op: "verify", jwt});
    }
    assert.deepEqual(legacy, result);
    assert.equal(result.url, endpoint);
    assert.equal(result.headers.access_token, "session");
    assert.equal(result.headers.token_type, "bearer");
    assert.deepEqual(result.response, {result: true, id: "fixture"});
});

test("invalid callbacks and failed verification follow the sign-in failure path", async t => {
    const fetch = t.mock.method(globalThis, "fetch", async () => {throw new Error("Network unavailable");});
    assert.equal(await tkmlogin.verify(endpoint, base, key), false);
    assert.equal(await tkmlogin.verify(endpoint, callback), false);
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(await tkmlogin.verify(endpoint, callback, key), false);
    fetch.mock.mockImplementation(async () => new Response("", {status: 403}));
    assert.equal(await tkmlogin.verify(endpoint, callback, key), false);
    fetch.mock.mockImplementation(async () => new Response("not JSON"));
    assert.equal(await tkmlogin.verify(endpoint, callback, key), false);
    fetch.mock.mockImplementation(async () => Response.json({result: false, degraded: "idp_rejected"}));
    const response = await tkmlogin.verify(endpoint, callback, key);
    assert.deepEqual(response.response, {result: false, degraded: "idp_rejected"});
    assert.equal(response.headers.access_token, undefined);
});

test("one-time key requests still use GET and move the client key to the header", async t => {
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({otk: "only-once"}));
    let redirect;
    globalThis.window = {location: {href: base, replace: url => {redirect = url;}}};
    globalThis.APP_CONSTANTS = {};
    t.after(() => {delete globalThis.window; delete globalThis.APP_CONSTANTS;});
    await tkmlogin.login("Teleworkr", base + "/loginresult.html", base + "/login?op=getotk&x-api-key=" + key);
    const [url, options] = fetch.mock.calls[0].arguments;
    assert.equal(url, base + "/login?op=getotk");
    assert.equal(options.method || "GET", "GET");
    assert.equal(options.headers["X-API-Key"], key);
    assert.equal(options.referrerPolicy, "no-referrer");
    assert.equal(new URL(redirect).searchParams.get("otk"), "only-once");
    assert.ok(!redirect.includes(key));
});
