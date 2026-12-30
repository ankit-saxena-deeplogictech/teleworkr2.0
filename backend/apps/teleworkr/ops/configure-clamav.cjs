/** Provision private, unprivileged clamd and FreshClam configuration.
 * Use the same service account as the backend. Never overwrite local edits.
 * (C) 2026 TekMonks. All rights reserved.
 */
const fs = require("node:fs");
const path = require("node:path");

function configure(directory, certs) {
    if (process.getuid?.() === 0) throw new Error("Run as the unprivileged service account.");
    for (const location of [directory, certs]) {
        if (!location || !path.isAbsolute(location) || /[\s#]/.test(location))
            throw new Error("Pass absolute state and ClamAV certificate directory paths without whitespace or #.");
    }
    certs = fs.realpathSync(certs);
    fs.accessSync(path.join(certs, "clamav.crt"), fs.constants.R_OK);
    const socket = path.join(directory, "clamd.sock");
    if (Buffer.byteLength(socket) > 100) throw new Error("Choose a shorter path for the Unix socket.");
    const database = path.join(directory, "definitions");
    const scratch = path.join(directory, "scratch");
    for (const dir of [directory, database, scratch]) {
        fs.mkdirSync(dir, {recursive: true, mode: 0o700});
        const stat = fs.lstatSync(dir);
        if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077))
            throw new Error("The service account must own the state, definitions and scratch directories with mode 0700.");
    }
    const shared = [
        "DatabaseDirectory " + database,
        "CVDCertsDirectory " + certs,
        "FIPSCryptoHashLimits yes",
        "LogTime yes",
        "Foreground yes"
    ];
    const settings = {
        "freshclam.conf": [...shared, "DatabaseMirror database.clamav.net", "Checks 12", "TestDatabases yes"],
        "clamd.conf": [...shared, "TemporaryDirectory " + scratch, "OfficialDatabaseOnly yes", "FailIfCvdOlderThan 3", "SelfCheck 300",
            "LocalSocket " + socket, "LocalSocketMode 600", "FixStaleSocket yes", "StreamMaxLength 4M",
            "MaxThreads 4", "MaxQueue 32", "MaxScanTime 7000", "AlertExceedsMax yes", "AlertEncrypted yes"]
    };
    for (const [name, lines] of Object.entries(settings)) {
        const file = path.join(directory, name), contents = lines.join("\n") + "\n";
        try {fs.writeFileSync(file, contents, {flag: "wx", mode: 0o600});}
        catch (err) {
            if (err.code !== "EEXIST") throw err;
            const stat = fs.lstatSync(file);
            if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || fs.readFileSync(file, "utf8") !== contents)
                throw new Error("Refusing to replace existing " + name + ". Review it before proceeding.");
        }
    }
    console.log("Scanner configuration ready. Set TELEWORKR_CLAMD_SOCKET=" + socket);
}
try {configure(process.argv[2], process.argv[3]);}
catch (err) {console.error(err.message); process.exitCode = 1;}
