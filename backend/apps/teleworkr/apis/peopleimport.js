/**
 * Authenticated JSON POST for B6. The registry checks the id and org claims.
 * (C) 2026 TekMonks. All rights reserved.
 */
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const imports = require(`${TELEWORKR_CONSTANTS.LIBDIR}/peopleimport.js`);
const invitations = require(`${TELEWORKR_CONSTANTS.LIBDIR}/invitations.js`);

exports.doService = async request => {
    if (!request?.id || !request.org) return CONSTANTS.FALSE_RESULT;
    try {
        const person = await spine.getPersonByEmailAsync(request.id.toLowerCase());
        if (!person) throw new Error("Sign in with a provisioned account.");
        const actor = {org_id: request.org, actor_person_id: person.person_id};
        const batch = {...actor, import_batch_id: request.import_batch_id};
        let result;
        switch (request.op) {
            case "idp_push":
            case "inbox":
            case "discard":
                result = await imports.directoryAsync(actor, request);
                break;
            case "preview":
            case "commit":
                result = await imports.reviewAsync(actor, request.input || {}, request.op == "commit", request.preview_id);
                break;
            case "onboarding":
                result = await invitations.onboardingAsync(batch);
                break;
            case "invite":
                result = await invitations.inviteAsync({...batch, person_ids: request.person_ids, channel: request.channel});
                break;
            case "rollback":
                await require(`${TELEWORKR_CONSTANTS.LIBDIR}/setup.js`).rollbackImportAsync(batch);
                result = {status: "rolled_back"};
                break;
            default: return CONSTANTS.FALSE_RESULT;
        }
        return {...CONSTANTS.TRUE_RESULT, ...result};
    } catch (err) {
        return {...CONSTANTS.FALSE_RESULT, reason: err.message, decision: err.decision?.outcome};
    }
};
