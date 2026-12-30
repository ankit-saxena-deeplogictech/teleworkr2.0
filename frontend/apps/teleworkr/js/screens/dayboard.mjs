/**
 * C1 — the Day board. Now/next before what exists: rendered from a single call
 * to the dayboard API, which already assembled the clock, what it is bound to,
 * what is due, who needs you, presence, and the week.
 *
 * Clock in and out use the shell's shared action, confirmation and live timer.
 *
 * States this screen designs, per C1's spec panel: not clocked in, running,
 * break, no meetings today, nothing needs you (said warmly, nothing invented),
 * offline.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

import {localClock, localDate} from "../timezone.mjs";
import {trUI, englishSuffix, statusLabel, uiLanguage} from "../messages.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";
import {taskPicker} from "../../components/task-picker/task-picker.mjs";
import {gapFiller} from "../../components/gap-filler/gap-filler.mjs";
import {locale} from "../locale.mjs";
import {taskDue} from "../taskdue.mjs";

const API_DAYBOARD = "dayboard", API_CLOCK = "clock", API_TASKS = "tasks", API_WINDOWS = "windows", API_TIME = "time";

const BUCKET_ORDER = ["blocks_you", "needs_reply", "moved", "decided"];
const BUCKET_LABELS = {blocks_you: trUI("Blocks you"), needs_reply: trUI("Needs a reply"), moved: trUI("Moved"), decided: trUI("Decided")};
const TASK_STATUSES = {to_do: trUI("To do"), in_progress: trUI("In progress"), in_review: trUI("In review"),
    blocked: trUI("Blocked"), done: trUI("Done")};

const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});

/**
 * Renders the Day board into the given element.
 * @param {HTMLElement} root
 */
export async function render(root) {
    root.innerHTML = `<div class="page day-board">${states.loading({rows: 5})}</div>`;

    return _load(root, root.firstElementChild);
}

// The shell reuses #surface. A late Day response must not replace another screen.
async function _load(root, owner, background=false, isCurrent=() => true) {
    let board; try {
        const response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_DAYBOARD}`, "GET",
            {op: "board", ..._me()}, true);
        if (!response?.result) throw new Error(response?.reason || trUI("The server did not respond."));
        board = response;
    } catch (err) {
        if (!owner.isConnected || !isCurrent()) return;
        if (background) {states.toast({message: err.message}); return;}
        root.innerHTML = `<div class="page">${states.error({title: trUI("Couldn't load your day"),
            what: err.message, safe: trUI("Nothing you have recorded is affected."),
            reference: `C1-${Date.now().toString(36).toUpperCase().slice(-4)}`})}</div>`;
        states.bind(root, {retry: _ => render(root)});
        return;
    }

    if (!owner.isConnected || !isCurrent()) return;
    const [briefHtml, reconstructHtml, {shell}] = await Promise.all([
        _briefSectionHtml(board), _reconstructCardHtml(board), import("../shell.mjs")]);
    if (!owner.isConnected || !isCurrent()) return;

    const scope = owner.querySelector('[data-db-scope][aria-pressed="true"]')?.dataset.dbScope || "assigned";
    const focused = owner.contains(document.activeElement) && document.activeElement.dataset.db;
    root.innerHTML = `<div class="page day-board">
        ${_dayHeader(board, shell.projection)}
        ${board.task_summary ? `<div class="db-grid db-task-grid">
            ${_openTasks(board)}
            <section class="db-card db-tasks" aria-label="${trUI("Task summary")}">
                ${_tasksHtml(board.task_summary, scope, board.date)}
            </section>
        </div>` : ""}
        ${briefHtml}
        ${reconstructHtml}
        <div class="db-grid">
            ${_needsYou(board)}
            <div class="db-card" data-db-presence aria-live="polite">${_presence(board.presence)}</div>
        </div>
        ${_weekFooter(board)}
    </div>`;

    _wire(root, board);
    const card = root.querySelector("[data-db-presence]");
    const day = root.firstElementChild;
    // Keep keyboard focus after a confirmed clock change. Never take it back
    // from a dialog or someone who moved on while Day was loading.
    if (["clock", "pause", "resume"].includes(focused)) {
        const next = board.clock.state == "break" ? "resume" :
            (board.clock.running && focused != "clock" ? "pause" : "clock");
        day.querySelector(`[data-db="${next}"]`)?.focus();
    }
    day.querySelector('[data-db="clock"]')?.addEventListener("click", async event => {
        const button = event.currentTarget;
        if (button.getAttribute("aria-busy") == "true") return;
        button.setAttribute("aria-busy", "true");
        button.setAttribute("aria-disabled", "true");
        try {await shell.toggleClock(Boolean(board.clock.running));}
        finally {
            button.removeAttribute("aria-busy");
            button.removeAttribute("aria-disabled");
        }
    });
    _wireTasks(day, board, shell, scope);
    day.querySelector('[data-db="calendar"]')?.addEventListener("click", () => shell.setSurface("calendar"));
    let poll = 0, saving = false;
    day.querySelector('[data-db="complete"]')?.addEventListener("click", async event => {
        if (saving) return;
        ++poll;
        saving = true;
        try {await _markComplete(root, day, board, event.currentTarget);}
        finally {saving = false;}
    });
    day.addEventListener("clockrefresh", async () => {
        if (!day.isConnected || saving) return;
        const request = ++poll;
        let response;
        try {
            response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_DAYBOARD}`, "GET",
                {op: "presence", work: 1, ..._me()}, true);
        } catch { /* The rest of Day remains usable while live presence is down. */ }
        if (!day.isConnected || request != poll) return;
        card.innerHTML = _presence(response?.result && response.presence);
        if (response?.result && response.clock && _workChanged(board, response))
            await _load(root, day, true, () => request == poll);
    });
    root.querySelector('[data-db="reconstruct"]')?.addEventListener("click", async _ => {
        const changed = await gapFiller.open({date: board.clock.date || board.date});
        if (changed && day.isConnected) render(root);
    });
    _wireBrief(root, board);
    return board;
}

