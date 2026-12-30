/**
 * Digital Gratitude write API (POST).
 * Keeps user-written gratitude messages and review notes out of request URLs.
 *
 * Operations:
 *  op - submit       - Employee submits gratitude (sender derived from token claim)
 *  op - review       - HR/Admin approves, rejects, or holds a submission
 *  op - open_window  - HR/Admin opens a publication window
 *  op - close_window - HR/Admin closes an open publication window
 *  op - publish      - HR/Admin publishes selected approved items during open window
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const gratitude = require(`${TELEWORKR_CONSTANTS.LIBDIR}/gratitude.js`);

const OPS = ["submit", "review", "open_window", "close_window", "publish"];

exports.doService = async jsonReq => {
    if (!validateRequest(jsonReq)) {LOG.error("Validation failure."); return CONSTANTS.FALSE_RESULT;}
    try {
        const actor = await _actorAsync(jsonReq);
        const org_id = jsonReq.org;
        const actor_person_id = actor.person_id;

        switch (jsonReq.op) {
            case "submit": {
                const result = await gratitude.submitAsync({
                    org_id,
                    actor_person_id,
                    recipient_person_id: jsonReq.recipient_person_id,
                    description: jsonReq.description,
                    is_anonymous: jsonReq.is_anonymous
                });
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            case "review": {
                const result = await gratitude.reviewAsync({
                    org_id,
                    actor_person_id,
                    submission_id: jsonReq.submission_id,
                    decision: jsonReq.decision,
                    note: jsonReq.note
                });
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            case "open_window": {
                const result = await gratitude.openWindowAsync({
                    org_id,
                    actor_person_id,
                    title: jsonReq.title,
                    notes: jsonReq.notes,
                    starts_on: jsonReq.starts_on,
                    ends_on: jsonReq.ends_on
                });
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            case "close_window": {
                const result = await gratitude.closeWindowAsync({
                    org_id,
                    actor_person_id,
                    window_id: jsonReq.window_id
                });
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            case "publish": {
                const result = await gratitude.publishAsync({
                    org_id,
                    actor_person_id,
                    submission_ids: jsonReq.submission_ids
                });
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            default: return CONSTANTS.FALSE_RESULT;
        }
    } catch (err) {
        LOG.error(`Gratitude write operation ${jsonReq.op} failed: ${err}`);
        return {...CONSTANTS.FALSE_RESULT, reason: err.message, decision: err.decision?.outcome};
    }
};

const _actorAsync = async jsonReq => {
    const person = await spine.getPersonByEmailAsync((jsonReq.id || "").toLowerCase());
    if (!person) throw new Error(`No person for ${jsonReq.id}. Sign in with a provisioned account.`);
    return person;
};

const validateRequest = jsonReq => jsonReq && OPS.includes(jsonReq.op) && jsonReq.id && jsonReq.org;
