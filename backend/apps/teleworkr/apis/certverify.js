/** Public certificate verification must never dispatch the editor or publisher. */
const training = require("./training.js");
exports.doService = request => request?.op == "verify" ? training.doService(request) : CONSTANTS.FALSE_RESULT;
