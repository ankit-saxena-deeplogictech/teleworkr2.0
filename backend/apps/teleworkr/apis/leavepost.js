/**
 * J3 — submit private employee and approver text in the authenticated POST body.
 * (C) 2026 TekMonks. All rights reserved.
 */
const leave = require(`${TELEWORKR_CONSTANTS.APIDIR}/leave.js`);

exports.doService = async request => {
    if (!["request", "evaluate", "decline", "approve", "cancel"].includes(request?.op)) return CONSTANTS.FALSE_RESULT;
    if (request.op == "request" && (!request.policy_version_id || typeof request.days_deducted != "number" ||
        !Number.isFinite(request.days_deducted) || request.days_deducted <= 0))
        return {...CONSTANTS.FALSE_RESULT, reason: "Check the leave calculation before submitting."};
    if (request.reason != null && (typeof request.reason != "string" || request.reason.length > 4000))
        return {...CONSTANTS.FALSE_RESULT, reason: "A reason can contain up to 4,000 characters."};
    return leave.doService(request);
};
