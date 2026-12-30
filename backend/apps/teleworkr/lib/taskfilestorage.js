/** Bounded validation, in-memory quarantine and authenticated storage.
 * (C) 2026 TekMonks. All rights reserved.
 */
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const net = require("node:net");
const types = {txt: "text/plain", pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg"};
const max = 2 * 1024 * 1024;
const socketPath = () => process.env.TELEWORKR_CLAMD_SOCKET || TELEWORKR_CONSTANTS.CONF.task_files?.clamd_socket;
exports.policy = () => ({max_bytes: max, extensions: socketPath() ? Object.keys(types) : ["txt"]});
const refuse = code => {throw Object.assign(new Error(code), {code});};

// No external scan service receives employee data. Only a clean, complete
// clamd INSTREAM response from the configured local socket permits storage.
function scanAsync(bytes, path) {
    return new Promise((resolve, reject) => {
        const socket = net.createConnection({path});
        let answer = "";
        function finish(code) {
            clearTimeout(timeout);
            socket.destroy();
            if (code) reject(Object.assign(new Error(code), {code}));
            else resolve();
        }
        const timeout = setTimeout(() => finish("scanner_unavailable"), 8000);
        socket.on("error", () => finish("scanner_unavailable"));
        socket.on("end", () => finish("scanner_unavailable"));
        socket.on("connect", () => {
            socket.write("zINSTREAM\0");
            for (let i = 0; i < bytes.length; i += 65536) {
                const block = bytes.subarray(i, i+65536), length = Buffer.alloc(4);
                length.writeUInt32BE(block.length);
                socket.write(length);
                socket.write(block);
            }
            socket.write(Buffer.alloc(4));
        });
        socket.on("data", chunk => {
            answer += chunk.toString("utf8");
            if (answer.length > 2048) return finish("scanner_unavailable");
            if (answer.includes("\0")) finish(answer === "stream: OK\0" ? null :
                answer.endsWith(" FOUND\0") ? "unsafe_file" : "scanner_unavailable");
        });
    });
}

exports.verifyAsync = async function({name, data}) {
    if (typeof name != "string" || name.length > 128 || name !== name.trim() ||
        !/^[\p{L}\p{N}][\p{L}\p{N}\p{M} _()-]*\.[a-zA-Z]+$/u.test(name) ||
        /^(?:con|prn|aux|nul|com\d|lpt\d)\./i.test(name)) refuse("invalid_name");
    const ext = name.split(".").pop().toLowerCase(), socket = socketPath();
    if (!Object.hasOwn(types, ext) || (!socket && ext !== "txt")) refuse("invalid_type");
    if (typeof data != "string" || !data || data.length > Math.ceil(max/3)*4) refuse("invalid_size");
    const bytes = Buffer.from(data, "base64");
    if (bytes.length > max) refuse("invalid_size");
    if (!bytes.length || bytes.toString("base64") !== data) refuse("invalid_file");
    if (ext === "txt") {
        const text = bytes.toString("utf8");
        // Plain notes only. Reject binaries, document headers and active markup.
        if (!Buffer.from(text).equals(bytes) || !text.trim() ||
            /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(text) ||
            /^\s*(?:#!|%PDF-|MZ|X5O!P%)|<\s*[!/?a-z]/i.test(text)) refuse("unsafe_file");
    } else if (ext === "pdf") {
        const pdf = bytes.toString("latin1");
        if (!/^%PDF-(1\.[0-7]|2\.0)[\r\n]/.test(pdf) || !/%%EOF\s*$/.test(pdf) ||
            !/\bstartxref\s+\d+\s+%%EOF\s*$/.test(pdf) ||
            /\/(?:Encrypt|JavaScript|JS|Launch|OpenAction|EmbeddedFile|RichMedia)\b/i.test(pdf)) refuse("unsafe_file");
    } else if (ext === "png") {
        if (bytes.length < 58 || bytes.subarray(0,16).toString("hex") !== "89504e470d0a1a0a0000000d49484452" ||
            bytes.subarray(-12).toString("hex") !== "0000000049454e44ae426082" ||
            !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20) ||
            bytes.readUInt32BE(16)*bytes.readUInt32BE(20) > 40000000) refuse("invalid_file");
    } else if (bytes.length < 32 || bytes.subarray(0,3).toString("hex") !== "ffd8ff" ||
        !bytes.includes(Buffer.from([255,218])) || bytes.subarray(-2).toString("hex") !== "ffd9") refuse("invalid_file");
    if (socket) await scanAsync(bytes, socket);
    return {bytes, media_type: types[ext], verification: socket ? "clamd" : "text"};
};

// Multi-host deployments must provision the same independent key on every
// host. A single local database can keep its own key outside the web root.
async function keyAsync(initialize) {
    const configured = process.env.TELEWORKR_TASK_FILE_KEY;
    if (configured !== undefined) {
        if (!/^[a-fA-F0-9]{64}$/.test(configured)) refuse("storage_unavailable");
        return Buffer.from(configured, "hex");
    }
    if (TELEWORKR_CONSTANTS.CONF.db_server_host) refuse("storage_unavailable");
    const file = path.join(TELEWORKR_CONSTANTS.DBDIR, "task-files.key");
    if (initialize) try {
        await fs.writeFile(file, crypto.randomBytes(32), {mode: 0o600, flag: "wx"});
    } catch (err) {if (err.code !== "EEXIST") throw err;}
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size !== 32 || (stat.mode & 0o077)) refuse("storage_unavailable");
    return fs.readFile(file);
}

exports.vaultAsync = async function(initialize=false) {
    const key = await keyAsync(initialize);
    const context = (row, field) => Buffer.from(JSON.stringify([row.org_id, row.task_id, row.file_id,
        row.person_id, row.media_type, row.size_bytes, row.created_at, row.verification, field]));
    function seal(row, field, bytes) {
        const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(context(row, field));
        return Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]).toString("base64");
    }
    function open(row, field, encoded) {
        const bytes = Buffer.from(encoded, "base64");
        if (bytes.length <= 28 || bytes.toString("base64") !== encoded) refuse("invalid_file");
        const cipher = crypto.createDecipheriv("aes-256-gcm", key, bytes.subarray(0,12), {authTagLength: 16});
        cipher.setAAD(context(row, field));
        cipher.setAuthTag(bytes.subarray(-16));
        return Buffer.concat([cipher.update(bytes.subarray(12,-16)), cipher.final()]);
    }
    return {seal, open};
};
