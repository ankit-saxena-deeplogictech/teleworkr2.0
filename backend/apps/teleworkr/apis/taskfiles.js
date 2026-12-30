/** Authenticated POST only. The actor and session come from matching signed claims. */
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const files = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskfiles.js`);
const admission = require(`${TELEWORKR_CONSTANTS.LIBDIR}/apiregistry_extensions/workspaceadmission.js`);
const known = new Set(["forbidden", "invalid_request", "invalid_name", "invalid_size", "invalid_file", "unsafe_file",
    "invalid_type", "scanner_unavailable", "quota", "expired", "held", "storage_unavailable"]);

exports.doService = async (request, service, headers, url) => {
    try {
        if (service?.req?.method && service.req.method !== "POST") return CONSTANTS.FALSE_RESULT;
        const claims = admission.claims(headers, url, false);
        if (!claims?.session_id || claims.id !== request.id || claims.org !== request.org) return CONSTANTS.FALSE_RESULT;
        const person = await spine.getPersonByEmailAsync(claims.id.toLowerCase());
        if (!person) return CONSTANTS.FALSE_RESULT;
        const actor = {org_id: claims.org, actor_person_id: person.person_id, session_id: claims.session_id};
        return {...CONSTANTS.TRUE_RESULT, ...await files.runAsync(actor, request)};
    } catch (err) {
        const code = known.has(err.code) ? err.code : "storage_unavailable";
        if (code == "storage_unavailable") LOG.error("Task file storage operation failed.");
        return {...CONSTANTS.FALSE_RESULT, code};
    }
};
