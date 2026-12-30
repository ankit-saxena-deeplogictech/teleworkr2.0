/**
 * Managed task projects. Membership narrows access, never grants task.read.
 * An organization administrator manages memberships without changing roles.
 *
 * (C) 2026 TekMonks. All rights reserved.
 */
const utils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const audit = require(`${TELEWORKR_CONSTANTS.LIBDIR}/audit.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const visibility = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskvisibility.js`);

const _now = () => Math.floor(Date.now()/1000);
const _today = () => new Date().toISOString().slice(0,10);
const _forbidden = () => Object.assign(new Error("You cannot access this project."),
    {code: "forbidden", decision: {outcome: "denied"}});
const _denied = (person, project) => person.denied.has(project.project_id) || person.denied.has(project.name);
const _publicPerson = ({person_id, display_name}) => ({person_id, display_name});

// Re-evaluate eligibility on the write connection. The latest effective
// employment and an org grant are both required. An active deny always wins.
async function _readersViaAsync(exec, org_id, person_id) {
    const day = _today();
    const rows = await exec.getQuery(`SELECT p.person_id, p.display_name,
        MAX(g.capability='capability.grant' AND g.scope_type='org' AND g.effect='allow')
            AND NOT MAX(g.capability='capability.grant' AND g.scope_type='org' AND g.effect='deny') AS admin,
        json_group_array(g.scope_ref) FILTER (WHERE g.capability='task.read' AND g.scope_type='project'
            AND g.effect='deny' AND g.scope_ref IS NOT NULL) AS denied
        FROM capability_grant g JOIN person p ON g.person_id=p.person_id
        WHERE g.org_id=? AND g.capability IN ('task.read','capability.grant')
          AND g.revoked_at IS NULL AND g.valid_from<=? AND (g.valid_to IS NULL OR g.valid_to>?)
          AND p.pseudonymised_at IS NULL ${person_id === undefined ? "" : "AND p.person_id=?"}
          AND (SELECT status FROM employment e WHERE e.org_id=g.org_id AND e.person_id=g.person_id
            AND e.valid_from<=? AND (e.valid_to IS NULL OR e.valid_to>?) ORDER BY valid_from DESC LIMIT 1)
            IN ('active','probation','notice')
        GROUP BY p.person_id, p.display_name
        HAVING MAX(g.capability='task.read' AND g.scope_type='org' AND g.effect='allow')
            AND NOT MAX(g.capability='task.read' AND g.scope_type='org' AND g.effect='deny')
        ORDER BY p.display_name COLLATE NOCASE, p.person_id`,
        [org_id, day, day, ...(person_id === undefined ? [] : [person_id]), day, day]);
    return rows.map(row => ({...row, admin: !!row.admin, denied: new Set(JSON.parse(row.denied))}));
}

async function _readerViaAsync(exec, org_id, person_id) {
    if (typeof person_id != "string" || !person_id) throw _forbidden();
    const [reader] = await _readersViaAsync(exec, org_id, person_id);
    if (!reader) throw _forbidden();
    return reader;
}

async function _projectViaAsync(exec, org_id, project_id, actor) {
    if (typeof project_id != "string" || !project_id) throw _forbidden();
    const [project] = await exec.getQuery("SELECT * FROM task_project WHERE org_id=? AND project_id=?",
        [org_id, project_id]);
    if (!project || _denied(actor, project)) throw _forbidden();
    return project;
}

const _memberViaAsync = async (exec, org_id, project_id, person_id) => (await exec.getQuery(
    "SELECT membership_id FROM task_project_member WHERE org_id=? AND project_id=? AND person_id=? AND ended_at IS NULL",
    [org_id, project_id, person_id]))[0];

/** Recheck membership inside a task write, after the initial read check. */
exports.requireAccessViaAsync = async function(exec, org_id, project_id, person_id) {
    const actor = await _readerViaAsync(exec, org_id, person_id);
    const project = await _projectViaAsync(exec, org_id, project_id, actor);
    if (!actor.admin && !await _memberViaAsync(exec, org_id, project_id, person_id)) throw _forbidden();
    return project;
}

