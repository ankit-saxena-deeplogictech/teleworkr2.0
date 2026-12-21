/**
 * The leave API — J1/J3. The actor is the token's id (their email). Publishing
 * is gated on the leave_policy.publish capability in lib/leave.js; requesting
 * and balancing are the caller's own data.
 *
 * Operations:
 *  op - policy   - The published policy covering the caller
 *  op - policies - Published versions the caller can edit
 *  op - validate - Checks a draft and returns conflicts for review
 *  op - publish  - Publishes a policy version (HR; validated, step-up, audited)
 *  op - evaluate - The engine's working for a prospective request
 *  op - request  - Creates a request, pinning its evaluation
 *  op - balance  - The projected balance for a leave type
 *  op - requests - The caller's requests
 *  op - team_calendar - Approved absences in the caller's reporting line
 *
 * (C) 2026 TekMonks. All rights reserved.
 */

const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const myLeave = require(`${TELEWORKR_CONSTANTS.LIBDIR}/myleave.js`);
const leave = require(`${TELEWORKR_CONSTANTS.LIBDIR}/leave.js`);

exports.doService = async jsonReq => {
    if (!validateRequest(jsonReq)) {LOG.error("Validation failure."); return CONSTANTS.FALSE_RESULT;}
    try {
        const actor = await _actorAsync(jsonReq);
        const own = ["policy", "balance", "evaluate", "request", "requests", "cancel", "team_calendar"].includes(jsonReq.op);
        const employment = own ? await myLeave.requireEmployeeAsync(jsonReq.org, actor.person_id) : null;
        switch (jsonReq.op) {
            case "policy": {
                const {version, scope_mismatch} = await leave.policyForPersonAsync(jsonReq.org, actor.person_id);
                return {...CONSTANTS.TRUE_RESULT, policy: version ? JSON.parse(version.policy) : null,
                    version: version?.version || null, policy_version_id: version?.policy_version_id || null,
                    employment_status: employment.status, scope_mismatch: Boolean(scope_mismatch)};
            }
            case "policies": {
                const versions = await leave.editablePoliciesAsync(jsonReq.org, actor.person_id);
                return {...CONSTANTS.TRUE_RESULT, versions};
            }
            case "validate": {
                const conflicts = await leave.validatePolicyAsync({org_id: jsonReq.org,
                    actor_person_id: actor.person_id, policy: jsonReq.policy, effective_from: jsonReq.effective_from});
                return {...CONSTANTS.TRUE_RESULT, conflicts};
            }
            case "publish": {
                const published = await leave.publishPolicyAsync({org_id: jsonReq.org,
                    actor_person_id: actor.person_id, step_up_verified: jsonReq.step_up_verified === true,
                    scope: jsonReq.scope, effective_from: jsonReq.effective_from, base_version_id: jsonReq.base_version_id,
                    policy: jsonReq.policy, resolutions: jsonReq.resolutions, dry_run: jsonReq.dry_run});
                return {...CONSTANTS.TRUE_RESULT, version: published.version,
                    superseded: published.superseded, conflicts: published.conflicts,
                    resolutions: published.resolutions};
            }
            case "conflicts": {
                const conflicts = await leave.policyConflictsAsync(jsonReq.org, jsonReq.policy_version_id);
                return {...CONSTANTS.TRUE_RESULT, conflicts};
            }
            case "evaluate": {
                const evaluation = await leave.evaluateAsync({org_id: jsonReq.org,
                    person_id: actor.person_id, leave_type: jsonReq.leave_type,
                    from_date: jsonReq.from_date, to_date: jsonReq.to_date,
                    duration: jsonReq.duration});
                return {...CONSTANTS.TRUE_RESULT, ...evaluation};
            }
            case "request": {
                const result = await leave.requestLeaveAsync({org_id: jsonReq.org,
                    person_id: actor.person_id, leave_type: jsonReq.leave_type,
                    from_date: jsonReq.from_date, to_date: jsonReq.to_date,
                    duration: jsonReq.duration, reason: jsonReq.reason, fields: jsonReq.fields,
                    policy_version_id: jsonReq.policy_version_id, days_deducted: jsonReq.days_deducted});
                return {...CONSTANTS.TRUE_RESULT, request: result.request, evaluation: result.evaluation};
            }
            case "balance": {
                const balance = await leave.balanceAsync({org_id: jsonReq.org,
                    person_id: actor.person_id, leave_type: jsonReq.leave_type, asOf: jsonReq.as_of,
                    preview: jsonReq.as_of != null});
                return {...CONSTANTS.TRUE_RESULT, ...balance};
            }
            case "requests": {
                const requests = await myLeave.historyAsync(jsonReq.org, actor.person_id);
                return {...CONSTANTS.TRUE_RESULT, requests};
            }
            case "team_calendar": {
                const entries = await myLeave.calendarAsync(jsonReq.org, actor.person_id, employment,
                    jsonReq.from_date, jsonReq.to_date);
                return {...CONSTANTS.TRUE_RESULT, entries};
            }
            case "approve": {
                const approved = await leave.approveLeaveRequestAsync({org_id: jsonReq.org,
                    actor_person_id: actor.person_id, leave_request_id: jsonReq.leave_request_id,
                    approve_as_exception: jsonReq.approve_as_exception === true});
                return {...CONSTANTS.TRUE_RESULT, result: approved.result, step: approved.step,
                    final: approved.final, balance_after: approved.balance_after};
            }
            case "decline": {
                const declined = await leave.declineLeaveRequestAsync({org_id: jsonReq.org,
                    actor_person_id: actor.person_id, leave_request_id: jsonReq.leave_request_id,
                    reason: jsonReq.reason});
                return {...CONSTANTS.TRUE_RESULT, result: declined};
            }
            case "cancel": {
                const cancelled = await leave.cancelLeaveRequestAsync({org_id: jsonReq.org,
                    person_id: actor.person_id, leave_request_id: jsonReq.leave_request_id});
                return {...CONSTANTS.TRUE_RESULT, ...cancelled};
            }
            case "pending": {
                const queue = await leave.pendingApprovalsForAsync({org_id: jsonReq.org,
                    actor_person_id: actor.person_id});
                return {...CONSTANTS.TRUE_RESULT, queue};
            }
            case "escalations": {
                const due = await leave.escalationsDueAsync(jsonReq.org);
                return {...CONSTANTS.TRUE_RESULT, escalations: due};
            }
            default: return CONSTANTS.FALSE_RESULT;
        }
    } catch (err) {
        LOG.error(`Leave operation ${jsonReq.op} failed: ${err}`);
        return {...CONSTANTS.FALSE_RESULT, reason: err.message,
            decision: err.decision?.outcome, rule_fired: err.evaluation?.rule_fired};
    }
}

const _actorAsync = async jsonReq => {
    const person = await spine.getPersonByEmailAsync((jsonReq.id||"").toLowerCase());
    if (!person) throw new Error(`No person for ${jsonReq.id}. Sign in with a provisioned account.`);
    return person;
}

const validateRequest = jsonReq => jsonReq &&
    ["policy", "policies", "validate", "publish", "conflicts", "evaluate", "request", "balance",
        "requests", "team_calendar", "approve", "decline", "cancel", "pending", "escalations"]
        .includes(jsonReq.op) && jsonReq.id && jsonReq.org;