// ---------------------------------------------------------------------------
// sections
// ---------------------------------------------------------------------------

function _workChanged(board, next) {
    const task = board.working_on || board.last_task, current = next.working_on || next.last_task;
    return board.clock.state != next.clock.state || board.clock.date != next.clock.date ||
        board.clock.running?.entry_event_id != next.clock.running?.entry_event_id ||
        task?.task_ref != current?.task_ref || task?.status != current?.status;
}

function _completionButton(task, canEdit) {
    if (!task?.status) return "";
    if (task.status == "done") return `<button class="btn db-completed" data-db="complete" disabled>${trUI("Completed")}</button>`;
    return canEdit ? `<button class="btn pri" data-db="complete">${trUI("Mark complete")}</button>` : "";
}

function _dayHeader(board, projection) {
    const date = new Date(board.date).toLocaleDateString(uiLanguage,
        {weekday: "long", day: "numeric", month: "long", timeZone: "UTC"});
    const canPlan = projection?.tabs?.some(tab => tab.id === "calendar");
    const activity = [];
    if (board.meetings.reason !== "not_tracked") activity.push(trUI`${board.meetings.count} meetings`);
    if (board.focus.reason !== "not_tracked") activity.push(trUI`${board.focus.minutes}m focus`);
    return `<header class="db-card db-clockcard${board.clock.state === "break" ? " on-break" : ""}">
        <div class="db-intro">
            <div>
                <h2>${trUI("My day")}</h2>
                <time class="t2" datetime="${states.esc(board.date)}">${states.esc(date)}</time>
                ${activity.length ? `<div class="sm t2">${states.esc(activity.join(" · "))}</div>` : ""}
            </div>
            ${canPlan ? `<button class="db-link" data-db="calendar">${trUI("Calendar")} →</button>` : ""}
        </div>
        ${_workingOn(board, projection?.capabilities?.includes("task.edit"))}
    </header>`;
}

