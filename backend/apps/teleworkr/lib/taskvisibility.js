/** One read boundary for tasks and their projections. Watchers and free-text
 * project labels are filters only. Neither is an access grant. */
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);

exports.scopeAsync = async function(org_id, person_id) {
    const decision = await permissions.checkAsync({org_id, actor_person_id: person_id, capability: "task.read"});
    const employment = decision.allowed && await spine.employmentAsOfAsync(org_id, person_id);
    const allowed = ["active", "probation", "notice"].includes(employment?.status);
    // Match the org administrator check used by the workload board.
    const grants = allowed ? (await permissions.activeGrantsAsync(org_id, person_id, {capability: "capability.grant"}))
        .filter(g => g.scope_type == "org") : [];
    const all = grants.some(g => g.effect == "allow") && !grants.some(g => g.effect == "deny");
    // A managed project is an additional constraint. Even members need the
    // existing creator/assignee relationship. Denies override administrators.
    const denied = allowed ? (await permissions.activeGrantsAsync(org_id, person_id, {capability: "task.read"}))
        .filter(g => g.scope_type == "project" && g.effect == "deny" && g.scope_ref).map(g => g.scope_ref) : [];
    const projects = new Map();
    if (allowed) {
        const rows = await db.getQueryOrThrow(`SELECT p.project_id, p.name, p.active, m.person_id AS member
            FROM task_project p LEFT JOIN task_project_member m ON m.org_id=p.org_id AND m.project_id=p.project_id
                AND m.person_id=? AND m.ended_at IS NULL
            WHERE p.org_id=? AND (? OR m.person_id IS NOT NULL) ORDER BY p.name COLLATE NOCASE`,
            [person_id, org_id, Number(all)]);
        for (const row of rows) if (!denied.includes(row.project_id) && !denied.includes(row.name))
            projects.set(row.project_id, {id: row.project_id, label: row.name, active: !!row.active, member: !!row.member});
    }
    return {
        allowed, all: all && !denied.length, admin: all, decision, projects, person_id, denied,
        includes: task => allowed && task?.org_id == org_id && !task.archived_at && !denied.includes(task.project) &&
            (task.project_id == null || projects.has(task.project_id)) &&
            (all || task.created_by == person_id || task.assignee_person_id == person_id),
        clause(alias) {
            if (!allowed) return {sql: "0=1", params: []};
            let sql = `${alias}.org_id=? AND ${alias}.archived_at IS NULL`;
            const params = [org_id];
            if (!projects.size) sql += ` AND ${alias}.project_id IS NULL`;
            else {
                sql += ` AND (${alias}.project_id IS NULL OR ${alias}.project_id IN (SELECT value FROM json_each(?)))`;
                params.push(JSON.stringify([...projects.keys()]));
            }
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
