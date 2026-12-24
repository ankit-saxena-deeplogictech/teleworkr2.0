/**
 * distribution — the Q4 results renderer, aggregate by construction.
 *
 * Counts, never an average: a mean of 3.2 hides a team split between two
 * people who are fine and two who aren't — the split IS the finding. Below
 * the cohort floor the panel does not render; the refusal names the floor
 * and why, rather than showing an empty chart that looks like a bug.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {trUI} from "../../js/messages.mjs";
import {states} from "../../js/states.mjs";

const _esc = states.esc;

/**
 * Renders the floor refusal panel (Q4: refused, with the reason).
 * @param {object} options {responded, floor, message}
 */
function refusal({floor}) {
    return `<div class="dist-refused" role="status">
        <div class="up t3">${trUI("Results hidden for privacy")}</div>
        <p style="margin-top:6px">${trUI("Minimum number of respondents")} · ${_esc(floor)}</p>
    </div>`;
}

/**
 * Renders one question's distribution as counts.
 * @param {object} dist {question_id, text, counts:[{value, label, count}], responded}
 */
function question(dist) {
    if (dist.suppressed || dist.text_only) return `<div class="dist">
        <div class="dist-q">${_esc(dist.text)}</div><div class="sm t2">${dist.suppressed ?
            (dist.grouped_preview ? trUI("Waiting for a private group of answers.") : trUI("Fewer than five answers. Distribution hidden.")) :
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

export const distribution = {refusal, question, responseRate};