function _workingOn(board, canEdit) {
    const {clock, last_task: last, working_on: working} = board;
    const taskTitle = task => board.task_summary && !task.degraded
        ? `<button class="db-link" data-db-tasks="task" data-ref="${states.esc(task.task_ref)}">${states.esc(task.title || task.task_ref)}</button>`
        : states.esc(task.title || task.task_ref);
    const paused = clock.state === "break";
    const label = paused ? trUI("On a break") : clock.running ? trUI("Clocked in") : trUI("Time today");
    const control = `<div class="db-clock-control">
        <div>
            <span class="sm t2">${label}</span>
            <span class="mono" role="timer" aria-label="${trUI("Time today")}" data-db-time>${_hms(clock.today_total_seconds)}</span>
        </div>
        ${paused ? `<button class="btn pri" data-db="resume">${
            last?.task_ref && last.status !== "done" ? trUI("Resume working") : trUI("End break")}</button>` :
            `<button type="button" class="btn ${clock.running ? "" : "pri"}" data-db="clock">${clock.running ?
                trUI("Clock out") : trUI("Clock in")}</button>`}
    </div>`;

    if (!clock.running || paused) return control + (last ? `<div class="row wrap db-work">
        <div class="grow"><div class="up t3">${trUI("Timer stopped")} · ${states.esc(last.task_ref)}</div>
            <strong>${taskTitle(last)}</strong></div>${_completionButton(last, canEdit)}</div>` : "");

    const workingDetails = working ? `<div>
        <div class="up t3">${trUI("Working on")}</div>
        <h3>${taskTitle(working)}</h3>
        ${working.degraded ? "" : `<div class="t2 sm">${states.esc(working.task_ref)}${working.project ? ` · ${states.esc(working.project)}` : ""}${
            working.due_date ? ` · ${_deadline(working, board.date)}` : ""}</div>
            <div class="sm">${trUI`Timer running · ${states.esc(locale.formatDuration(working.session_seconds))} this session
                ${working.estimate_minutes ? trUI` · ${states.esc(locale.formatDuration(working.logged_seconds))} / ${
                    states.esc(locale.formatDuration(working.estimate_minutes*60))} est` : ""}`}</div>`}
    </div>` : "";

    return control + `<div class="db-work row wrap">
        ${workingDetails}
        <div class="row wrap">
            ${board.task_summary ? `<button class="btn" data-db="switch">${working ? trUI("Switch task") : trUI("Choose a task")}</button>` : ""}
            <button class="btn" data-db="pause">${trUI("Break")}</button>
            ${_completionButton(working, canEdit)}
        </div>
    </div>`;
}

function _deadline(task, today) {
    const {label, date, short, overdue} = taskDue(task, today);
    if (!date) return `<span class="t2">${states.esc(label)}</span>`;
    const tone = overdue ? "db-overdue" : task.due_date === today ? "db-today" : "t2";
    return `<time class="${tone}" datetime="${states.esc(task.due_date)}" title="${states.esc(date)}">
        ${states.esc(label)}${short === label ? "" : ` · ${states.esc(short)}`}</time>`;
}

// The queue is always personal, even when the summary is switched to all accessible work.
function _openTasks(board) {
    const {queue, assigned} = board.task_summary;
    const due = board.due_today;
    const heading = due?.count || due?.overdue_count ? trUI("Needs attention") : trUI("Next up");
    // Merge the two previews by reference. The queue is ordered by due date and
    // includes future work only when all of today's assignments already fit.
    const tasks = new Map(queue.rows.map(row => [row.task_ref, row]));
    for (const row of due?.rows || []) tasks.set(row.task_ref, {...row, due_date: board.date});

    return `<section class="db-card db-upcoming" aria-label="${trUI("My open tasks")}">
        <div class="db-section-head">
            <h3>${heading}</h3>
            <button class="db-link" data-db-tasks="queue">${trUI("My open tasks")} · ${queue.total} →</button>
        </div>
        ${[...tasks.values()].map(task => _taskRowHtml(task, board.date)).join("") ||
            `<p class="sm t2">${trUI("No unfinished assignments.")}</p>`}
        ${due ? `<div class="db-deadlines">
            <button class="db-link" data-db-tasks="due">${trUI("Due today")} · ${due.count}</button>
            <button class="db-link${due.overdue_count ? " db-overdue" : ""}" data-db-tasks="overdue">${trUI("Overdue")} · ${due.overdue_count}</button>
        </div>
        ${assigned.statuses.blocked ? `<div class="xs t2">${trUI("Due includes blocked tasks. Overdue excludes them.")}</div>` : ""}` : ""}
    </section>`;
}

