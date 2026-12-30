/** Private task attachments. No public storage paths or bearer-only downloads.
 * (C) 2026 TekMonks. All rights reserved.
 */
const {randomUUID} = require("node:crypto");
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const audit = require(`${TELEWORKR_CONSTANTS.LIBDIR}/audit.js`);
const visibility = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskvisibility.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const projects = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskprojects.js`);
const storage = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskfilestorage.js`);

const now = () => Math.floor(Date.now()/1000);
const refuse = (code="forbidden") => {throw Object.assign(new Error(code), {code});};
const meta = "f.org_id, f.task_id, f.file_id, f.person_id, f.created_at, f.size_bytes, f.media_type, f.verification, f.sealed_name";
const publicFile = (row, vault) => ({file_id: row.file_id, name: vault.open(row, "name", row.sealed_name).toString(),
    media_type: row.media_type, size_bytes: row.size_bytes, created_at: row.created_at, uploader: row.uploader,
    availability: "available"});

async function rights(actor, write) {
    const scope = await visibility.scopeAsync(actor.org_id, actor.actor_person_id);
    if (!scope.allowed) refuse();
    const allowed = async capability => (await permissions.checkAsync({...actor, capability})).allowed;
    const edit = await allowed("task.edit");
    if (write && !edit) refuse();
    return {scope, edit, remove: edit && await allowed("task.delete")};
}

// Recheck the current record and recipient on the write connection. In
// particular the scanner must never hold the DB queue open.
async function taskViaAsync(exec, actor, access, ref) {
    const {scope} = access;
    const [task] = await exec.getQuery("SELECT * FROM task WHERE org_id=? AND task_ref=?", [actor.org_id, ref]);
    if (!scope.includes(task)) refuse();
    if (task.project_id) await projects.requireAccessViaAsync(exec, actor.org_id, task.project_id, scope.person_id);
    if (actor.session_id && !(await exec.getQuery(`SELECT 1 FROM session WHERE session_id=? AND org_id=?
        AND person_id=? AND revoked_at IS NULL`, [actor.session_id, actor.org_id, scope.person_id])).length) refuse();
    return task;
}

async function recordViaAsync(exec, row, actor, action) {
    const detail = {file_id: row.file_id, media_type: row.media_type, size_bytes: row.size_bytes};
    await exec.runCmd(`INSERT INTO task_event(task_event_id,org_id,task_id,actor_person_id,action,detail,created_at)
        VALUES (?,?,?,?,?,?,?)`, [randomUUID(), row.org_id, row.task_id, actor, action, JSON.stringify(detail), now()]);
    await exec.runCmd("UPDATE task SET updated_at=? WHERE org_id=? AND task_id=?", [now(), row.org_id, row.task_id]);
}

// A hold on the uploader, or a task hold on its creator or assignee, takes
// precedence over normal removal, whole-task deletion and erasure.
const held = `EXISTS (SELECT 1 FROM legal_hold h WHERE h.org_id=f.org_id AND h.released_at IS NULL
    AND ((h.person_id=f.person_id AND (h.entity IS NULL OR h.entity IN ('attachment','task_file','task')))
    OR (h.person_id IN (t.created_by,t.assignee_person_id) AND (h.entity IS NULL OR h.entity='task'))))`;

exports.retainsTaskViaAsync = async function(exec, task, person_id) {
    return (await exec.getQuery(`SELECT 1 FROM task_file f JOIN task t ON t.task_id=f.task_id
        WHERE f.org_id=? AND f.task_id=? AND (f.person_id!=? OR ${held}) LIMIT 1`,
        [task.org_id, task.task_id, person_id])).length > 0;
};

exports.deleteForTaskViaAsync = async function(exec, task) {
    const params = [task.org_id, task.task_id];
    if ((await exec.getQuery(`SELECT 1 FROM task_file f JOIN task t ON t.task_id=f.task_id
        WHERE f.org_id=? AND f.task_id=? AND ${held} LIMIT 1`, params)).length)
        throw new Error("A legal hold prevents removal of this task's files.");
    await exec.runCmd("DELETE FROM task_file WHERE org_id=? AND task_id=?", params);
};

exports.eraseViaAsync = async function(exec, org_id, person_id, dryRun) {
    const files = await exec.getQuery(`SELECT ${meta}, ${held} AS held FROM task_file f
        JOIN task t ON t.task_id=f.task_id WHERE f.org_id=? AND f.person_id=?`, [org_id, person_id]);
    const available = files.filter(row => !row.held);
    if (!dryRun) for (const row of available) {
        await exec.runCmd("DELETE FROM task_file WHERE org_id=? AND file_id=?", [org_id, row.file_id]);
        await recordViaAsync(exec, row, null, "task.file_removed");
    }
    const count = available.length, blocked = files.length - count;
    return {erased: count ? [{entity: "task_file", count}] : [],
        blocked: blocked ? [{entity: "task_file", count: blocked, reason: "Legal hold"}] : []};
};

// Complete deferred erasure when the last applicable hold is released.
exports.releaseViaAsync = async function(exec, org_id) {
    const people = await exec.getQuery(`SELECT DISTINCT f.person_id FROM task_file f JOIN person p
        ON p.person_id=f.person_id WHERE f.org_id=? AND p.pseudonymised_at IS NOT NULL`, [org_id]);
    for (const person of people) await exports.eraseViaAsync(exec, org_id, person.person_id, false);
};

