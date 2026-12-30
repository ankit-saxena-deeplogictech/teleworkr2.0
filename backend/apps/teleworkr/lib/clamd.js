/** Local clamd protocol. A scan may only succeed on an explicit clean verdict.
 * (C) 2026 TekMonks. All rights reserved.
 */
const net = require("node:net");
const path = require("node:path");
const fail = (code="scanner_unavailable") => Object.assign(new Error(code), {code});

function request(socketPath, command, bytes) {
    if (!socketPath || !path.isAbsolute(socketPath)) throw fail();
    return new Promise((resolve, reject) => {
        const socket = net.createConnection({path: socketPath});
        let answer = "", done = false;
        function finish(response) {
            if (done) return;
            done = true;
            clearTimeout(timeout);
            socket.destroy();
            if (response) resolve(response);
            else reject(fail());
        }
        const timeout = setTimeout(() => finish(), bytes ? 8000 : 2500);
        socket.on("error", () => finish());
        socket.on("end", () => finish());
        socket.on("close", () => finish());
        socket.on("connect", () => {
            socket.write("z" + command + "\0");
            if (!bytes) return;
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
            if (answer.length > 2048) return finish();
            if (answer.includes("\0")) finish(answer.endsWith("\0") && answer.slice(0,-1));
        });
    });
}

exports.pingAsync = async function(socketPath) {
    if (await request(socketPath, "PING") !== "PONG") throw fail();
    return true;
};

// VERSION uses the daemon's local time. Run both processes on the same host
// with the same timezone. A fixture-only daemon has no daily database revision.
exports.versionAsync = async function(socketPath) {
    const match = /^ClamAV ([^/]+)\/(\d+)\/([^/]+)$/.exec(await request(socketPath, "VERSION"));
    if (!match || Number(match[2]) < 1) throw fail();
    const updated_at = Date.parse(match[3]), age = Date.now() - updated_at;
    if (!Number.isFinite(age) || age > 72*3600000 || age < -300000) throw fail();
    return {engine: match[1], revision: Number(match[2]), updated_at};
};

exports.scanAsync = async function(bytes, socketPath) {
    const answer = await request(socketPath, "INSTREAM", bytes);
    if (answer !== "stream: OK") throw fail(answer.endsWith(" FOUND") ? "unsafe_file" : "scanner_unavailable");
};