function _tasksHtml(summary, scope, today) {
    const {total, statuses, recent} = summary[scope];
    const views = {assigned: trUI("Assigned to me"), all: trUI("All accessible")};
    return `<div class="db-section-head">
        <h3>${trUI("Task summary")}</h3>
        <div class="tk-chips" role="group" aria-label="${trUI("View")}">
            ${Object.entries(views).map(([key, label]) => `<button class="tk-chip${key == scope ? " on" : ""}"
                data-db-scope="${key}" aria-pressed="${key == scope}">${label}</button>`).join("")}
        </div>
    </div>
    <div class="db-task-counts">${Object.entries({all: trUI("Total"), ...TASK_STATUSES}).map(([key, label]) =>
        `<button data-db-tasks="status" data-status="${key}">
            <span class="t2">${label}</span><b>${key == "all" ? total : statuses[key]}</b>
        </button>`).join("")}</div>
    <button class="db-link" data-db-tasks="recent">${trUI("Recently updated")} →</button>
    ${recent.map(task => _taskRowHtml(task, today, true)).join("") || `<p class="sm t3">${trUI("No tasks yet")}</p>`}`;
}

function _taskRowHtml(task, today, recent=false) {
    const updated = recent && localDate(task.updated_at);
    const when = recent ? `<span class="t2">${states.esc(updated === today ? trUI("Today") :
        new Date(updated).toLocaleDateString(uiLanguage, {day: "numeric", month: "short", timeZone: "UTC"}))}
        · ${states.esc(locale.formatTime(task.updated_at))}</span>` : _deadline(task, today);
    return `<button class="db-task-line" data-db-tasks="task" data-ref="${states.esc(task.task_ref)}">
        <strong>${states.esc(task.title)}</strong>
        <span class="db-task-meta">
            <span class="t2">${states.esc(TASK_STATUSES[task.status])} · ${states.esc(task.task_ref)}</span>
            ${when}
        </span>
    </button>`;
}

function _wireTasks(day, board, shell, scope) {
    const list = (filters, sort, direction) => shell.setSurface("tasks", {type: "filters", filters, sort, direction});
    day.addEventListener("click", event => {
        const button = event.target.closest("[data-db-scope], [data-db-tasks]");
        if (!button) return;
        const {dbScope, dbTasks, status, ref} = button.dataset;
        if (dbScope && dbScope != scope) {
            scope = dbScope;
            const card = day.querySelector(".db-tasks");
            card.innerHTML = _tasksHtml(board.task_summary, scope, board.date);
            card.querySelector('[aria-pressed="true"]').focus({preventScroll: true});
        }
        switch (dbTasks) {
            case "task": return shell.setSurface("tasks", {type: "task", id: ref});
            case "due": return list({view: "assigned", due_date: board.date, unfinished: true});
            case "overdue": return list({view: "assigned", overdue: true});
            case "status": return list({view: scope, status});
            case "queue": return list({view: "assigned", unfinished: true}, "due_date", "asc");
            case "recent": return list({view: scope}, "updated", "desc");
        }
    });
}

/**
 * C3, narrowed to the one real signal this app has (the timer, against the
 * declared window) — omitted entirely when there's no window or no gaps,
 * never shown with a hollow "0 gaps" state.
 */