/** Use the same employment, grant and erasure rules for legacy and ungrouped
 * work. The write path passes its transaction and a single recipient. */
exports.eligibleAssigneesAsync = async function(org_id, {exec, person_id, legacyLabel, exclude}={}) {
    const readers = await _readersViaAsync(exec || {getQuery: db.getQueryOrThrow}, org_id, person_id);
    return readers.filter(reader => reader.person_id != exclude && !reader.denied.has(legacyLabel)).map(_publicPerson);
}

exports.assigneesAsync = async function(org_id, project_id, actor_person_id, legacyLabel) {
    return db.runInTransactionAsync(async exec => {
        const project = await exports.requireAccessViaAsync(exec, org_id, project_id, actor_person_id);
        const members = await exec.getQuery("SELECT person_id FROM task_project_member WHERE org_id=? AND project_id=? AND ended_at IS NULL",
            [org_id, project_id]);
        const ids = new Set(members.map(m => m.person_id));
        return (await _readersViaAsync(exec, org_id)).filter(reader => ids.has(reader.person_id) &&
            !_denied(reader, project) && !reader.denied.has(legacyLabel)).map(_publicPerson);
    });
}

/** Validate a recipient, including an administrator assigning to themselves. */
exports.requireActiveViaAsync = async function(exec, org_id, project_id, person_id, {allowInactive=false}={}) {
    const reader = await _readerViaAsync(exec, org_id, person_id);
    const project = await _projectViaAsync(exec, org_id, project_id, reader);
    if (!await _memberViaAsync(exec, org_id, project_id, person_id)) throw _forbidden();
    if (!project.active && !allowInactive) throw new Error("This project is inactive. Choose an active project.");
    return project;
}

/** Return names and counts only inside the caller's project and task scope. */
exports.listAsync = async function({org_id, actor_person_id}) {
    const scope = await visibility.scopeAsync(org_id, actor_person_id);
    if (!scope.allowed) throw _forbidden();
    const visible = scope.clause("t");
    return db.runInTransactionAsync(async exec => {
        const actor = await _readerViaAsync(exec, org_id, actor_person_id);
        const projects = (await exec.getQuery(`SELECT p.project_id, p.name, p.description, p.active,
            (SELECT COUNT(*) FROM task t WHERE t.org_id=p.org_id AND t.project_id=p.project_id
                AND t.status!='done' AND ${visible.sql}) AS open_count
            FROM task_project p WHERE p.org_id=? AND (? OR EXISTS (
                SELECT 1 FROM task_project_member m WHERE m.org_id=p.org_id AND m.project_id=p.project_id
                    AND m.person_id=? AND m.ended_at IS NULL))
            ORDER BY p.active DESC, p.name COLLATE NOCASE, p.project_id`,
            [...visible.params, org_id, Number(actor.admin), actor_person_id])).filter(p => !_denied(actor, p));
        if (!actor.admin) return {projects, can_manage: false, eligible: []};

        const readers = await _readersViaAsync(exec, org_id);
        const members = await exec.getQuery(`SELECT m.project_id, m.person_id, p.display_name,
            (SELECT COUNT(*) FROM task t WHERE t.org_id=m.org_id AND t.project_id=m.project_id
                AND t.assignee_person_id=m.person_id AND t.status!='done' AND ${visible.sql}) AS open_count
            FROM task_project_member m JOIN person p ON p.person_id=m.person_id
            WHERE m.org_id=? AND m.ended_at IS NULL ORDER BY p.display_name COLLATE NOCASE, p.person_id`,
            [...visible.params, org_id]);
        const byId = new Map(projects.map(p => [p.project_id, p]));
        for (const project of projects) project.members = [];
        for (const {project_id, ...member} of members) byId.get(project_id)?.members.push(member);
        for (const project of projects) {
            const current = new Set(project.members.map(m => m.person_id));
            project.eligible = readers.filter(r => !current.has(r.person_id) && !_denied(r, project)).map(_publicPerson);
        }
        return {projects, can_manage: true, eligible: readers.map(_publicPerson)};
    });
}

