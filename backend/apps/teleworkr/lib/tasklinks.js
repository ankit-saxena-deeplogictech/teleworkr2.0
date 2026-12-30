/**
 * Managed task links carry the task's read restrictions into other features.
 * Free-form references and ungrouped tasks retain their existing behaviour.
 * (C) 2026 TekMonks. All rights reserved.
 */
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const visibility = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskvisibility.js`);

/** Return the original input strings, including any case/spacing variations.
 * A null person means the destination has no task-aware audience. Resolve
 * before entering a transaction because scopeAsync uses the same DB queue. */
exports.hiddenRefsAsync = async function(org_id, person_id, refs) {
    const inputs = new Map();
    for (const ref of refs) if (typeof ref == "string" && ref.trim()) inputs.set(ref, ref.trim().toUpperCase());
    if (!inputs.size) return new Set();
    const visible = person_id ? (await visibility.scopeAsync(org_id, person_id)).clause("t") : {sql: "0=1", params: []};
    const rows = await db.getQueryOrThrow(`WITH requested(ref) AS (SELECT value FROM json_each(?))
        SELECT t.task_ref FROM task t WHERE t.org_id=? AND t.task_ref IN (SELECT ref FROM requested)
            AND t.project_id IS NOT NULL AND NOT COALESCE((${visible.sql}),0)
        UNION ALL
        SELECT a.object_ref FROM audit_event a WHERE a.org_id=? AND a.object_type='task'
            AND a.object_ref IN (SELECT ref FROM requested) AND a.action='task.deleted'
            AND CASE WHEN json_valid(a.detail) THEN json_extract(a.detail, '$.managed') END=1`,
        [JSON.stringify([...new Set(inputs.values())]), org_id, ...visible.params, org_id]);
    const hidden = new Set(rows.map(row => row.task_ref));
    return new Set([...inputs.keys()].filter(ref => hidden.has(inputs.get(ref))));
}

exports.requireAccessAsync = async function(org_id, person_id, task_ref) {
    if ((await exports.hiddenRefsAsync(org_id, person_id, [task_ref])).has(task_ref))
        throw new Error("Task not found or unavailable.");
}