async function _reconstructCardHtml(board) {
    if (board.clock.state == "not_clocked_in") return "";
    let response; try {
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_TIME}`, "GET",
            {op: "gaps", entry_date: board.clock.date || board.date, ..._me()}, true);
    } catch (err) {response = null;}
    if (!response?.result || !response.window || !response.gaps.length) return "";

    return `<div class="db-card" style="border-color:var(--dawn)">
        <div class="row" style="justify-content:space-between;align-items:center">
            <div><div class="up t3">${trUI("Reconstruct my day")}</div>
                <p class="t2 sm" style="margin-top:4px">${trUI`${response.gaps.length} gap${englishSuffix(response.gaps.length)} the timer doesn't cover today.`}</p></div>
            <button class="btn sm" data-db="reconstruct">${trUI("Open")}</button>
        </div>
    </div>`;
}

function _needsYou(board) {
    const items = board.needs_you.items;
    if (!items.length) return `<div class="db-card">
        <div class="up t3">${trUI("Needs you")}</div>
        <p class="t2 sm" style="margin-top:8px">${trUI("Nothing needs you right now. Enjoy the quiet.")}</p>
    </div>`;

    return `<div class="db-card">
        <div class="up t3">${trUI("Needs you")}</div>
        <div class="db-list">${items.map(item => `<div class="db-row">
            <span class="db-dot ${item.other_availability?.online_now?"awake":""}"></span>
            <div class="grow">
                <div class="sm">${states.esc(item.action ? statusLabel(item.action.replace(/^task\./, "").replaceAll("_", " ")) :
                    BUCKET_LABELS[item.bucket] || item.bucket)}${item.task_ref?` · ${states.esc(item.task_ref)}`:""}</div>
                <div class="xs t3">${states.esc(item.by_name)} · ${states.esc(_ago(item.at))}</div>
            </div>
        </div>`).join("")}</div>
    </div>`;
}

// ---------------------------------------------------------------------------
// B4 — the full daily brief card. A one-shot arrival card, not a screen: the
// same backlog "Needs you" already shows capped to five, here in full, once
// per day, dismissible, never blocking.
// ---------------------------------------------------------------------------

const _briefDismissKey = board => `teleworkr_brief_dismissed_${board.date}`;

function _taskAlertsHtml(brief) {
    const alerts = (brief.notifications || []).filter(n => n.task_ref).reverse();
    if (!alerts.length) return "";
    return `<details class="grow" ${alerts.length <= 3 ? "open" : ""}>
        <summary class="sm">${trUI("Notifications")} · ${alerts.length}</summary>
        ${alerts.map(n => `<button class="db-task-line" data-db-tasks="task" data-ref="${states.esc(n.task_ref)}">
            <strong>${states.esc(n.label)}</strong>
            <span class="db-task-meta t2">
                <span>${states.esc(n.task_ref)}</span><span>${states.esc(_ago(n.raised_at))}</span>
            </span>
        </button>`).join("")}
    </details>`;
}

async function _briefSectionHtml(board) {
    if (board.clock.state == "not_clocked_in") return "";

    let dismissed = false;
    try {dismissed = sessionStorage.getItem(_briefDismissKey(board)) == "1";} catch (err) {}
    if (dismissed) return `<div class="row" style="justify-content:flex-end">
        <button class="btn sm" data-b4="reopen">${trUI("↺ Brief dismissed — reopen")}</button>
    </div>`;

    const {shell} = await import("../shell.mjs");
    const myName = shell.projection?.person?.display_name;
    const brief = board.brief;
    const alerts = _taskAlertsHtml(brief);

    if (brief.state == "quiet") return `<div class="row" style="justify-content:space-between;align-items:center">
        ${alerts || `<span class="t2 sm">${trUI("Quiet night — nothing came in while you were away.")}</span>`}
        <button class="btn sm" data-b4="dismiss">${trUI("Dismiss")}</button>
    </div>`;

    if (brief.state == "chronological") return `<div class="db-card">
        <div class="row wrap" style="justify-content:space-between;align-items:flex-start;gap:10px">
            <div>
                <div class="up t3">${states.esc(_greeting(myName))}</div>
                <p class="t2 sm" style="margin-top:4px">${trUI`${brief.items.length} thing${englishSuffix(brief.items.length)} while you were away, in time order —
                    your working hours aren't declared, so ranking by who's awake isn't available.`}
                    <button type="button" data-b4="declare-window" class="db-link">${trUI("Declare them")}</button>.</p>
            </div>
            <button class="btn sm" data-b4="dismiss">${trUI("Dismiss")}</button>
        </div>
        ${alerts}
        <div class="db-list" style="margin-top:12px">${brief.items.map(_briefRowHtml).join("")}</div>
    </div>`;

    const topSuggestion = brief.suggested_order?.[0];
    const topItem = topSuggestion ? brief.items.find(item => item.task_ref == topSuggestion.task_ref) : null;
    const overlapLine = topItem?.by_person_id ? await _overlapLineFor(board, topItem, shell) : null;

    return `<div class="db-card">
        <div class="row wrap" style="justify-content:space-between;align-items:flex-start;gap:10px">
            <div>
                <div class="up t3">${states.esc(_greeting(myName))}</div>
                <h3 style="margin-top:6px">${trUI`${brief.items.length} thing${englishSuffix(brief.items.length)} while you were away`}</h3>
                <p class="t2 sm">${trUI`clocked in at ${states.esc(_clockTime(board.clock.running?.started_at))}`}</p>
            </div>
            <div class="row" style="gap:8px">
                <button class="btn sm" data-b4="dismiss">${trUI("Dismiss")}</button>
                ${topSuggestion ? `<button class="btn sm pri" data-b4="start" data-task="${states.esc(topSuggestion.task_ref)}">
                    ${trUI`Start on ${states.esc(topSuggestion.task_ref)}`}</button>` : ""}
            </div>
        </div>
        <div class="db-grid db-grid-brief" style="margin-top:14px">
            <div>${BUCKET_ORDER.map(bucket => _bucketSectionHtml(brief, bucket)).join("")}${alerts}</div>
            <div>
                <div class="db-card" style="padding:12px">
                    <div class="up t3">${trUI("Today at a glance")}</div>
                    <p class="sm" style="margin-top:6px">${states.esc(_glanceLine(board))}</p>
                    ${overlapLine ? `<p class="sm t3" style="margin-top:4px">${states.esc(overlapLine)}</p>` : ""}
                </div>
                ${brief.suggested_order?.length ? `<div class="db-card" style="margin-top:10px;padding:12px">
                    <div class="up t3">${trUI("Suggested order")}</div>
                    <ol class="sm" style="margin-top:8px;padding-left:18px">${brief.suggested_order.map((suggestion, index) =>
                        `<li data-b4-suggestion="${index}" style="margin-top:4px">${states.esc(suggestion.action)}
                            <button class="btn sm" data-b4="not-useful" style="margin-left:6px;padding:1px 6px">${trUI("Not useful")}</button></li>`).join("")}
                    </ol>
                </div>` : ""}
            </div>
        </div>
    </div>`;
}

function _bucketSectionHtml(brief, bucket) {
    const items = brief.items.filter(item => item.bucket == bucket);
    if (!items.length) return "";
    return `<div style="margin-bottom:14px">
        <div class="up t3">${states.esc(BUCKET_LABELS[bucket])}</div>
        <div class="db-list">${items.map(_briefRowHtml).join("")}</div>
    </div>`;
}

function _briefRowHtml(item) {
    return `<div class="db-row">
        <span class="db-dot ${item.other_availability?.online_now?"awake":""}"></span>
        <div class="grow">
            <div class="sm">${states.esc(item.why)}</div>
            <div class="xs t3">${states.esc(item.by_name)}${item.task_ref?` · ${states.esc(item.task_ref)}`:""} · ${states.esc(_ago(item.at))}</div>
        </div>
    </div>`;
}

function _glanceLine(board) {
    const parts = [board.meetings.reason=="not_tracked" ? trUI("Meetings not tracked yet") : trUI`${board.meetings.count} meetings`];
    // The brief also tracks watched tasks. Use the owner's Day counts here.
    const blocked = board.task_summary?.assigned.statuses.blocked;
    if (blocked) parts.push(trUI`${blocked} of your tasks blocked`);
    if (board.due_today) parts.push(trUI`${board.due_today.count} due today`);
    if (board.due_today?.overdue_count) parts.push(trUI`${board.due_today.overdue_count} overdue`);
    return parts.join(" · ");
}

/** A real, computed fact or nothing — never a fabricated meeting/overlap guess. */
async function _overlapLineFor(board, topItem, shell) {
    const myId = shell.projection?.person?.person_id;
    if (!myId) return null;
    let response; try {
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_WINDOWS}`, "GET",
            {op: "team_overlap", person_ids: [myId, topItem.by_person_id], date: board.date, ..._me()}, true);
    } catch (err) {response = null;}
    if (!response?.result || !response.span) return null;
    return trUI`Your overlap with ${topItem.by_name} closes at ${_minutesToClock(response.span.to)}.`;
}

