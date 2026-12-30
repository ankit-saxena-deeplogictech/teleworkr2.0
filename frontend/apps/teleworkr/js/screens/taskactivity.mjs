/** D2 activity is a projection of the readable events and comments. Never
 * infer historical ownership from the current task or consult the audit log.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {trUI, uiLanguage} from "../messages.mjs";
import {states} from "../states.mjs";
import {userZone} from "../timezone.mjs";
import {fullDate} from "../displaydate.mjs";

const {esc} = states;
const fields = {title: trUI("Title"), description: trUI("Description"), project: trUI("Project"), project_id: trUI("Project"),
    due_date: trUI("Due date"), priority: trUI("Priority"), estimate_minutes: trUI("Estimate (minutes)"),
    due_time_minutes: trUI("Due time"), recurring_rule: trUI("Recurrence")};

function ago(epoch) {
    const minutes = Math.max(0, Math.round((Date.now()/1000 - epoch) / 60));
    if (minutes < 60) return trUI`${minutes}m ago`;
    const hours = Math.round(minutes/60);
    return hours < 24 ? trUI`${hours}h ago` : trUI`${Math.round(hours/24)}d ago`;
}

export function timestamp(epoch, relative=false) {
    const date = new Date(epoch * 1000);
    if (epoch == null || !Number.isFinite(date.getTime())) return trUI("Unknown");
    const full = date.toLocaleString(uiLanguage, {timeZone: userZone(), dateStyle: "medium", timeStyle: "long"});
    const exact = `<time datetime="${date.toISOString()}">${esc(full)}</time>`;
    return relative ? `<details class="tk-when"><summary title="${esc(full)}">${ago(epoch)}</summary>${exact}</details>` : exact;
}

function payload(detail) {
    if (typeof detail != "string") return detail || {};
    try {return JSON.parse(detail) || {};} catch {return {};}
}

function describe(event, names, statuses, priorityLabel) {
    const data = payload(event.detail);
    const owner = id => id === null ? trUI("Unassigned") :
        esc(Object.hasOwn(names, id) && names[id] || trUI("Unknown"));
    const status = value => esc(statuses[value] || trUI("Unknown"));
    const field = (key, value) => {
        if (value === undefined) return trUI("Unknown");
        if (value === null || value === "") return trUI("Not set");
        if (key == "priority") return esc(priorityLabel(value));
        if (key == "due_date") return fullDate(value) || trUI("Unknown");
        if (key == "due_time_minutes" && Number.isInteger(value))
            return [Math.floor(value/60), value%60].map(part => String(part).padStart(2, "0")).join(":");
        return esc(value);
    };
    switch (event.action) {
        case "task.created":
            return `${trUI("Created")} ${esc(data.title)}<div>${trUI("Initial assignee")} · ${owner(data.assignee_person_id)}</div>`;
        case "task.assigned":
            return `${trUI("Assignee")} · ${owner(data.from)} → ${owner(data.to)}`;
        case "task.status_changed":
            return `${trUI("Status")} · ${status(data.from)} → ${status(data.to)}${data.reason ? `<div>${esc(data.reason)}</div>` : ""}`;
        case "task.updated": {
            const keys = Array.isArray(data.changed) ? data.changed.filter(key => Object.hasOwn(fields, key)) : [];
            return keys.map(key => {
                const before = field(key, data.from?.[key]), after = field(key, data.to?.[key]);
                return key == "description" ? `<details><summary>${fields[key]}</summary>
                    <div class="tk-text">${trUI("Before")} · ${before}</div>
                    <div class="tk-text">${trUI("After")} · ${after}</div></details>` :
                    `<div>${fields[key]} · ${before} → ${after}</div>`;
            }).join("") || trUI("Updated");
        }
        case "task.subtask_added": return `${trUI("Subtask added")} ${esc(data.subtask)}`;
        case "task.file_added":
        case "task.file_removed": {
            const label = event.action == "task.file_added" ? trUI("File added") : trUI("File removed");
            return `${label} · ${esc(data.media_type)} · ${esc(data.size_bytes)} B · ${esc(data.file_id?.slice(0, 8))}`;
        }
        case "task.unblocked": return `${trUI("Unblocked")} ${esc(data.blocker)}`;
        default: return trUI("Task activity");
    }
}

/** Show a comment body once, even if a comment reference also appears in events. */
export function taskActivity(detail, statuses, priorityLabel) {
    const comments = new Map((detail.comments || []).map(row => [row.task_comment_id, row]));
    const events = (detail.events || []).filter(event => {
        if (!["task.commented", "task.comment_added"].includes(event.action)) return true;
        const data = payload(event.detail);
        return !comments.has(data.task_comment_id || data.comment_id);
    });
    const timeline = [...events, ...comments.values()].reverse().sort((a, b) => b.created_at - a.created_at);
    return timeline.map(row => {
        const comment = !!row.task_comment_id;
        const actor = row.display_name || (comment || row.actor_person_id ? trUI("Unknown") : trUI("System"));
        return `<div class="${comment ? "tk-comment" : "tk-event"} sm">
            <div class="tk-byline t3 xs">${esc(actor)} · ${timestamp(row.created_at, true)}</div>
            ${comment ? `<div class="tk-text">${esc(row.body)}</div>` :
                describe(row, detail.assignee_names || {}, statuses, priorityLabel)}
        </div>`;
    }).join("") || trUI("No activity yet.");
}
