/**
 * course-card — one row of the P2 catalogue, and the states it can be in.
 *
 * The catalogue's ordering is the whole design: what you must do first, then
 * what you could. This card renders both bands, but the required band's rows
 * carry what obligation they come from — "statutory, India, refreshed
 * annually" is a reason a person can act on; "because HR said so" is not.
 *
 * States: not_started · in_progress (Resume) · passed · locked (names the
 * prerequisite — not built yet, and it says so rather than showing a dead
 * disabled button).
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {localDate} from "../../js/timezone.mjs";
import {trUI, englishSuffix, statusLabel} from "../../js/messages.mjs";
import {states} from "../../js/states.mjs";
import {locale} from "../../js/locale.mjs";

const _esc = states.esc;

/**
 * Render both lists with consistent duration and progress details.
 * @param {object} row The required row from the catalogue API
 * @returns {string} HTML
 */
function card(row) {
    const due = row.effective_due || row.due_date;
    const logged = row.logged_seconds && row.logged_seconds < 60 ? row.logged_seconds + " " + (row.logged_seconds == 1 ? trUI("second") : trUI("seconds")) :
        locale.formatDuration(row.logged_seconds || 0);
    const overdue = row.state != "passed" && due && due < localDate();
    return `<div class="cc-card ${overdue ? "overdue" : ""}" data-cc="row">
        <div class="cc-top">
            <span class="cc-kind">${_esc(statusLabel(row.kind || "required"))}</span>
            ${due ? `<span class="cc-due ${overdue ? "late" : ""}">${trUI`Due ${_esc(due)}${row.leave_days ?
                trUI` · paused ${row.leave_days}d for leave` : ""}`}</span>` : ""}
            <span class="push"></span>
            <span class="cc-rule">${_esc(row.source_rule || row.recommendation_reason || row.reason?.replaceAll("_"," ") || trUI("Assigned"))}</span>
        </div>
        <div class="cc-body">
            <div class="grow">
                <h3><button class="cc-title" data-cc="details" data-course="${_esc(row.course_code)}">${_esc(row.title)}</button></h3>
                <p class="t2 sm">${trUI`${row.modules_total} module${englishSuffix(row.modules_total)} · ${
                    row.minutes != null ? trUI`~${row.minutes} min · ` : ""}${row.validity_years ?
                    trUI`Certificate valid for ${row.validity_years}y · ` : ""}${
                    row.logged_seconds ? trUI`${logged} logged · ` : ""}${
                    _progressLabel(row)}`}</p>
            </div>
            ${row.state == "passed" ? "" : `<button class="btn sm" data-cc="details" data-course="${_esc(row.course_code)}">${trUI("Details")}</button>`}
            ${_cta(row)}
        </div>
        ${row.modules_total ? `<div class="cc-bar"><span style="width:${Math.round(
            (row.modules_done||0) / row.modules_total * 100)}%"></span></div>` : ""}
    </div>`;
}

// A catalogue course can be optional generally and required for this learner.
const required = row => card(row.kind == "optional" ? {...row, kind: "required"} : row);

function recommended(row) {
    return card({...row, modules_total: row.modules_total ?? row.modules,
        source_rule: trUI(row.recommendation_reason) || trUI("Available to you")});
}

const _progressLabel = row => {
    switch (row.state) {
        case "passed": return trUI("Passed — certificate issued");
        case "in_progress": return trUI`In progress · ${row.modules_done} of ${row.modules_total}`;
        default: return trUI`Not started · 0 of ${row.modules_total}`;
    }
};

const _cta = row => {
    const label = row.state == "passed" ? trUI("View") : row.state == "in_progress" ? trUI("Resume") : trUI("Start");
    return `<button class="btn pri" data-cc="${row.state == "passed" ? "details" : "open"}" data-course="${_esc(row.course_code)}">${label}</button>`;
};

/**
 * Wires the buttons a rendered band produced.
 * @param {HTMLElement} root The band container
 * @param {function} open Called with the course code and whether to launch
 */
function wire(root, open) {
    for (const button of root.querySelectorAll("button[data-course]"))
        button.addEventListener("click", _ => open(button.dataset.course, button.dataset.cc == "open"));
}

export const courseCard = {required, recommended, wire};