async function _saveViaAsync(exec, request, actor, project, now) {
    const {org_id} = request;
    const name = request.name === undefined ? project?.name : request.name;
    const description = request.description === undefined ? project?.description : request.description;
    const active = request.active === undefined ? project?.active ?? 1 : request.active;
    if (typeof name != "string" || !name.trim()) throw new Error("Enter a project name.");
    if (description != null && typeof description != "string") throw new Error("Enter a text description.");
    if (![true, false, 0, 1].includes(active)) throw new Error("Choose whether the project is active.");
    const next = {name: name.trim(), description: description?.trim() || null, active: Number(active)};
    const project_id = project?.project_id || utils.generateUUID(false);
    if (actor.denied.has(next.name) || (await exec.getQuery(`SELECT 1 FROM task_project
        WHERE org_id=? AND trim(name)=? COLLATE NOCASE AND project_id!=?`, [org_id, next.name, project_id])).length)
        throw new Error("That project name is unavailable. Choose a different name.");
    const changed = Object.keys(next).filter(k => next[k] !== project?.[k]);
    if (!changed.length) return {project_id};
    if (project) await exec.runCmd(`UPDATE task_project SET name=?, description=?, active=?, updated_at=?
        WHERE org_id=? AND project_id=?`, [next.name, next.description, next.active, now, org_id, project_id]);
    else await exec.runCmd(`INSERT INTO task_project (org_id, project_id, name, description, active, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?)`, [org_id, project_id, next.name, next.description, next.active, now, now]);
    return {project_id, action: project ? "updated" : "created", detail: {changed, active: next.active}};
}

async function _membershipViaAsync(exec, {org_id, actor_person_id, person_id, action}, project, now) {
    const {project_id} = project;
    if (typeof person_id != "string" || !person_id) throw new Error("Choose a team member.");
    const current = await _memberViaAsync(exec, org_id, project_id, person_id);
    if (action == "add_member") {
        const reader = await _readerViaAsync(exec, org_id, person_id);
        if (_denied(reader, project)) throw _forbidden();
        if (current) return {project_id};
        await exec.runCmd(`INSERT INTO task_project_member (membership_id, org_id, project_id, person_id, joined_at, added_by)
            VALUES (?,?,?,?,?,?)`, [utils.generateUUID(false), org_id, project_id, person_id, now, actor_person_id]);
        return {project_id, action: "member_added", subject_person_id: person_id};
    }
    if (!current) return {project_id};
    const open = await exec.getQuery(`SELECT 1 FROM task WHERE org_id=? AND project_id=? AND assignee_person_id=?
        AND archived_at IS NULL AND status!='done' LIMIT 1`, [org_id, project_id, person_id]);
    if (open.length) throw new Error("Reassign or finish this member's open tasks before removing them.");
    await exec.runCmd(`UPDATE task_project_member SET ended_at=?, ended_by=? WHERE org_id=? AND membership_id=?`,
        [now, actor_person_id, org_id, current.membership_id]);
    return {project_id, action: "member_removed", subject_person_id: person_id};
}

/** Change the project or its membership and append the audit entry atomically. */
exports.mutateAsync = async function(request) {
    const {org_id, actor_person_id, action} = request;
    if (!["create", "update", "add_member", "remove_member"].includes(action)) throw new Error("Unknown project action.");
    const project_id = await db.runInTransactionAsync(async exec => {
        const actor = await _readerViaAsync(exec, org_id, actor_person_id);
        if (!actor.admin) throw _forbidden();
        const project = action == "create" ? null : await _projectViaAsync(exec, org_id, request.project_id, actor);
        const result = action == "create" || action == "update" ?
            await _saveViaAsync(exec, request, actor, project, _now()) : await _membershipViaAsync(exec, request, project, _now());
        if (result.action) await audit.insertEntryViaAsync(exec, {
            org_id, actor_person_id, action: "task_project." + result.action, object_type: "task_project",
            object_ref: result.project_id, subject_person_id: result.subject_person_id, detail: result.detail
        }, await permissions.effectivePermissionsAsync(org_id, actor_person_id, _today(), exec));
        return result.project_id;
    });
    return {...await exports.listAsync({org_id, actor_person_id}), project_id};
}
