/**
 * The settings API — I1. Thin on purpose: notification preferences already
 * have their own API (notifications.js, ops "settings"/"set_volume"), and
 * the one real Clock & timer preference already has its own
 * (clock.js, ops "preferences"/"set_preference").
 *
 * Operations:
 *  op - update_profile - Updates the caller's own display_name/home_timezone
 *  op - set_language - Saves the caller's language in this organisation
 *
 * (C) 2026 TekMonks. All rights reserved.
 */

const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const languages = require(`${TELEWORKR_CONSTANTS.LIBDIR}/language.js`);

exports.doService = async jsonReq => {
    if (!validateRequest(jsonReq)) {LOG.error("Validation failure."); return CONSTANTS.FALSE_RESULT;}
    try {
        const actor = await _actorAsync(jsonReq);
        switch (jsonReq.op) {
            case "set_language": {
                const language = await languages.setOwnAsync(jsonReq.org, actor.person_id, jsonReq.language);
                return {...CONSTANTS.TRUE_RESULT, language};
            }
            case "update_profile": {
                const person = await spine.updateOwnProfileAsync(actor.person_id,
                    {display_name: jsonReq.display_name, home_timezone: jsonReq.home_timezone});
                return {...CONSTANTS.TRUE_RESULT, person};
            }
            default: return CONSTANTS.FALSE_RESULT;
        }
    } catch (err) {
        LOG.error(`Settings operation ${jsonReq.op} failed: ${err}`);
        return {...CONSTANTS.FALSE_RESULT, reason: err.message};
    }
}

const _actorAsync = async jsonReq => {
    const person = await spine.getPersonByEmailAsync((jsonReq.id||"").toLowerCase());
    if (!person) throw new Error(`No person for ${jsonReq.id}. Sign in with a provisioned account.`);
    return person;
}

const validateRequest = jsonReq => jsonReq && ["update_profile", "set_language"].includes(jsonReq.op) &&
    jsonReq.id && jsonReq.org;
