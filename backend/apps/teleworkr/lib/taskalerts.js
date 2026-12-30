/**
 * Task alerts use the existing brief and notification volume settings.
 * (C) 2026 TekMonks. All rights reserved.
 */
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const visibility = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskvisibility.js`);

// Match @Display Name, as in chat. An email address is not a mention.
// Prefer the longest matching name and never guess between identical names.
async function _mentionsAsync(org_id, body) {
    const text = body.toLowerCase();
    const starts = [...text.matchAll(/(?<![\p{L}\p{N}_.])@/gu)].map(m => m.index+1);
    const mentions = new Set();
    if (!starts.length) return mentions;
    const people = await db.getQueryOrThrow(`SELECT DISTINCT p.person_id, p.display_name FROM employment e
        JOIN person p ON p.person_id=e.person_id WHERE e.org_id=? AND e.valid_from<=date('now')
        AND (e.valid_to IS NULL OR e.valid_to>date('now')) AND e.status IN ('active','probation','notice')`, [org_id]);
    const names = new Map();
    for (const person of people) {
        const name = person.display_name?.trim().toLowerCase();
        if (name) names.set(name, names.has(name) ? null : person.person_id);
    }
    for (const start of starts) {
        let match = "";
        for (const name of names.keys()) if (name.length > match.length && text.startsWith(name, start) &&
            !/^[\p{L}\p{N}_]/u.test(text.slice(start+name.length))) match = name;
        if (names.get(match)) mentions.add(names.get(match));
    }
    return mentions;
}

exports.commentAsync = async function(task, comment, notify) {
    const {org_id, task_id, task_ref} = task;
    const mentions = await _mentionsAsync(org_id, comment.body);
    const watchers = await db.getQueryOrThrow("SELECT person_id FROM task_watcher WHERE org_id=? AND task_id=?",
        [org_id, task_id]);
    const recipients = new Set([...mentions, ...watchers.map(w => w.person_id)]);
    if (task.assignee_person_id) recipients.add(task.assignee_person_id);
    recipients.delete(comment.person_id);
    for (const recipient_person_id of recipients) try {
        if (!(await visibility.scopeAsync(org_id, recipient_person_id)).includes(task)) continue;
        const kind = mentions.has(recipient_person_id) ? "task_mention" : "task_comment";
        await notify({org_id, category: "comment_mention", recipient_person_id,
            actor_person_id: comment.person_id, object_ref: task_id,
            payload: {kind, task_ref, task_comment_id: comment.task_comment_id}});
    } catch (err) {LOG.error(`Could not raise the task comment alert for ${task_ref}: ${err}`);}
}

// Historic task comments have a task_ref but no kind. Chat, wiki and call
// summaries share comment_mention and must keep their own audiences.
const PAYLOAD = "CASE WHEN json_valid(n.payload) THEN n.payload END";
const TASK_ALERT = `(n.category IN ('task_assigned','became_blocker') OR
    (n.category='comment_mention' AND json_extract(${PAYLOAD},'$.task_ref') IS NOT NULL
        AND COALESCE(json_extract(${PAYLOAD},'$.kind'),'task_comment')!='call_summary'))`;

/** Scope before LIMIT, unread counts and read receipts, including older rows.
 * Resolve the scope before entering the notification transaction: it uses the
 * same serial DB queue. Match the immutable task ID, never just its public ref. */
exports.filterAsync = async function(org_id, person_id) {
    const present = await db.getQueryOrThrow(`SELECT 1 FROM notification n WHERE n.org_id=?
        AND n.recipient_person_id=? AND ${TASK_ALERT} LIMIT 1`, [org_id, person_id]);
    if (!present.length) return {sql: `NOT ${TASK_ALERT}`, params: []};
    const scope = await visibility.scopeAsync(org_id, person_id);
    const visible = scope.clause("t");
    return {sql: `(NOT ${TASK_ALERT} OR (n.actor_person_id IS NOT n.recipient_person_id AND EXISTS (
        SELECT 1 FROM task t WHERE t.org_id=n.org_id AND t.task_id=n.object_ref AND ${visible.sql}
            AND t.task_ref=COALESCE(json_extract(${PAYLOAD},'$.task_ref'), json_extract(${PAYLOAD},'$.blocker_task_ref'))
            AND CASE n.category
                WHEN 'task_assigned' THEN t.assignee_person_id=n.recipient_person_id AND NOT EXISTS (
                    SELECT 1 FROM notification newer WHERE newer.org_id=n.org_id AND newer.object_ref=n.object_ref
                    AND newer.recipient_person_id=n.recipient_person_id AND newer.category=n.category AND newer.rowid>n.rowid)
                WHEN 'became_blocker' THEN t.assignee_person_id=n.recipient_person_id AND EXISTS (
                    SELECT 1 FROM task_relation r WHERE r.org_id=t.org_id AND r.from_task_id=t.task_id
                    AND r.relation_type='blocks' AND r.resolved_at IS NULL)
                ELSE json_extract(${PAYLOAD},'$.kind')='task_mention' OR t.assignee_person_id=n.recipient_person_id
                    OR EXISTS (SELECT 1 FROM task_watcher w WHERE w.org_id=t.org_id AND w.task_id=t.task_id
                        AND w.person_id=n.recipient_person_id)
            END)))`, params: visible.params};
}

exports.canNotifyOwnerAsync = async function({org_id, recipient_person_id, actor_person_id, object_ref}) {
    if (!object_ref || recipient_person_id == actor_person_id) return false;
    const [task] = await db.getQueryOrThrow("SELECT * FROM task WHERE org_id=? AND task_id=?", [org_id, object_ref]);
    return task?.assignee_person_id === recipient_person_id &&
        (await visibility.scopeAsync(org_id, recipient_person_id)).includes(task);
}

// A second task named in a block or in a meeting summary may have become
// inaccessible. Never pass that incidental reference through to the client.
exports.present = function(row, language) {
    let payload;
    try {payload = JSON.parse(row.payload);} catch {return row;}
    if (row.category == "comment_mention" && payload?.kind == "call_summary" && payload.task_ref != null) {
        delete payload.task_ref;
        return {...row, payload: JSON.stringify(payload)};
    }
    if (row.category == "became_blocker" && payload?.blocker_task_ref)
        return {...row, task_ref: payload.blocker_task_ref, payload: JSON.stringify({blocker_task_ref: payload.blocker_task_ref})};
    if (row.category == "task_assigned") return {...row, task_ref: payload?.task_ref};
    if (row.category != "comment_mention" || !payload?.task_ref) return row;
    const labels = payload.kind == "task_mention" ?
        {en: "You were mentioned in a task comment", hi: "काम की टिप्पणी में आपका उल्लेख हुआ", ja: "タスクのコメントでメンションされました"} :
        {en: "New comment on a task you follow", hi: "आपके काम पर नई टिप्पणी", ja: "フォロー中のタスクに新しいコメントがあります"};
    return {...row, task_ref: payload.task_ref, label: labels[language] || labels.en};
}
