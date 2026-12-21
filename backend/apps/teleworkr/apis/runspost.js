/** Authenticated preview and execution requests for J7. */
const runs = require("./runs.js");
exports.doService = request => ["preview", "execute", "reverse"].includes(request?.op)
    ? runs.doService(request) : CONSTANTS.FALSE_RESULT;
