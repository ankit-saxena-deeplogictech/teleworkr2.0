/**
 * POST /apps/teleworkr/v1/tasks. The registry binds id and org to the bearer.
 * TM-022 uses the same task service as the list, drawer and project screens.
 * (C) 2026 TekMonks. All rights reserved.
 */
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);

const envelope = ["op", "id", "org"];
const allowed = (object, fields) => object && typeof object == "object" &&
    !Array.isArray(object) && Object.keys(object).every(key => fields.includes(key));
const text = value => typeof value == "string" && !!value.trim();
const failure = (code, reason) => ({...CONSTANTS.FALSE_RESULT, code, reason, retryable: code == "unavailable"});
const invalid = () => failure("invalid_request", "Check the task request fields.");
const denied = () => failure("forbidden", "Permission denied. You cannot access this task.");
const validations = new Set(["due_date must be a valid calendar date (YYYY-MM-DD).",
    "That assignee is unavailable. Choose a current team member with task access.",
    "This project is inactive. Choose an active project."]);

exports.doService = async (request, service) => {
    if (service?.req?.method && service.req.method != "POST") return invalid();
    if (!text(request?.id) || !text(request.org)) return invalid();
    try {
        const person = await spine.getPersonByEmailAsync(request.id.toLowerCase());
        if (!person) return denied();
        const actor = {org_id: request.org, actor_person_id: person.person_id};
        if (request.op === "list") return await list(actor, request);
        if (request.op === "create") return await create(actor, request);
        return invalid();
    } catch (err) {
        if (err.decision || err.code == "forbidden") return denied();
        if (["idempotency_conflict", "not_found"].includes(err.code)) return failure(err.code, err.message);
        if (validations.has(err.message)) return failure("invalid_request", err.message);
        LOG.error(`Task API v1 failed: ${err.code || err.name}`);
        return failure("unavailable", "The task service is unavailable. Try again.");
    }
};

async function list(actor, request) {
    const {page=1, page_size=50, filters={}} = request;
    if (!allowed(request, [...envelope, "page", "page_size", "filters"]) ||
        !Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(page_size) ||
        page_size < 1 || page_size > 200 || !Number.isSafeInteger(page*page_size) ||
        !allowed(filters, ["view", "status", "project_id", "q"]) ||
        (filters.view !== undefined && !["assigned", "created"].includes(filters.view)) ||
        (filters.status !== undefined && !Object.values(tasks.STATUS).includes(filters.status)) ||
        (filters.project_id !== undefined && !text(filters.project_id)) ||
        (filters.q !== undefined && (!text(filters.q) || filters.q.length > 200))) return invalid();
    const {rows, total} = await tasks.listTasksAsync({...actor, page, page_size, filters,
        sort: "created", direction: "asc", preview: true});
    return {...CONSTANTS.TRUE_RESULT, page, page_size, total, next_page: page*page_size < total ? page+1 : null,
        rows: rows.map(({task_ref, title, status, priority, due_date, project_id}) =>
            ({task_ref, title, status, priority, due_date, project_id}))};
}

async function create(actor, request) {
    const {task, idempotency_key} = request;
    if (!allowed(request, [...envelope, "task", "idempotency_key"]) ||
        typeof idempotency_key != "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(idempotency_key) ||
        !allowed(task, ["title", "description", "due_date", "assignee_person_id", "project_id", "priority"]) ||
        !text(task.title) || (task.description != null && typeof task.description != "string") ||
        (task.priority !== undefined && !Object.values(tasks.PRIORITIES).includes(task.priority)) ||
        (task.due_date != null && !text(task.due_date)) ||
        (task.project_id != null && !text(task.project_id)) ||
        (task.assignee_person_id != null && !text(task.assignee_person_id))) return invalid();
    const row = await tasks.createTaskAsync({...task, ...actor}, {idempotency_key});
    return {...CONSTANTS.TRUE_RESULT, task: {task_ref: row.task_ref}, replayed: !!row.replayed};
}
