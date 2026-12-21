/**
 * Leave policy editor. Review validates a draft without moving the published
 * pointer. Only the confirmed publish creates a version.
 * (C) 2026 TekMonks. All rights reserved.
 */

import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";

const ROUTES = new Map([
    ["manager", "Manager"],
    ["hr", "HR"],
    ["manager_or_hr", "Manager or HR"],
    ["manager,hr_informed", "Manager, notify HR"],
    ["manager,hr", "Manager then HR"],
    ["manager,management_review", "Manager then management"]
]);
const scopeLabel = scope => [scope.jurisdiction, scope.contract_type, scope.status?.join(", ")].filter(Boolean).join(" · ");

async function _leave(op, extra = {}) {
    const response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/leave`, "GET",
        {op, id: session.get(APP_CONSTANTS.USERID)?.toString(), org: session.get(APP_CONSTANTS.USERORG)?.toString(), ...extra}, true);
    if (!response?.result) throw new Error(response?.reason || "The leave service did not respond.");
    return response;
}

export async function render(root, selectedId) {
    root.innerHTML = `<div class="page lv"><h2>Leave policy</h2><div class="lv-view">${states.loading({rows: 4})}</div></div>`;
    const view = root.querySelector(".lv-view");
    try {
        const {versions} = await _leave("policies");
        const {shell} = await import("../shell.mjs");
        const jurisdiction = shell.projection?.employment?.jurisdiction || "";
        const current = versions.find(v => v.policy_version_id == selectedId) ||
            versions.find(v => v.scope.jurisdiction == jurisdiction) || versions[0];
        _edit(view, versions, current, jurisdiction, id => render(root, id));
    } catch (err) {
        view.innerHTML = states.error({title: "Couldn’t load leave policies", what: err.message});
        states.bind(view, {retry: () => render(root, selectedId)});
    }
}

function _edit(view, versions, current, jurisdiction, reload) {
    const scope = current?.scope || {jurisdiction};
    const policy = current?.policy || {scope, leave_types: []};
    view.innerHTML = `
        ${versions.length ? `<div class="row wrap">
            <select class="inp" aria-label="Policy" name="version">
                ${versions.map(v => `<option value="${states.esc(v.policy_version_id)}"${v === current ? " selected" : ""}>
                    ${states.esc(scopeLabel(v.scope))} · v${states.esc(v.version)} · ${states.esc(v.effective_from)}</option>`).join("")}
                <option value=""${current ? "" : " selected"}>New policy</option>
            </select></div>` : ""}
        <form class="lv-form">
            <fieldset class="lv-editor lv-form">
                <div class="lv-card">
                    <h3>${current ? `Draft based on version ${states.esc(current.version)}` : "New policy"}</h3>
                    <div class="lv-fields">
                        <label class="col sm t2">Jurisdiction
                            <input class="inp" name="jurisdiction" required pattern=".*\\S.*" value="${states.esc(scope.jurisdiction)}" ${current ? "readonly" : ""}></label>
                        <label class="col sm t2">Contract type
                            <input class="inp" name="contract" placeholder="All contracts" value="${states.esc(scope.contract_type)}" ${current ? "readonly" : ""}></label>
                        <label class="col sm t2">Effective date
                            <input class="inp" type="date" name="effective" required value="${new Date().toISOString().slice(0, 10)}"></label>
                        <label class="col sm t2">Escalate after (days)
                            <input class="inp" type="number" name="escalation" min="1" placeholder="3" value="${states.esc(policy.escalation_after_days)}"></label>
                    </div>
                </div>
                <div class="row"><h3 class="grow">Leave types</h3>
                    <button type="button" class="btn" data-add>Add leave type</button></div>
                <div class="lv-cards"></div>
                <div class="row"><button class="btn pri" type="submit">Review policy</button></div>
            </fieldset>
        </form>
        <div data-review></div>`;

    const form = view.querySelector("form"), editor = form.querySelector("fieldset");
    const selector = view.querySelector("[name=version]"), review = view.querySelector("[data-review]");
    const rows = form.querySelector(".lv-cards"), types = new Map();
    let dirty = false;
    form.addEventListener("input", () => {dirty = true;});
    selector?.addEventListener("change", async () => {
        if (dirty && !await states.confirmAction({title: "Discard your draft?", confirmLabel: "Discard draft"})) {
            selector.value = current?.policy_version_id || "";
            return;
        }
        _edit(view, versions, versions.find(v => v.policy_version_id == selector.value), jurisdiction, reload);
    });

    const addRow = (type = {}) => {
        const row = _typeRow(type);
        types.set(row, type);
        rows.appendChild(row);
        row.querySelector("[data-remove]").onclick = () => {
            types.delete(row);
            row.remove();
            dirty = true;
            if (!rows.children.length) addRow().querySelector("[name=code]").focus();
        };
        return row;
    };
    policy.leave_types.forEach(addRow);
    if (!rows.children.length) addRow();
    form.querySelector("[data-add]").onclick = () => {
        dirty = true;
        addRow().querySelector("[name=code]").focus();
    };

    form.onsubmit = async event => {
        event.preventDefault();
        if (editor.disabled) return;
        const draft = {...policy, scope, leave_types: Array.from(types, ([row, type]) => _readType(row, type))};
        if (!current) {
            draft.scope = {jurisdiction: form.elements.jurisdiction.value.trim()};
            const contract = form.elements.contract.value.trim();
            if (contract) draft.scope.contract_type = contract;
        }
        if (form.elements.escalation.value) draft.escalation_after_days = form.elements.escalation.valueAsNumber;
        else delete draft.escalation_after_days;
        const request = {policy: draft, effective_from: form.elements.effective.value,
            base_version_id: current?.policy_version_id ?? null};
        editor.disabled = true;
        if (selector) selector.disabled = true;
        const resume = () => {
            editor.disabled = false;
            if (selector) selector.disabled = false;
            review.replaceChildren();
            form.querySelector("[type=submit]").focus();
        };
        review.innerHTML = states.loading({rows: 2});
        try {
            const {conflicts} = await _leave("validate", request);
            _review(review, request, conflicts, current?.resolutions, resume, reload);
        } catch (err) {
            resume();
            review.innerHTML = `<div class="lv-preview no" role="alert">${states.esc(err.message)}</div>`;
        }
    };
}

function _typeRow(type) {
    const row = document.createElement("div");
    row.className = "lv-card";
    const route = type.approval_route?.join(",") || "manager";
    const routes = new Map(ROUTES);
    if (!routes.has(route)) routes.set(route, route.replaceAll("_", " "));
    row.innerHTML = `
        <div class="lv-fields">
            <label class="col sm t2">Code<input class="inp" name="code" required pattern=".*\\S.*" value="${states.esc(type.code)}" ${type.code ? "readonly" : ""}></label>
            <label class="col sm t2">Name<input class="inp" name="label" required pattern=".*\\S.*" value="${states.esc(type.label || type.code)}"></label>
            <label class="col sm t2">Days per year<input class="inp" name="annual" type="number" min="0" step="any" value="${states.esc(type.quantum?.annual_days)}"></label>
            <label class="col sm t2">Accrual per month<input class="inp" name="monthly" type="number" min="0" step="any" value="${states.esc(type.accrual?.per_month)}"></label>
            <label class="col sm t2">Approval route<select class="inp" name="route">
                ${[...routes].map(([value, label]) => `<option value="${states.esc(value)}"${route == value ? " selected" : ""}>${states.esc(label)}</option>`).join("")}
            </select></label>
        </div>
        <div class="row wrap">
            <label class="sm"><input type="checkbox" name="half" ${type.allow_half_days ? "checked" : ""}> Allow half days</label>
            ${type.eligibility?.states?.length ? `<span class="sm t2">Eligible · ${states.esc(type.eligibility.states.join(", "))}</span>` : ""}
            <button class="btn sm push" type="button" data-remove>Remove</button>
        </div>`;

    return row;
}

// Retain rules outside the editable fields, including eligibility and notice.
function _readType(row, type) {
    const input = name => row.querySelector(`[name="${name}"]`);
    const edited = {...type, code: input("code").value.trim(), label: input("label").value.trim(),
        approval_route: input("route").value.split(","), allow_half_days: input("half").checked};
    if (input("annual").value) edited.quantum = {annual_days: input("annual").valueAsNumber};
    else delete edited.quantum;
    if (input("monthly").value) edited.accrual = {...type.accrual, per_month: input("monthly").valueAsNumber};
    else if (type.accrual?.per_month !== undefined) {
        edited.accrual = {...type.accrual};
        delete edited.accrual.per_month;
        if (!Object.keys(edited.accrual).length) delete edited.accrual;
    }
    return edited;
}

function _review(review, request, conflicts, previous, resume, reload) {
    review.innerHTML = `<form class="lv-card">
        <h3>Review policy</h3>
        <p class="sm t2">Publishing makes this the current policy for ${states.esc(scopeLabel(request.policy.scope))} immediately.
            Existing requests keep their original rules.</p>
        ${conflicts.map(conflict => {
            const selected = previous?.[conflict.id];
            return `<label class="col sm">
                <strong>${states.esc(conflict.title)}</strong>
                <span class="t2">${states.esc(conflict.why)}</span>
                <select class="inp" name="${states.esc(conflict.id)}" ${conflict.default_reading ? "" : "required"}>
                    <option value="">${conflict.default_reading ? "Use default · " + states.esc(conflict.default_reading.replaceAll("_", " ")) : "Choose a rule"}</option>
                    ${conflict.choices.map(choice => `<option value="${states.esc(choice)}" ${selected?.source == "explicit" && selected.choice == choice ? "selected" : ""}>
                        ${states.esc(choice.replaceAll("_", " "))}</option>`).join("")}
                </select>
            </label>`;
        }).join("")}
        <label class="sm"><input type="checkbox" required name="reauth"> I have re-authenticated for this action</label>
        <div class="row wrap">
            <button class="btn" type="button">Back to editing</button>
            <button class="btn pri" type="submit">Publish policy</button>
        </div>
        <div role="alert"></div>
    </form>`;
    const form = review.querySelector("form");
    const back = form.querySelector("[type=button]"), publish = form.querySelector("[type=submit]");
    back.onclick = resume;
    form.querySelector("select, input").focus();
    form.onsubmit = async event => {
        event.preventDefault();
        if (publish.disabled) return;
        publish.disabled = back.disabled = true;
        const resolutions = {};
        for (const {id} of conflicts) if (form.elements[id].value) resolutions[id] = form.elements[id].value;
        try {
            const {version} = await _leave("publish", {...request, resolutions, step_up_verified: form.elements.reauth.checked});
            states.toast({message: `Published leave policy v${version.version}.`});
            if (review.isConnected) reload(version.policy_version_id);
        } catch (err) {
            publish.disabled = back.disabled = false;
            form.querySelector("[role=alert]").textContent = err.message;
        }
    };
}
