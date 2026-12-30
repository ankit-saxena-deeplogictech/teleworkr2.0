/**
 * Durable create receipts for the v1 task API.
 * (C) 2026 TekMonks. All rights reserved.
 */
const {createHash} = require("node:crypto");
const hash = value => createHash("sha256").update(value).digest("hex");

/** The first statement in the task transaction claims the key. Any later
 * failure rolls it back together with the reference, task, audit and event.
 * Return only a lookup key on replay. The caller checks current task access. */
exports.claimViaAsync = async function(exec, row, key) {
    const owner = [row.org_id, row.created_by, hash(key)];
    const digest = hash(JSON.stringify([row.title, row.description, row.project_id, row.assignee_person_id,
        row.priority, row.due_date, row.status, row.project, row.due_time_minutes, row.estimate_minutes, row.recurring_rule]));
    const claimed = await exec.getQuery(`INSERT INTO task_creation
        (org_id, actor_person_id, key_hash, request_hash, task_id) VALUES (?,?,?,?,?)
        ON CONFLICT (org_id, actor_person_id, key_hash) DO NOTHING RETURNING task_id`,
        [...owner, digest, row.task_id]);
    if (claimed.length) return null;

    const [prior] = await exec.getQuery(`SELECT c.request_hash, t.task_ref FROM task_creation c
        LEFT JOIN task t ON t.org_id=c.org_id AND t.task_id=c.task_id
        WHERE c.org_id=? AND c.actor_person_id=? AND c.key_hash=?`, owner);
    if (prior.request_hash !== digest)
        throw Object.assign(new Error("A different task used this request key."), {code: "idempotency_conflict"});
    if (!prior.task_ref)
        throw Object.assign(new Error("The original task is no longer available."), {code: "not_found"});
    return prior.task_ref;
};
