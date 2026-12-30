/** Independent of the app DB. Run with node --test tests/production.test.cjs.
 * (C) 2026 TekMonks. All rights reserved.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const {randomBytes} = require("node:crypto");
const {spawnSync} = require("node:child_process");
const {validate, probeScanner} = require("../ops/check-production.cjs");
const settings = require("../lib/identityconfig.js");
const verifier = "https://identity.invalid/validate";
const token = () => randomBytes(32).toString("hex");
const env = {
    NODE_ENV: "production", TELEWORKR_TASK_FILE_KEY: token(), TELEWORKR_IDP_ORG: "example",
    TELEWORKR_IDP_REVOKE_URL: "https://identity.invalid/revoke",
    TELEWORKR_IDP_REVOKE_TOKEN: token(), TELEWORKR_IDP_EVENTS_TOKEN: token()
};

test("identity settings are scoped and never send revocation credentials to the verifier", () => {
    assert.deepEqual(validate(env, verifier), []);
    assert.equal(settings.outbound("other", verifier, env), null);
    assert.equal(settings.inbound("other", env), null);
    for (const url of [verifier, verifier + "/", "http://identity.invalid/revoke", "https://user:secret@identity.invalid/",
        "https://identity.invalid/revoke?account=x", "https://identity.invalid/revoke#fragment", "malformed"]) {
        const invalid = {...env, TELEWORKR_IDP_REVOKE_URL: url};
        assert.equal(settings.outbound("example", verifier, invalid), null);
        assert.ok(validate(invalid, verifier).length);
    }
    const shared = {...env, TELEWORKR_IDP_EVENTS_TOKEN: env.TELEWORKR_IDP_REVOKE_TOKEN};
    assert.equal(settings.outbound("example", verifier, shared), null);
    assert.equal(settings.inbound("example", shared), null);
});

test("production rejects missing inputs, unsafe defaults and reused secrets without disclosing them", () => {
    for (const key of Object.keys(env)) assert.ok(validate({...env, [key]: ""}, verifier).length);
    for (const change of [{NODE_TLS_REJECT_UNAUTHORIZED: "0"}, {___TESTING_: "1"}, {NODE_ENV: "test"},
        {TELEWORKR_TASK_FILE_KEY: "0".repeat(64)}, {TELEWORKR_IDP_EVENTS_TOKEN: "short"},
        {TELEWORKR_IDP_REVOKE_TOKEN: env.TELEWORKR_TASK_FILE_KEY}, {TELEWORKR_IDP_ORG: " example"},
        {TELEWORKR_IDP_REVOKE_TOKEN: "invalid\nheader"}]) {
        const errors = validate({...env, ...change}, verifier);
        assert.ok(errors.length);
        for (const value of Object.values(env).filter(v => v.length === 64)) assert.ok(!errors.join().includes(value));
    }
    const result = spawnSync(process.execPath, [path.resolve(__dirname, "../ops/check-production.cjs")],
        {env: {...env, TELEWORKR_IDP_REVOKE_URL: verifier + "?secret=" + env.TELEWORKR_IDP_EVENTS_TOKEN}, encoding: "utf8"});
    assert.equal(result.status, 1);
    assert.match(result.stderr, /TELEWORKR_CLAMD_SOCKET/);
    assert.match(result.stderr, /TELEWORKR_IDP_REVOKE_URL/);
    assert.ok(!(result.stdout + result.stderr).includes(env.TELEWORKR_IDP_EVENTS_TOKEN));
});

test("scanner checks reject relative paths and regular files before connecting", async t => {
    await assert.rejects(probeScanner("relative.sock"), /Missing socket/);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tw-check-"));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const file = path.join(dir, "misconfigured.sock");
    fs.writeFileSync(file, "", {mode: 0o600});
    await assert.rejects(probeScanner(file), /Unsafe socket/);
});
