/**
 * distribution — the Q4 results renderer, aggregate by construction.
 *
 * Counts, never an average: a mean of 3.2 hides a team split between two
 * people who are fine and two who aren't — the split IS the finding. Below
 * the cohort floor, authorized reviewers see participation progress only.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {trUI} from "../../js/messages.mjs";
import {states} from "../../js/states.mjs";

const _esc = states.esc;

function progressLabel({required, responded, remaining, audience_too_small}, live) {
    if (responded == null) return trUI`At least ${required} invitees required`;
    const count = trUI`${responded} of ${required} responses`;
    if (audience_too_small) return count + " · " + trUI("Audience too small");
    if (live) return count + " · " + (remaining == 1 ? trUI("1 more response needed") : trUI`${remaining} more responses needed`);
    return count + " · " + (remaining == 1 ? trUI("1 response short at close") : trUI`${remaining} responses short at close`);
}

function participation({floor, participation: progress, survey}) {
    const live = survey?.status == "published";
    const label = progress ? progressLabel(progress, live) : trUI`Minimum number of respondents · ${floor}`;
    const note = progress?.audience_too_small ? trUI`Use a new survey with at least ${floor} invitees to collect private feedback.` :
        live ? trUI("Answers stay private until the minimum is reached.") : trUI("The survey closed below the privacy minimum. Answers remain hidden.");
    return `<div class="dist-progress" role="status">
        <b>${_esc(label)}</b>
        ${progress?.responded != null ? `<progress aria-label="${_esc(label)}" value="${_esc(progress.responded)}" max="${_esc(floor)}"></progress>` : ""}
        <span class="sm t2">${_esc(note)}</span>
    </div>`;
}

/**
 * Renders one question's distribution as counts.
 * @param {object} dist {question_id, text, counts:[{value, label, count}], responded}
 */
function question(dist) {
    if (dist.responded === 0) return `<div class="dist"><div class="dist-q">${_esc(dist.text)}</div>
        <div class="sm t2">${trUI("No answers recorded.")}</div></div>`;
    if (dist.suppressed || dist.text_only) return `<div class="dist">
        <div class="dist-q">${_esc(dist.text)}</div><div class="sm t2">${dist.suppressed ?
            (dist.grouped_preview ? trUI("Waiting for enough answers for a private preview.") : trUI("Fewer than five answers. Distribution hidden.")) :
            trUI("Written responses") + " · " + dist.responded}</div></div>`;
    const max = Math.max(1, dist.responded);
    return `<div class="dist">
        <div class="dist-q">${_esc(dist.text)}</div>
        <div class="dist-bars">${dist.counts.map(c => `
            <div class="dist-bar-row">
                <span class="dist-label">${_esc(c.label)}</span>
                <span class="dist-track"><span class="dist-fill" style="width:${Math.round(c.count/max*100)}%"></span></span>
                <span class="dist-count mono">${c.count}</span>
            </div>`).join("")}</div>
        <div class="dist-responded xs t3">${trUI("Respondents") + " · " + dist.responded}</div>
    </div>`;
}

/**
 * Renders the response-rate strip — the module's health metric (Q4 item 5).
 * A falling rate across runs means the last results led to nothing visible:
 * a defect, not a preference.
 */
function responseRate(rate) {
    return `<div class="rate wrap">
        ${rate.invited == null ? "" : `<span>${trUI("Invited")} <b>${rate.invited}</b></span>`}
        <span>${trUI("Respondents")} <b>${rate.responded}</b></span>
        ${rate.rate == null ? "" : `<span>${trUI("Completion rate")} <b class="rate-n mono">${rate.rate}%</b></span>`}</div>`;
}

export const distribution = {participation, progressLabel, question, responseRate};
