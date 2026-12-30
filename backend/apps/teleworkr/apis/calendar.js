/**
 * The calendar API — J6. The actor is the token's id (their email).
 *
 * Operations:
 *  op - board       - The E3 team board for a set of people on a date, leave wired in
 *  op - presence    - Refresh only the board's live clock states
 *  op - day_facts   - One person's labelled day (leave / holiday)
 *  op - tasks_due   - The caller's task deadlines for a visible date range
 *  op - week_target - The C5 weekly target with approved leave excluded and labelled
 *
 * (C) 2026 TekMonks. All rights reserved.
 */

const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const calendar = require(`${TELEWORKR_CONSTANTS.LIBDIR}/calendar.js`);

exports.doService = async jsonReq => {
    if (!validateRequest(jsonReq)) {LOG.error("Validation failure."); return CONSTANTS.FALSE_RESULT;}
    try {
        const actor = await _actorAsync(jsonReq);
        switch (jsonReq.op) {
            case "tasks_due": {
                const tasks = await calendar.tasksDueAsync(jsonReq.org, actor.person_id,
                    jsonReq.from_date, jsonReq.to_date);
                return {...CONSTANTS.TRUE_RESULT, tasks};
            }
            case "board":
            case "presence": {
                if (!Array.isArray(jsonReq.person_ids) || jsonReq.person_ids.some(id => typeof id != "string"))
                    return CONSTANTS.FALSE_RESULT;
                const presence = await calendar.teamPresenceAsync(jsonReq.org, actor.person_id, jsonReq.person_ids, jsonReq.date);
                if (jsonReq.op == "presence") {
                    const result = {...CONSTANTS.TRUE_RESULT, presence};
                    if (jsonReq.team == 1) result.roster = await calendar.teamRosterAsync(jsonReq.org, actor.person_id, jsonReq.date);
                    return result;
                }
                const board = await calendar.teamBoardAsync(jsonReq.org, jsonReq.person_ids, jsonReq.date);
                return {...CONSTANTS.TRUE_RESULT, ...board, presence};
            }
            case "day_facts": {
                const facts = await calendar.dayFactsAsync(jsonReq.org,
                    jsonReq.person_id || actor.person_id, jsonReq.date);
                return {...CONSTANTS.TRUE_RESULT, ...facts};
            }
            case "week_target": {
                const target = await calendar.weekTargetAsync(jsonReq.org,
                    jsonReq.person_id || actor.person_id, jsonReq.week_start);
                return {...CONSTANTS.TRUE_RESULT, ...target};
            }
            case "roster": {
                // who is here — the E3 board and the overlap chip both need it
                const roster = jsonReq.team == 1 ? await calendar.teamRosterAsync(jsonReq.org, actor.person_id, jsonReq.date) :
                    await spine.rosterAsOfAsync(jsonReq.org, jsonReq.date);
                return {...CONSTANTS.TRUE_RESULT, roster};
            }
            default: return CONSTANTS.FALSE_RESULT;
        }
    } catch (err) {
        LOG.error(`Calendar operation ${jsonReq.op} failed: ${err}`);
        return {...CONSTANTS.FALSE_RESULT, reason: err.message, decision: err.decision?.outcome};
    }
}

const _actorAsync = async jsonReq => {
    const person = await spine.getPersonByEmailAsync((jsonReq.id||"").toLowerCase());
    if (!person) throw new Error(`No person for ${jsonReq.id}. Sign in with a provisioned account.`);
    return person;
}

const validateRequest = jsonReq => jsonReq &&
    ["board", "presence", "day_facts", "tasks_due", "week_target", "roster"].includes(jsonReq.op) && jsonReq.id && jsonReq.org;
