/**
 * J2. Actor and organization are bound by the registry. Publication uses
 * only a persisted and simulated draft, never policy data from the button.
 * (C) 2026 TekMonks. All rights reserved.
 */
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const editor = require(`${TELEWORKR_CONSTANTS.LIBDIR}/policyeditor.js`);

exports.doService = async request => {
    if (!request?.org || typeof request.id != "string") return CONSTANTS.FALSE_RESULT;
    try {
        const actor = await spine.getPersonByEmailAsync(request.id.toLowerCase());
        if (!actor) throw new Error("Sign in with a provisioned account.");
        return {...CONSTANTS.TRUE_RESULT, ...await editor.handleAsync(request.org, actor.person_id, request)};
    } catch (err) {
        LOG.error(`Policy editor operation failed: ${err.message}`);
        return {...CONSTANTS.FALSE_RESULT, reason: err.message, decision: err.decision?.outcome};
    }
};
