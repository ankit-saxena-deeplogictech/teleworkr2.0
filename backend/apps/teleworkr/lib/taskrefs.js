/**
 * Reserve the next public reference on the task insert's write connection.
 * The indexed maximum is taken over permanent reservations, never live tasks.
 * SQLite serializes this single insert across writers. An abandoned transaction
 * rolls back the unpublished reservation along with the task.
 *
 * (C) 2026 TekMonks. All rights reserved.
 */
exports.reserveViaAsync = async function(exec, org_id, task_id) {
    // A manual timer or link may already name the next number. Retire it
    // without binding it to this task, then try the following number.
    while (true) {
        const [row] = await exec.getQuery(`WITH candidate AS (
            SELECT ? AS org_id, COALESCE(MAX(number),0)+1 AS n FROM task_ref_reservation WHERE org_id=?
        )
        INSERT INTO task_ref_reservation(org_id, number, task_id)
        SELECT c.org_id, c.n, CASE WHEN EXISTS (
            SELECT 1 FROM task_ref_input i WHERE i.org_id=c.org_id AND i.task_ref='TASK-' || c.n
        ) THEN NULL ELSE ? END FROM candidate c
        RETURNING 'TASK-' || number AS task_ref, task_id`, [org_id, org_id, task_id]);
        if (row.task_id) return row.task_ref;
    }
}

/** The task list and global Find accept the same numeric shorthand. */
exports.parse = function(text) {
    const match = /^(?:task[ -]?)?(\d+)$/i.exec(text.trim());
    return match ? "TASK-" + match[1] : null;
}
