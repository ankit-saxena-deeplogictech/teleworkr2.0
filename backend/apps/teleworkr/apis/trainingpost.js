/** Send course definitions and answer keys in the authenticated request body. */
const training = require("./training.js");
exports.doService = request => request?.op == "publish" ? training.doService(request) : CONSTANTS.FALSE_RESULT;
