/** Requests are bound to the verified login claims, including the destination org. */
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const requests = require(`${TELEWORKR_CONSTANTS.LIBDIR}/joinrequests.js`);

exports.doService = async input => {
    if (typeof input?.id != "string" || typeof input.org != "string" || !input.org) return CONSTANTS.FALSE_RESULT;
    try {
        const actor = await spine.getPersonByEmailAsync(input.id.toLowerCase());
        const org = await spine.getOrgAsync(input.org);
        if (!actor || org?.status != "active") return CONSTANTS.FALSE_RESULT;
        const result = await requests.handleAsync(org, actor, input);
        return {...CONSTANTS.TRUE_RESULT, ...result};
    } catch (err) {
        LOG.error(`Workspace request failed: ${err.message}`);
        return {...CONSTANTS.FALSE_RESULT, reason: err.publicReason || "Could not process the access request. Try again."};
    }
}
