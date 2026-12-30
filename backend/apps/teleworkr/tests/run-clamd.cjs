/**
 * Run the signed upload checks against a disposable local clamd instance.
 * node backend/apps/teleworkr/tests/run-clamd.cjs
 * Set CLAMD_BIN to select an installed executable. No definitions are fetched.
 * (C) 2026 TekMonks. All rights reserved.
 */
const fs = require("node:fs");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const {spawn, spawnSync} = require("node:child_process");
const {setTimeout: delay} = require("node:timers/promises");
const {runAsync} = require("./taskfiles-clamd.cjs");
const clamd = require("../lib/clamd.js");
const env = {HOME: process.env.HOME, PATH: process.env.PATH};

function executable() {
    if (process.env.CLAMD_BIN) return process.env.CLAMD_BIN;
    if (process.platform == "darwin") {
        const brew = spawnSync("brew", ["--prefix", "clamav"], {encoding: "utf8",
            env: {...env, HOMEBREW_NO_AUTO_UPDATE: "1"}});
        if (brew.status == 0) {
            const daemon = path.join(brew.stdout.trim(), "sbin/clamd");
            if (fs.existsSync(daemon)) return daemon;
        }
    }
    return "clamd";
}

async function main() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tw-scan-"));
    let child, closed, interrupted = false;
    const stop = () => {
        interrupted = true;
        if (child?.pid && child.exitCode == null && !child.signalCode) child.kill("SIGTERM");
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    try {
        const socket = path.join(directory, "test.sock");
        const database = path.join(directory, "db");
        const config = path.join(directory, "clamd.conf");
        if (Buffer.byteLength(socket) >= 104 || /[\r\n]/.test(socket))
            throw new Error("Set TMPDIR to a shorter local directory for the clamd socket.");
        fs.mkdirSync(database, {mode: 0o700});
        fs.writeFileSync(path.join(database, "marker.ndb"),
            "Teleworkr.Test.Marker:0:*:54656c65776f726b72546573744d61726b657232303236\n");
        fs.writeFileSync(config, [
            `DatabaseDirectory ${database}`, `LocalSocket ${socket}`, "LocalSocketMode 600",
            `TemporaryDirectory ${directory}`, "StreamMaxLength 4M", "MaxThreads 3", ""
        ].join("\n"));

        child = spawn(executable(), ["--foreground", "--config-file=" + config],
            {env: {...env, TMPDIR: directory}, stdio: ["ignore", "ignore", "inherit"]});
        let failure;
        child.once("error", err => {failure = err;});
        closed = new Promise(resolve => child.once("close", resolve));
        const deadline = Date.now() + 15000;
        while (!interrupted) {
            if (failure) throw failure;
            if (child.exitCode != null || child.signalCode) throw new Error("The test scanner exited during startup.");
            if (Date.now() >= deadline) throw new Error("The test scanner did not respond to PING.");
            if (fs.existsSync(socket)) {
                try {if (await clamd.pingAsync(socket)) break;}
                catch { /* The socket can exist before the daemon accepts connections. */ }
            }
            await delay(100);
        }
        if (interrupted) throw new Error("Scanner test interrupted.");
        // A running fixture with a test signature must fail the production gate.
        await assert.rejects(clamd.versionAsync(socket), {code: "scanner_unavailable"});
        await runAsync(socket);
    } finally {
        if (child?.pid) {
            stop();
            const force = setTimeout(() => child.kill("SIGKILL"), 5000);
            await closed;
            clearTimeout(force);
        }
        process.removeListener("SIGINT", stop);
        process.removeListener("SIGTERM", stop);
        fs.rmSync(directory, {recursive: true, force: true});
    }
}

// Monkshu's token housekeeping interval would otherwise keep the test alive.
if (require.main === module) main().then(() => process.exit(0), err => {
    console.error(err);
    process.exit(1);
});
