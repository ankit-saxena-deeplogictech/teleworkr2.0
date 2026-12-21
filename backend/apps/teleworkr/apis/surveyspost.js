/** Keep answers and private resume tokens out of request URLs. */
const surveys = require("./surveys.js");
exports.doService = request => ["list", "survey", "save_answer", "submit", "save_draft", "request_review",
    "publish", "close", "save_template", "extend_close", "publish_results", "withdraw"].includes(request?.op)
    ? surveys.doService(request) : CONSTANTS.FALSE_RESULT;
