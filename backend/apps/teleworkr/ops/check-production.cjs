/** Startup checks for the production launcher. No user records or provider
 * requests, and no URLs, keys or transport errors in the output.
 * (C) 2026 TekMonks. All rights reserved.
 */
const fs = require("node:fs");
const path = require("node:path");
const clamd = require("../lib/clamd.js");
const provider = require("../lib/identityconfig.js");
const app = path.resolve(__dirname, "..");

function validate(env, verifier) {
    const errors = [];
    if (env.NODE_ENV !== "production") errors.push("Set NODE_ENV=production.");
    if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0" || env.___TESTING_)
        errors.push("Remove the TLS bypass and any Monkshu test override.");
    const key = env.TELEWORKR_TASK_FILE_KEY;
    if (!/^[A-Fa-f0-9]{64}$/.test(key) || /^0+$/.test(key))
        errors.push("Supply the original 32-byte TELEWORKR_TASK_FILE_KEY in hexadecimal.");
    const org = env.TELEWORKR_IDP_ORG;
    if (!org || org.trim() !== org || org !== org.toLowerCase())
        errors.push("Supply the exact lowercase TELEWORKR_IDP_ORG used at login.");
    if (!provider.endpoint(verifier)) errors.push("Configure an HTTPS tkmlogin_api without embedded credentials.");
    if (!provider.outbound(org, verifier, env))
        errors.push("Check TELEWORKR_IDP_REVOKE_URL and TELEWORKR_IDP_REVOKE_TOKEN. Use a dedicated HTTPS endpoint.");
    if (!provider.inbound(org, env))
        errors.push("Set a distinct TELEWORKR_IDP_EVENTS_TOKEN of at least 32 characters.");
    if (key && [env.TELEWORKR_IDP_REVOKE_TOKEN, env.TELEWORKR_IDP_EVENTS_TOKEN].includes(key))
        errors.push("Use separate secrets for attachments and identity.");
    return errors;
}

async function probeScanner(socket) {
    if (!socket || !path.isAbsolute(socket)) throw new Error("Missing socket");
    const directory = fs.lstatSync(path.dirname(socket)), file = fs.lstatSync(socket);
    const owned = stat => stat.uid === process.getuid() && !(stat.mode & 0o077);
    if (!directory.isDirectory() || !owned(directory) || !file.isSocket() || !owned(file))
        throw new Error("Unsafe socket");
    await clamd.pingAsync(socket);
    const version = await clamd.versionAsync(socket);
    await clamd.scanAsync(Buffer.from("Teleworkr scanner readiness check\n"), socket);
    return version;
}

function checkHost(root) {
    const errors = [];
    try {
        const linked = path.resolve(root, "backend/apps/teleworkr");
        if (fs.realpathSync(linked) !== fs.realpathSync(app)) errors.push("Link this release into Monkshu.");
        const config = path.resolve(root, "backend/server/conf");
        const read = name => JSON.parse(fs.readFileSync(path.join(config, name + ".json"), "utf8"));
        if (read("log").debug !== false || read("server").debug_mode !== false)
            errors.push("Disable Monkshu debug logging and debug mode.");
        const listener = require("../conf/httpd.json");
        if (listener.ssl === true) {
            for (const file of [listener.sslKeyFile, listener.sslCertFile]) fs.accessSync(file, fs.constants.R_OK);
        } else if (!["127.0.0.1", "::1"].includes(listener.host)) {
            errors.push("Configure backend TLS or bind Teleworkr explicitly to loopback behind an HTTPS proxy.");
        }
    } catch {errors.push("Check the linked Monkshu installation, listener settings and TLS file access.");}
    return errors;
}

async function main() {
    const env = process.env;
    const errors = validate(env, require("../conf/teleworkr.json").tkmlogin_api);
    if (process.argv.length > 2) {
        if (process.argv.length !== 4 || process.argv[2] !== "--host")
            throw new Error("Invalid arguments");
        errors.push(...checkHost(process.argv[3]));
    }
    try {
        const version = await probeScanner(env.TELEWORKR_CLAMD_SOCKET);
        console.log("ClamAV answered PING and scanned a clean sample. Active revision " + version.revision +
            " dated " + new Date(version.updated_at).toISOString() + ".");
    } catch {
        errors.push("Check TELEWORKR_CLAMD_SOCKET, its owner and permissions, daemon health and definition freshness.");
    }
    for (const error of errors) console.error(error);
    if (errors.length) process.exitCode = 1;
    else console.log("Integration settings passed. Live provider revocation still requires a dedicated test account.");
}

module.exports = {validate, probeScanner, checkHost};
if (require.main === module) main().catch(() => {
    console.error("Preflight failed. Check app configuration and arguments. Optional argument --host /path/to/monkshu");
    process.exitCode = 1;
});