// The export is a separate projection. Only the subject's own uploads, with
// both subject and exporter still entitled to the underlying task, qualify.
exports.exportAsync = async function(org_id, person_id, reader_id) {
    const subject = await visibility.scopeAsync(org_id, person_id);
    const viewer = reader_id === person_id ? subject : await visibility.scopeAsync(org_id, reader_id);
    const a = subject.clause("t"), b = viewer.clause("t");
    const rows = await db.getQueryOrThrow(`SELECT ${meta}, f.sealed_data, t.task_ref FROM task_file f
        JOIN task t ON t.task_id=f.task_id AND t.org_id=f.org_id
        WHERE f.org_id=? AND f.person_id=? AND (${a.sql}) AND (${b.sql})`,
        [org_id, subject.person_id, ...a.params, ...b.params]);
    if (!rows.length) return [];
    const vault = await storage.vaultAsync();
    return rows.map(row => ({...publicFile(row, vault), task_ref: row.task_ref,
        data: vault.open(row, "data", row.sealed_data).toString("base64")}));
};

exports.runAsync = async function(actor, request) {
    const {op, task_ref, file_id} = request;
    const {org_id, actor_person_id} = actor;
    if (typeof task_ref != "string" || !/^TASK-[1-9]\d*$/.test(task_ref) ||
        !["list", "upload", "authorize", "download", "remove"].includes(op)) refuse("invalid_request");
    let access = await rights(actor, op == "upload" || op == "remove");
    if (op == "upload") {
        const before = await db.runInTransactionAsync(exec => taskViaAsync(exec, actor, access, task_ref));
        const {bytes, media_type, verification} = await storage.verifyAsync(request);
        access = await rights(actor, true);
        return db.runInTransactionAsync(async exec => {
            const task = await taskViaAsync(exec, actor, access, task_ref);
            if (task.task_id != before.task_id || task.project_id !== before.project_id) refuse();
            // Do not silently create a new key on a restored database.
            const [sample] = await exec.getQuery(`SELECT ${meta} FROM task_file f LIMIT 1`, []);
            const vault = await storage.vaultAsync(!sample);
            if (sample) vault.open(sample, "name", sample.sealed_name);
            const [usage] = await exec.getQuery(`SELECT SUM(task_id=?) AS files, SUM(size_bytes) AS bytes
                FROM task_file WHERE org_id=?`, [task.task_id, org_id]);
            if (usage.files >= 20 || usage.bytes + bytes.length > 100*1024*1024) refuse("quota");
            const row = {file_id: randomUUID(), org_id, task_id: task.task_id, person_id: actor_person_id,
                created_at: now(), media_type, size_bytes: bytes.length, verification};
            await exec.runCmd(`INSERT INTO task_file (file_id,org_id,task_id,person_id,created_at,media_type,
                size_bytes,verification,sealed_name,sealed_data) VALUES (?,?,?,?,?,?,?,?,?,?)`,
                [row.file_id, org_id, task.task_id, actor_person_id, row.created_at, media_type, bytes.length,
                    verification, vault.seal(row, "name", request.name), vault.seal(row, "data", bytes)]);
            await recordViaAsync(exec, row, actor_person_id, "task.file_added");
            return {file_id: row.file_id};
        });
    }

    return db.runInTransactionAsync(async exec => {
        const task = await taskViaAsync(exec, actor, access, task_ref);
        const params = [org_id, task.task_id];
        if (op == "list") {
            const files = await exec.getQuery(`SELECT ${meta}, p.display_name AS uploader FROM task_file f
                JOIN person p ON p.person_id=f.person_id WHERE p.pseudonymised_at IS NULL AND f.org_id=? AND f.task_id=?
                ORDER BY f.created_at DESC, f.file_id`, params);
            const vault = files.length && await storage.vaultAsync();
            return {policy: storage.policy(), can_upload: access.edit, files: files.map(row => ({
                ...publicFile(row, vault), can_remove: access.edit && (access.remove || row.person_id == actor_person_id)
            }))};
        }
        if (typeof file_id != "string" || !file_id) refuse();
        const [row] = await exec.getQuery(`SELECT ${meta}${op == "download" ? ", f.sealed_data" : ""},
            ${held} AS held FROM task_file f JOIN task t ON t.task_id=f.task_id
            JOIN person p ON p.person_id=f.person_id WHERE p.pseudonymised_at IS NULL
            AND f.org_id=? AND f.task_id=? AND f.file_id=?`, [...params, file_id]);
        if (!row) refuse();
        if (op == "remove") {
            if (actor_person_id != row.person_id && !access.remove) refuse();
            if (row.held) refuse("held");
            await exec.runCmd("DELETE FROM task_file WHERE org_id=? AND task_id=? AND file_id=?", [...params, file_id]);
            await recordViaAsync(exec, row, actor_person_id, "task.file_removed");
            if (actor_person_id != row.person_id) {
                await audit.insertEntryViaAsync(exec, {org_id, actor_person_id, action: "task.file_removed",
                    object_type: "task", object_ref: task_ref, subject_person_id: row.person_id,
                    detail: {file_id}}, await permissions.effectivePermissionsAsync(org_id, actor_person_id,
                    new Date().toISOString().slice(0, 10), exec));
            }
            return {};
        }
        const vault = await storage.vaultAsync();
        const audience = ["download", actor_person_id, actor.session_id || null];
        if (op == "authorize") return {ticket: vault.seal(row, audience, String(now()+60))};
        let expiry;
        try {
            if (typeof request.ticket !== "string" || request.ticket.length > 128) refuse();
            expiry = Number(vault.open(row, audience, request.ticket).toString());
        } catch {refuse("expired");}
        if (!Number.isSafeInteger(expiry) || expiry <= now()) refuse("expired");
        return {file: publicFile(row, vault), data: vault.open(row, "data", row.sealed_data).toString("base64")};
    });
};
