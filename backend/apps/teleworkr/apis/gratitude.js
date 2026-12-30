/**
 * Digital Gratitude read API (GET).
 *
 * Operations:
 *  op - board          - Published gratitude entries for active employees (safe projection)
 *  op - recipients     - Active colleagues eligible to receive gratitude (no email)
 *  op - my_submissions - Caller's own submitted gratitude entries and status
 *  op - manage_queue   - HR/Admin review queue (anonymous sender hidden per Option B)
 *  op - windows        - HR/Admin open publication window and history
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const gratitude = require(`${TELEWORKR_CONSTANTS.LIBDIR}/gratitude.js`);

const OPS = ["board", "recipients", "my_submissions", "manage_queue", "windows"];

exports.doService = async jsonReq => {
    if (!validateRequest(jsonReq)) {LOG.error("Validation failure."); return CONSTANTS.FALSE_RESULT;}
    try {
        const actor = await _actorAsync(jsonReq);
        switch (jsonReq.op) {
            case "board": {
                const result = await gratitude.publicBoardAsync(jsonReq.org, actor.person_id,
                    {limit: jsonReq.limit, offset: jsonReq.offset});
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            case "recipients": {
                const result = await gratitude.listRecipientsAsync(jsonReq.org, actor.person_id);
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            case "my_submissions": {
                const result = await gratitude.mySubmissionsAsync(jsonReq.org, actor.person_id);
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            case "manage_queue": {
                const result = await gratitude.manageQueueAsync(jsonReq.org, actor.person_id,
                    {status: jsonReq.status});
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            case "windows": {
                const result = await gratitude.listWindowsAsync(jsonReq.org, actor.person_id);
                return {...CONSTANTS.TRUE_RESULT, ...result};
            }
            default: return CONSTANTS.FALSE_RESULT;
        }
    } catch (err) {
        LOG.error(`Gratitude operation ${jsonReq.op} failed: ${err}`);
        return {...CONSTANTS.FALSE_RESULT, reason: err.message, decision: err.decision?.outcome};
    }
};

const _actorAsync = async jsonReq => {
    const person = await spine.getPersonByEmailAsync((jsonReq.id || "").toLowerCase());
    if (!person) throw new Error(`No person for ${jsonReq.id}. Sign in with a provisioned account.`);
    return person;
};

const validateRequest = jsonReq => jsonReq && OPS.includes(jsonReq.op) && jsonReq.id && jsonReq.org;