function _greeting(name) {
    const hour = Number(localClock(Date.now()/1000).slice(0, 2));
    const part = hour < 12 ? trUI("morning") : hour < 18 ? trUI("afternoon") : trUI("evening");
    return trUI`Good ${part}${name ? `, ${name}` : ""}`;
}

const _clockTime = epochSeconds => epochSeconds ? locale.formatTime(epochSeconds) : "—";
const _minutesToClock = epochMinutes => locale.formatTime(epochMinutes*60);

function _wireBrief(root, board) {
    root.querySelector('[data-b4="dismiss"]')?.addEventListener("click", _ => {
        try {sessionStorage.setItem(_briefDismissKey(board), "1");} catch (err) {}
        render(root);
    });
    root.querySelector('[data-b4="reopen"]')?.addEventListener("click", _ => {
        try {sessionStorage.removeItem(_briefDismissKey(board));} catch (err) {}
        render(root);
    });
    root.querySelector('[data-b4="declare-window"]')?.addEventListener("click", async _ => {
        const {shell} = await import("../shell.mjs"); shell.setSurface("windows");
    });
    root.querySelector('[data-b4="start"]')?.addEventListener("click", async _ => {
        const taskRef = root.querySelector('[data-b4="start"]').getAttribute("data-task");
        const switched = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_CLOCK}`, "GET",
            {op: "switch", task_ref: taskRef, ..._me()}, true);
        if (!switched?.result) {states.toast({message: switched?.reason || trUI("Could not switch the clock.")}); return;}
        states.toast({message: trUI`Clock moved to ${taskRef}.`});
        await _refreshClock();
    });
    for (const button of root.querySelectorAll('[data-b4="not-useful"]'))
        button.addEventListener("click", _ => button.closest("li")?.remove());
}

function _presence(p) {
    const title = `<div class="up t3">${trUI("Around now")}</div>`;
    if (!p?.counts) return `${title}<p class="t2">${trUI("Live status unavailable")}</p>`;
    const labels = {working: trUI("Working"), break: trUI("Break"),
        not_clocked_in: trUI("Not Clocked In"), offline: trUI("Offline")};
    return `${title}
        <p style="margin-top:8px"><span class="mono" style="font-size:18px">${p.online}</span>
            <span class="t2"> ${trUI`of ${p.total} online`}</span></p>
        <div class="row wrap" style="gap:6px;margin-top:8px">
            ${Object.entries(labels).map(([key,label]) => `<span class="chip" data-status="${key}">${label} · ${p.counts[key]}</span>`).join("")}
        </div>
        ${p.online ? `<p class="t2 sm" style="margin-top:8px">${trUI("Working")} · ${p.sample.map(person =>
            states.esc(person.display_name || trUI("someone"))).join(", ")}${p.online > p.sample.length ? ` +${p.online - p.sample.length}` : ""}</p>` : ""}`;
}

function _weekFooter(board) {
    const week = board.week;
    return `<div class="db-card db-week">
        <span>${trUI`Week · ${states.esc(locale.formatDuration(week.logged_seconds))} / ${states.esc(locale.formatDuration(week.target_seconds))}`}</span>
        <button class="btn push" data-db="timesheet">${trUI("Open timesheet →")}</button>
    </div>`;
}

// ---------------------------------------------------------------------------
// actions
// ---------------------------------------------------------------------------

function _wire(root, board) {
    root.querySelector('[data-db="pause"]')?.addEventListener("click", _ => _pause());
    root.querySelector('[data-db="resume"]')?.addEventListener("click", _ => _resume(board));
    root.querySelector('[data-db="switch"]')?.addEventListener("click", _ => _switchTask());
    root.querySelector('[data-db="timesheet"]')?.addEventListener("click", async _ => {
        const {shell} = await import("../shell.mjs");
        shell.setSurface("timesheet");
    });
}

async function _refreshClock() {
    const {shell} = await import("../shell.mjs");
    await shell.refreshClock();
}

async function _pause() {
    const response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_CLOCK}`, "GET",
        {op: "break_start", ..._me()}, true);
    if (!response?.result) {states.toast({message: response?.reason || trUI("Could not start a break.")}); return;}
    states.toast({message: trUI("On a break. The clock stopped.")});
    await _refreshClock();
}

