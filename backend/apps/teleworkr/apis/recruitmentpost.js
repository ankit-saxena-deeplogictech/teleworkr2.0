/** Authenticated K4/K6/K7 writes. Keep reasons, evidence and meeting URLs in the body. */
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const interviews = require(`${TELEWORKR_CONSTANTS.LIBDIR}/interviews.js`);
const recruitment = require("./recruitment.js");

const OPS = ["panel_slots", "offer_slots", "cancel_slots", "schedule_panel", "reschedule_panel", "panel_outcome"];
exports.doService = async request => {
    if (["apply", "update_candidate", "transition", "scorecard"].includes(request?.op))
        return recruitment.doService(request);
    if (!OPS.includes(request?.op) || !request.org || typeof request.id != "string") return CONSTANTS.FALSE_RESULT;
    try {
        const actor = await spine.getPersonByEmailAsync(request.id.toLowerCase());
        if (!actor) throw new Error("Sign in with an employee account.");
        if (request.reason != null && (typeof request.reason != "string" || request.reason.length > 2000))
            throw new Error("Enter a reason up to 2,000 characters.");
        return {...CONSTANTS.TRUE_RESULT, ...await interviews.staffAsync(request.org, actor.person_id, request)};
    } catch (err) {
        return {...CONSTANTS.FALSE_RESULT, reason: err.message, decision: err.decision?.outcome};
    }
};
