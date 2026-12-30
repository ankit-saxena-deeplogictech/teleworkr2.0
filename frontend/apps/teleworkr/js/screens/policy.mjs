/**
 * J2 — HR leave policy editor. The saved draft revision identifies the rules
 * checked by the server. Local edits invalidate the review and publication UI.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {localDate} from "../timezone.mjs";
import {trUI} from "../messages.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";
import {typeRow, readType, statuses, statusFields, compare, readable, countLabel} from "./policytypes.mjs";

const {esc} = states;
const scopeStatuses = scope => Array.isArray(scope.status) ? scope.status.slice() : [];
const scopeLabel = scope => [scope.jurisdiction, scope.contract_type, scopeStatuses(scope).join(", ")].filter(Boolean).join(" · ");
const scopeKey = scope => [scope.jurisdiction, scope.contract_type || "", scopeStatuses(scope).sort().join(",")].join("|");
const ref = draft => draft ? {draft_id: draft.draft_id, revision: draft.revision} : {};
const _today = () => localDate();

async function _call(op, extra={}) {
    const response = await apiman.rest({url: APP_CONSTANTS.API_PATH + "/leavepolicy", type: "POST",
        sendToken: true, sendErrResp: true, timeout: 30000, req: {op, id: session.get(APP_CONSTANTS.USERID)?.toString(),
            org: session.get(APP_CONSTANTS.USERORG)?.toString(), ...extra}});
    if (!response?.result) throw new Error(response?.reason || ([401,403].includes(response?.respErr?.status) ?
        trUI("Sign in with an authorised account to access leave policies.") : trUI("Couldn’t reach the leave policy service. Try again.")));
    return response;
}

export async function render(root, selectedId) {
    root.innerHTML = `<div class="page lv lp"><h2>${trUI("Leave policy")}</h2><div class="lv-view">${states.loading({rows: 4})}</div></div>`;
    const view = root.querySelector(".lv-view");
    try {
        const [data, {shell}] = await Promise.all([_call("list"), import("../shell.mjs")]);
        if (!view.isConnected) return;
        const location = shell.projection?.employment?.jurisdiction || "";
        const reload = id => {if (view.isConnected) return render(root, id);};
        _edit(view, data, location, selectedId, reload);
    } catch (err) {
        view.innerHTML = states.error({title: trUI("Couldn’t load policies"), what: err.message});
        states.bind(view, {retry: () => {if (view.isConnected) render(root, selectedId);}});
    }
}

function _edit(view, data, location, selectedId, reload, base, validation) {
    const {versions, drafts, can_edit} = data;
    const selected = selectedId === "" ? null : drafts.find(d => d.draft_id == selectedId) ||
        versions.find(v => v.policy_version_id == selectedId) || drafts[0] ||
        versions.find(v => v.is_latest && v.scope.jurisdiction == location) || versions[0];
    if (!can_edit && !selected) {
        view.innerHTML = `<div class="tr-empty">${trUI("No published policies to view. HR can create a leave policy.")}</div>`;
        return;
    }
    const key = selected?.draft_id || selected?.policy_version_id || "";
    const record = selected?.policy_version_id && !base ? selected : null;
    const draft = selected?.draft_id ? selected : null;
    const editing = can_edit && !record && (!draft || draft.is_owner);
    const basedOn = base?.policy_version_id || draft?.base_version_id || null;
    const policy = selected?.policy || {scope: {jurisdiction: location}, leave_types: []};
    const scope = policy.scope;
    const locked = !editing || basedOn;
    const effective = base ? (base.effective_from > _today() ? base.effective_from : _today()) : selected?.effective_from ?? _today();
    const prior = versions.filter(v => v.policy_version_id != record?.policy_version_id &&
        scopeKey(scope) == scopeKey(v.scope)).sort((a,b) => b.version - a.version);
    const title = record ? trUI`Version ${record.version} · ${record.status}` :
        draft ? trUI`Draft · revision ${draft.revision}` : base ? trUI`Draft based on v${base.version}` : trUI("New policy");
    const options = (rows, label, id, text) => rows.length ? `<optgroup label="${label}">
        ${rows.map(row => `<option value="${esc(row[id])}">${esc(text(row))}</option>`).join("")}</optgroup>` : "";
    view.innerHTML = `<fieldset class="lv-editor lv-form" data-panel>
        <div class="row wrap lp-tools">
            <label class="sm grow">${trUI("Drafts and version history")}
                <select class="inp" data-optional name="version">
                    ${options(drafts, trUI("Drafts"), "draft_id", d =>
                        trUI`${scopeLabel(d.policy.scope)} · Draft r${d.revision} · ${d.author_name}${!d.is_owner ? trUI(" · For approval") : ""}`)}
                    ${options(versions, trUI("Version history"), "policy_version_id", v =>
                        `${scopeLabel(v.scope)} · v${v.version} · ${v.status} · ${v.effective_from}`)}
                    ${can_edit ? `<option value="">${trUI("New policy")}</option>` : ""}
                </select>
            </label>
            ${can_edit && key ? `<button class="btn" data-new>${trUI("New policy")}</button>` : ""}
            ${base ? `<button class="btn" data-cancel>${trUI("Cancel editing")}</button>` : ""}
            ${can_edit && record?.is_latest ? `<button class="btn pri" data-edit>${trUI("Edit as draft")}</button>` : ""}
        </div>
        <section class="lv-card">
            <div class="row wrap lp-tools">
                <div class="grow"><h3 data-title>${esc(title)}</h3>
                    <div class="sm t2">${esc(selected?.author_name)}${!editing ? trUI(" · Read only") : ""}</div></div>
                ${prior.length ? `<label class="sm">${trUI("Compare with")}<select class="inp" data-optional name="compare">
                    ${prior.map(v => `<option value="${esc(v.policy_version_id)}" ${v.policy_version_id == basedOn ? "selected" : ""}>
                        v${esc(v.version)} · ${esc(v.effective_from)}</option>`).join("")}
                </select></label><button class="btn sm" data-compare>${trUI("Compare")}</button>` : ""}
            </div>
            <div data-diff hidden></div>
            <fieldset class="lv-editor" data-scope ${editing ? "" : "disabled"}>
                <div class="lv-fields">
                    <label>${trUI("Jurisdiction")}<input class="inp" name="jurisdiction" required value="${esc(scope.jurisdiction)}" ${locked ? "readonly" : ""}></label>
                    <label>${trUI("Contract type")}<input class="inp" data-optional name="contract" placeholder="${trUI("All contracts")}" value="${esc(scope.contract_type)}" ${locked ? "readonly" : ""}></label>
                    <label>${trUI("Effective date")}<input class="inp" type="date" name="effective" required value="${esc(effective)}"></label>
                    <label>${trUI("Escalate after (days)")}<input class="inp" data-optional type="number" name="escalation" min="1" step="1"
                        value="${esc(policy.escalation_after_days)}"></label>
                </div>
                <label>${trUI("Public holidays (optional, comma-separated YYYY-MM-DD dates)")}
                    <input class="inp" data-optional name="holidays" value="${esc((policy.holidays || []).join(", "))}"></label>
                <fieldset class="lv-editor row wrap lp-checks" ${locked ? "disabled" : ""}>
                    <span class="sm">${trUI("Employment status · blank includes all")}</span>${statusFields("status", scope.status)}
                </fieldset>
            </fieldset>
        </section>
        <div class="row wrap"><h3 class="grow">${trUI("Leave types")}</h3>
            ${editing ? `<button class="btn sm" data-add>${trUI("Add leave type")}</button>` : ""}</div>
        <fieldset class="lv-editor lv-cards" data-types ${editing ? "" : "disabled"}></fieldset>
        ${editing ? `<div class="row wrap lp-tools">
            <button class="btn" data-save>${trUI("Save draft")}</button>
            <button class="btn pri" data-validate>${trUI("Validate policy")}</button>
            <button class="btn" data-await-review disabled ${draft?.simulation ? "hidden" : ""}
                title="${esc(trUI("Validate the draft and complete a dry run to enable publishing."))}">${trUI("Publish policy")}</button>
            ${draft ? `<button class="btn sm push" data-discard>${trUI("Discard draft")}</button>` : ""}</div>` : ""}
        <div data-review></div>
        <div data-status class="sm" role="status"></div>
    </fieldset>`;

    const $ = selector => view.querySelector(selector);
    const panel = $("[data-panel]"), selector = $("[name=version]"), rows = $("[data-types]");
    const review = $("[data-review]"), status = $("[data-status]"), diff = $("[data-diff]");
    selector.value = key;
    let dirty = false;
    let choices = {...draft?.resolutions};
    const types = new Map();
    const announce = (message, error=false) => {
        status.className = error ? "lv-preview no sm" : "sm t2";
        status.textContent = message;
        if (error) status.scrollIntoView({block: "nearest"});
    };
    const run = async action => {
        if (panel.disabled || !panel.isConnected) return;
        panel.disabled = true;
        announce(trUI("Working…"));
        try {await action();}
        catch (err) {announce(err.message, true);}
        finally {panel.disabled = false;}
    };
    function switchPolicy(id) {
        run(async () => {
            selector.value = key;
            if (!dirty || await states.confirmAction({title: trUI("Discard unsaved changes?"), confirmLabel: trUI("Discard changes")}))
                _edit(view, data, location, id, reload);
            else announce(trUI("Unsaved changes"));
        });
    }
    selector.onchange = () => switchPolicy(selector.value);
    if ($("[data-new]")) $("[data-new]").onclick = () => switchPolicy("");
    if ($("[data-cancel]")) $("[data-cancel]").onclick = () => switchPolicy(key);
    if ($("[data-edit]")) $("[data-edit]").onclick = () => _edit(view, data, location, key, reload, record);
    function changed() {
        dirty = true;
        review.replaceChildren();
        $("[data-await-review]").hidden = false;
        diff.hidden = true;
        announce(trUI("Unsaved changes. Validate and run a new dry run before publishing."));
    }
    $("[data-scope]").oninput = rows.oninput = changed;

    function addRow(type, open) {
        const row = typeRow(type, Boolean(basedOn && versions.find(v => v.policy_version_id == basedOn)
            ?.policy.leave_types.some(t => t.code === type.code)));
        types.set(row, type);
        rows.appendChild(row);
        row.open = open;
        if (!editing) row.querySelector("[data-remove]").remove();
        else row.querySelector("[data-remove]").onclick = () => {
            types.delete(row);
            row.remove();
            changed();
        };
        return row;
    }
    policy.leave_types.forEach((type, i) => addRow(type, editing && i == 0));
    if (!types.size && editing) addRow({}, true);
    if (editing) $("[data-add]").onclick = () => {
        changed();
        addRow({}, true).querySelector("[name=code]").focus();
    };
    function read() {
        const updated = {...policy, scope: {...scope}, leave_types: Array.from(types, ([row, original]) => readType(row, original))};
        if (!locked) {
            updated.scope.jurisdiction = $("[name=jurisdiction]").value.trim();
            updated.scope.contract_type = $("[name=contract]").value.trim() || undefined;
            const filters = statuses(panel, "status");
            updated.scope.status = filters.length ? filters : undefined;
        }
        updated.escalation_after_days = $("[name=escalation]").value ? $("[name=escalation]").valueAsNumber : undefined;
        const holidays = $("[name=holidays]").value.trim();
        updated.holidays = holidays ? holidays.split(",").map(day => day.trim()).sort() : undefined;
        return {...ref(draft), policy: updated, effective_from: $("[name=effective]").value,
            base_version_id: basedOn, resolutions: choices};
    }
    if (prior.length) {
        $("[name=compare]").onchange = () => {diff.hidden = true;};
        $("[data-compare]").onclick = () => {
            const version = prior.find(v => v.policy_version_id == $("[name=compare]").value);
            diff.innerHTML = compare(version, editing ? read() : selected);
            diff.hidden = !diff.hidden;
        };
    }

    function reopen(saved, conflicts) {
        if (!panel.isConnected) return;
        data.drafts = [saved, ...drafts.filter(d => d.draft_id != saved.draft_id)];
        _edit(view, data, location, saved.draft_id, reload, null, conflicts);
        if (conflicts || saved.simulation) $("[data-review]").scrollIntoView({block: "nearest"});
    }
    if (editing) {
        $("[data-save]").onclick = () => run(async () => {
            const result = await _call("save", read());
            reopen(result.draft);
            states.toast({message: trUI("Leave policy draft saved.")});
        });
        $("[data-validate]").onclick = () => {
            const invalid = panel.querySelector("input:invalid, select:invalid");
            if (invalid) {
                const type = invalid.closest("details");
                if (type) type.open = true;
                invalid.reportValidity();
                return;
            }
            run(async () => {
                const request = read();
                const {conflicts} = await _call("validate", request);
                // A changed scope or leave type may no longer raise an earlier conflict.
                request.resolutions = Object.fromEntries(conflicts.filter(c => c.choices.includes(choices[c.id]))
                    .map(c => [c.id, choices[c.id]]));
                const saved = dirty || !draft ? (await _call("save", request)).draft : draft;
                reopen(saved, conflicts);
            });
        };
        if (draft) $("[data-discard]").onclick = () => run(async () => {
            if (!await states.confirmDestructive({title: trUI("Discard this draft?"),
                body: trUI("Published versions and existing leave requests are unchanged."), confirmLabel: trUI("Discard draft")})) {
                announce("");
                return;
            }
            await _call("discard", ref(draft));
            await reload();
        });
    }
    if (validation && editing) {
        review.innerHTML = `<section class="lv-card"><h3>${trUI("Structure validated")}</h3>
            <p class="sm t2">${trUI`Draft saved. ${validation.length ? trUI("Choose each rule before the dry run.") :
                trUI("Run the draft against employees and existing requests before publishing.")}`}</p>
            ${validation.map(c => `<label class="col sm"><strong>${esc(c.title)}</strong>
                <span class="t2">${esc(c.why)}</span>
                <select class="inp" name="${esc(c.id)}" required>
                    <option value="">${trUI("Choose a rule")}</option>
                    ${c.choices.map(choice => `<option value="${esc(choice)}" ${choices[c.id] == choice ? "selected" : ""}>
                        ${esc(readable(choice))}</option>`).join("")}
                </select></label>`).join("")}
            <div class="row"><button class="btn pri" data-run>${trUI("Run dry run")}</button></div>
        </section>`;
        const selectedChoices = () => {
            choices = Object.fromEntries([...review.querySelectorAll("select")].filter(s => s.value)
                .map(s => [s.name, s.value]));
        };
        selectedChoices();
        review.onchange = () => {selectedChoices(); dirty = true; diff.hidden = true;};
        $("[data-run]").onclick = () => {
            const missing = review.querySelector(":invalid");
            if (missing) {missing.reportValidity(); return;}
            selectedChoices();
            run(async () => {
                const result = await _call("dry_run", {...ref(draft), resolutions: choices});
                reopen(result.draft);
            });
        };
        return;
    }
    const resolved = Object.entries(selected?.resolutions || {});
    if (resolved.length && !base) review.innerHTML = `<div class="lv-card">
        <h3>${trUI("Conflict resolutions")}</h3>${resolved.map(([id, value]) => `<p class="sm">
            ${esc(readable(id))} · ${esc(readable(value.choice || value))}</p>`).join("")}</div>`;
    if (draft?.simulation) _simulation(review, draft, run, reload);
    else if (editing) announce(trUI("Validate the draft and complete a dry run to enable publishing."));
}

function _simulation(view, draft, run, reload) {
    const {people_count, pending_count, approved_count, increases, reductions, lost_eligibility,
        conflicts, includes_author} = draft.simulation;
    const second = includes_author && !draft.is_owner;
    const canPublish = second || (!includes_author && draft.is_owner);
    const impact = (label, rows) => `<details><summary>${esc(label)} · ${rows.length}</summary>
        ${rows.map(r => `<p class="sm">${esc(r.display_name)} · ${esc(r.leave_type)}
            ${r.before != null ? ` · ${r.basis == "annual_entitlement" ? trUI("Annual entitlement") : trUI("Balance")}
                ${esc(r.before)} → ${countLabel(r.after, "day")}` : ""}</p>`).join("")}
    </details>`;
    view.insertAdjacentHTML("beforeend", `<section class="lv-card lp-impact">
        <h3>${trUI`Dry run · revision ${esc(draft.revision)}`}</h3>
        <p class="sm">${trUI`Effective ${esc(draft.effective_from)} · ${countLabel(people_count, "employee")} ·
            ${countLabel(pending_count, trUI("pending request"))} · ${countLabel(approved_count, trUI("approved request"))}`}</p>
        ${impact(trUI("Increases"), increases)}${impact(trUI("Reductions"), reductions)}
        ${impact(trUI("Lost eligibility"), lost_eligibility)}
        ${conflicts.length ? `<h4>${trUI`Requests affected · ${conflicts.length}`}</h4>
            <p class="sm t2">${trUI("These requests keep their original policy. Acknowledge each one before publishing.")}</p>
            ${conflicts.map(r => `<label class="lp-check sm">
                ${canPublish ? `<input type="checkbox" name="honour" value="${esc(r.leave_request_id)}">${trUI("Honour")}` : ""}
                ${esc(r.display_name)} · ${esc(r.leave_type)} · ${esc(r.from_date)} – ${esc(r.to_date)} · ${esc(r.status)}
                · ${esc(r.reason)}</label>`).join("")}` : ""}
        ${includes_author ? `<p class="lv-expiring">${second ?
            trUI("The author is covered by this draft. Publishing records your independent HR approval.") :
            trUI("This policy covers you. A second authorised HR colleague must open this draft and approve publication.")}</p>` : ""}
        ${canPublish ? `${reductions.length ? `<label class="sm">${trUI`Type ${reductions.length} to confirm the number of reductions`}
            <input class="inp" name="reductions" inputmode="numeric" autocomplete="off" required></label>` : ""}
            <p class="sm t2">${trUI("Publishing requires a sign-in within the last 10 minutes. If needed, sign out, sign in again and reopen this draft.")}</p>
            <div><button class="btn pri" data-publish disabled>${second ? trUI("Approve and publish") : trUI("Publish policy")}</button></div>` : ""}
    </section>`);
    if (!canPublish) return;
    const publish = view.querySelector("[data-publish]"), count = view.querySelector("[name=reductions]");
    const honoured = () => [...view.querySelectorAll("[name=honour]:checked")].map(input => input.value);
    view.oninput = () => {
        publish.disabled = (count && count.value.trim() !== String(reductions.length)) || honoured().length != conflicts.length;
    };
    view.oninput();
    publish.onclick = () => run(async () => {
        const session_id = session.get(APP_CONSTANTS.LOGIN_RESPONSE)?.session_id;
        const {version} = await _call("publish", {...ref(draft), session_id, honour_request_ids: honoured(),
            ...(count ? {confirm_reductions: Number(count.value)} : {})});
        states.toast({message: trUI`Published leave policy v${version.version}.`});
        await reload(version.policy_version_id);
    });
}
