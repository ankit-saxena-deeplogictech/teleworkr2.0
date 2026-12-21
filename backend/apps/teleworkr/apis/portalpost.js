/** K9 — use the portal token in the request body for candidate operations. */
const portal = require(`${TELEWORKR_CONSTANTS.APIDIR}/portal.js`);
const interviews = require(`${TELEWORKR_CONSTANTS.LIBDIR}/interviews.js`);

exports.doService = async request => {
    if (!["choose_slot", "reschedule", "cancel_panel"].includes(request?.op)) return portal.doService(request);
    try {
        return {...CONSTANTS.TRUE_RESULT, ...await interviews.portalAsync(request)};
    } catch (err) {
        return {...CONSTANTS.FALSE_RESULT, reason: err.message};
    }
};
