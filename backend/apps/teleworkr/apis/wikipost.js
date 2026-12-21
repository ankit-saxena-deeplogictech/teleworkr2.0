/** Keep page content out of URLs and use the same authenticated Wiki operations. */
const wiki = require("./wiki.js");
exports.doService = request => ["create_space", "create_page", "save_draft",
    "add_space_member", "request_review", "approve_review", "publish_page"].includes(request?.op)
    ? wiki.doService(request) : CONSTANTS.FALSE_RESULT;
