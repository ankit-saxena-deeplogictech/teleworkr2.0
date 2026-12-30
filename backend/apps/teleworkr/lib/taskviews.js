/**
 * TM-019. Private, named queries, scoped by the authenticated actor and org.
 * (C) 2026 TekMonks. All rights reserved.
 */
const utils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);
const visibility = require(`${TELEWORKR_CONSTANTS.LIBDIR}/taskvisibility.js`);

const text = max => value => typeof value == "string" && value.trim() && value.length <= max && !/[\x00-\x1F\x7F]/.test(value);
const flag = value => typeof value == "boolean";
const filterRules = {
    view: value => ["assigned", "created", "watching"].includes(value),
    status: value => Object.values(tasks.STATUS).includes(value),
    priority: value => Object.values(tasks.PRIORITIES).includes(value),
    project_id: text(128), project: text(256), assignee_person_id: text(128), created_by: text(128),
    q: text(200), due_date: value => typeof value == "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
        !value.startsWith("0000") && Number.isFinite(Date.parse(value)) &&
        new Date(value).toISOString().slice(0, 10) === value,
    overdue: flag, unfinished: flag, ungrouped: flag
};

// A view can never store result rows, permission overrides, a resolved "today"
// or display names from the team's directory.
function checkedQuery({filters, sort, direction}) {
    if (!filters || typeof filters != "object" || Array.isArray(filters) ||
        !["created", "updated", "due_date", "priority"].includes(sort) || !["asc", "desc"].includes(direction) ||
        Object.entries(filters).some(([key, value]) => !Object.hasOwn(filterRules, key) || !filterRules[key](value)) ||
        [filters.project_id, filters.project, filters.ungrouped].filter(Boolean).length > 1 ||
        (filters.due_date && filters.overdue)) throw new Error("Choose valid task filters.");
    return {filters, sort, direction};
}

exports.runAsync = async function(actor, request) {
    const {org_id, actor_person_id} = actor;
    const scope = await visibility.scopeAsync(org_id, actor_person_id);
    if (!scope.allowed) throw Object.assign(new Error("Task access is required."), {code: "forbidden"});
    const owner = [org_id, actor_person_id];
    const names = () => db.getQueryOrThrow(
        "SELECT view_id, name FROM task_saved_view WHERE org_id=? AND person_id=? ORDER BY name", owner);
    if (request.op == "list") return {views: await names()};
    if (request.op == "save") {
        if (!text(80)(request.name)) throw new Error("Enter a view name of up to 80 characters.");
        const name = request.name.trim(), query = checkedQuery(request);
        if (query.filters.project_id && !scope.projects.has(query.filters.project_id))
            throw new Error("Choose an available project.");
        const id = utils.generateUUID(false);
        await db.runInTransactionAsync(async exec => {
            const [{count, duplicate}] = await exec.getQuery(
                "SELECT count(*) AS count, max(name=?) AS duplicate FROM task_saved_view WHERE org_id=? AND person_id=?",
                [name, ...owner]);
            if (duplicate) throw new Error("Choose a different view name.");
            if (count >= 50) throw new Error("Remove a saved view before adding another.");
            await exec.runCmd("INSERT INTO task_saved_view(view_id, org_id, person_id, name, query_json) VALUES(?,?,?,?,?)",
                [id, ...owner, name, JSON.stringify(query)]);
        });
        return {views: await names(), view_id: id};
    }
    if (!["open", "delete"].includes(request.op) || !text(128)(request.view_id))
        throw new Error("Choose a saved view.");
    const key = "org_id=? AND person_id=? AND view_id=?", params = [...owner, request.view_id];
    if (request.op == "delete") {
        await db.runInTransactionAsync(async exec => {
            if ((await exec.getQuery(`SELECT 1 FROM legal_hold WHERE org_id=? AND person_id=? AND released_at IS NULL
                AND (entity IS NULL OR entity='task_saved_view') LIMIT 1`, owner)).length)
                throw new Error("A legal hold prevents removal of this view.");
            await exec.runCmd(`DELETE FROM task_saved_view WHERE ${key}`, params);
        });
        return {views: await names()};
    }
    const [saved] = await db.getQueryOrThrow(`SELECT query_json FROM task_saved_view WHERE ${key}`, params);
    if (!saved) throw new Error("This saved view is unavailable.");
    const query = checkedQuery(JSON.parse(saved.query_json));
    // Never drop a now-unavailable filter. A lost membership should narrow
    // the list to zero, even when this person has access to other work.
    return {query, ...await tasks.listTasksAsync({...actor, ...query, options: true})};
};