async function _resume(board) {
    const resumeTask = board.last_task?.status == "done" ? null : board.last_task?.task_ref || null;
    const response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_CLOCK}`, "GET",
        {op: "break_end", resume_task_ref: resumeTask, ..._me()}, true);
    if (!response?.result) {states.toast({message: response?.reason || trUI("Could not end the break.")}); return;}
    states.toast({message: response.resumed ? trUI("Back to work.") : trUI("Break ended. Clock in to start tracking time.")});
    await _refreshClock();
}

async function _markComplete(root, day, board, button) {
    const task = board.working_on || board.last_task;
    if (!task?.task_ref || task.status == "done" || button.disabled) return;
    const taskRef = task.task_ref;
    button.disabled = true;
    button.textContent = trUI("Saving…");
    button.setAttribute("aria-busy", "true");
    let response;
    try {
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_TASKS}`, "GET",
            {op: "update", task_ref: taskRef, changes: {status: "done"}, ..._me()}, true);
    } catch { /* A lost reply may still have committed. Reconcile with the board below. */ }
    if (!day.isConnected) {
        root.querySelector(".day-board")?.dispatchEvent(new Event("clockrefresh"));
        return;
    }
    const confirmed = response?.result && response.task?.task_ref == taskRef && response.task.status == "done";
    if (confirmed) {
        button.textContent = trUI("Completed");
        button.className = "btn db-completed";
        button.removeAttribute("aria-busy");
    }
    // Keep the confirmed state visible while refreshing counts and the clock.
    const fresh = await _load(root, day, true);
    const current = fresh?.working_on || fresh?.last_task;
    if (!fresh && !day.isConnected) return;
    if (confirmed || (current?.task_ref == taskRef && current.status == "done")) {
        states.toast({message: trUI`${taskRef} marked complete.`});
    } else {
        button.disabled = false;
        button.removeAttribute("aria-busy");
        button.textContent = trUI("Mark complete");
        states.toast({message: response?.reason || trUI("Could not update the task.")});
    }
}

