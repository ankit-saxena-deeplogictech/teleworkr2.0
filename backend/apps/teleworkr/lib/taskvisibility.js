/** One read boundary for tasks and their projections. Watchers and free-text
 * project labels are filters only. Neither is an access grant. */
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);

exports.scopeAsync = async function(org_id, person_id) {
    const decision = await permissions.checkAsync({org_id, actor_person_id: person_id, capability: "task.read"});
    const employment = decision.allowed && await spine.employmentAsOfAsync(org_id, person_id);
    const allowed = ["active", "probation", "notice"].includes(employment?.status);
    // Match the org administrator check used by the workload board.
    const grants = allowed ? (await permissions.activeGrantsAsync(org_id, person_id, {capability: "capability.grant"}))
        .filter(g => g.scope_type == "org") : [];
    const all = grants.some(g => g.effect == "allow") && !grants.some(g => g.effect == "deny");
    // The current schema has project labels only. Honour explicit project denies
    // without treating a matching label as a membership or an allow.
    const denied = allowed ? (await permissions.activeGrantsAsync(org_id, person_id, {capability: "task.read"}))
        .filter(g => g.scope_type == "project" && g.effect == "deny" && g.scope_ref).map(g => g.scope_ref) : [];
    return {
        allowed, all: all && !denied.length, decision,
        includes: task => allowed && task?.org_id == org_id && !task.archived_at && !denied.includes(task.project) &&
            (all || task.created_by == person_id || task.assignee_person_id == person_id),
        clause(alias) {
            if (!allowed) return {sql: "0=1", params: []};
            let sql = `${alias}.org_id=? AND ${alias}.archived_at IS NULL`;
            const params = [org_id];
            if (!all) {
                sql += ` AND (${alias}.created_by=? OR ${alias}.assignee_person_id=?)`;
                params.push(person_id, person_id);
            }
            if (denied.length) {
                sql += ` AND (${alias}.project IS NULL OR ${alias}.project NOT IN (SELECT value FROM json_each(?)))`;
                params.push(JSON.stringify(denied));
            }
            return {sql, params};
        }
    };
}
