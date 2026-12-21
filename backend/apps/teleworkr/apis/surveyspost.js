/** Keep answers and private resume tokens out of request URLs. */
const surveys = require("./surveys.js");
exports.doService = request => ["list", "survey", "save_answer", "submit"].includes(request?.op)
    ? surveys.doService(request) : CONSTANTS.FALSE_RESULT;