/** C1: the clock is bound to a task through the shared picker — one overlay,
 *  used by the Day board and the Tasks screen alike. */
async function _switchTask() {
    let response;
    try {
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_TASKS}`, "GET",
            {op: "list", filters: {}, page_size: 200, ..._me()}, true);
    } catch (err) {response = null;}
    if (!response?.result) {states.toast({message: response?.reason || trUI("Could not load tasks.")}); return;}
    const open = (response.rows || []).filter(task => task.status != "done" && task.status != "blocked");
    if (!open.length) {states.toast({message: trUI("No open tasks to switch to. Create one in Tasks.")}); return;}

    const taskRef = await taskPicker.pick({title: trUI("Switch the clock to"), tasks: open});
    if (!taskRef) return;

    const prefs = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_CLOCK}`, "GET",
        {op: "preferences", ..._me()}, true).catch(_ => null);
    if (prefs?.confirm_before_switch !== false) {
        const confirmed = await states.confirmAction({title: trUI`Switch the clock to ${taskRef}?`, confirmLabel: trUI("Switch")});
        if (!confirmed) return;
    }

    const switched = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_CLOCK}`, "GET",
        {op: "switch", task_ref: taskRef, ..._me()}, true);
    if (!switched?.result) {states.toast({message: switched?.reason || trUI("Could not switch the clock.")}); return;}
    states.toast({message: trUI`Clock moved to ${taskRef}.`});
    await _refreshClock();
}

// ---------------------------------------------------------------------------

const _hms = total => {
    const h = Math.floor(total/3600), m = Math.floor((total%3600)/60), s = Math.floor(total%60);
    return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`;
};
const _ago = epochSeconds => {
    if (!epochSeconds) return "";
    const minutes = Math.max(0, Math.round((Date.now()/1000 - epochSeconds) / 60));
    if (minutes < 60) return trUI`${minutes}m ago`;
    const hours = Math.round(minutes/60);
    return hours < 24 ? trUI`${hours}h ago` : trUI`${Math.round(hours/24)}d ago`;
};
