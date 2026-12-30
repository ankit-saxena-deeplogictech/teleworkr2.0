/**
 * People & import — review a batch before committing any eligible rows.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {userZone} from "../timezone.mjs";
import {trUI, uiLanguage, statusLabel} from "../messages.mjs";
import {states} from "../states.mjs";

const fields = {email: trUI("Email"), display_name: trUI("Name"), start_date: trUI("Start date"), jurisdiction: trUI("Jurisdiction"),
    contract_type: trUI("Contract type"), employment_status: trUI("Status"), manager_email: trUI("Manager email"), home_timezone: trUI("Time zone")};
const header = Object.keys(fields).join(",");
const esc = states.esc;

function _manualRow(person) {
    return `<fieldset class="pe-person">
        ${Object.entries(fields).map(([name,label]) => {
            const optional = ["manager_email","home_timezone"].includes(name);
            const type = name.endsWith("email") ? "email" : name == "start_date" ? "date" : "text";
            return `<label class="col sm">${label}
                ${name == "employment_status" ? `<select aria-required="true" name="${name}" class="inp">
                    ${["active","probation","notice","suspended","ended"].map(status =>
                        `<option value="${status}" ${person[name] == status ? "selected" : ""}>${statusLabel(status)}</option>`).join("")}</select>` :
                    `<input class="inp" name="${name}" type="${type}" value="${esc(person[name])}"
                        ${optional ? "data-optional" : "required"} ${name == "home_timezone" ? 'placeholder="Asia/Kolkata"' : ""}>`}
            </label>`;
        }).join("")}
        <button class="btn sm" type="button" data-remove>${trUI("Remove")}</button>
    </fieldset>`;
}

function _review(preview) {
    if (!preview) return "";
    return `<h3>${trUI`Dry run · ${preview.ok_rows} of ${preview.total_rows} ready to import`}</h3>
        <p class="sm t2">${trUI("Only the rows shown in this table will be imported. Active employees receive the Employee role.")}</p>
        ${preview.failures.map(f => `<div class="pe-fail">${trUI`Row ${f.row} · ${esc(trUI(f.reason))}`}</div>`).join("")}
        ${preview.warnings.map(w => `<div class="pe-warn">${w.row ? trUI("Row ") + w.row + " · " : ""}${esc(trUI(w.reason))}</div>`).join("")}
        ${preview.ok_rows ? `<div class="pe-review"><table class="sm">
            <thead><tr><th>${trUI("Row")}</th>${Object.values(fields).map(label => `<th>${label}</th>`).join("")}</tr></thead>
            <tbody>${preview.valid.map(row => `<tr><td>${row.row}</td>${Object.keys(fields).map(key =>
                `<td>${esc(row[key] || "—")}</td>`).join("")}</tr>`).join("")}</tbody>
        </table></div>
        <div class="row"><button class="btn pri" data-pe="commit">${trUI`Import ${preview.ok_rows} ${preview.ok_rows == 1 ? trUI("person") : trUI("people")}`}</button></div>` : ""}`;
}

export async function render(root, call, draft, invite, changed) {
    draft.source ||= "csv";
    draft.rows ||= [{}];
    const {source, batch} = draft;
    root.innerHTML = `<div class="pe-card">
        <h3>${trUI("Import people")}</h3>
        ${batch ? `<div class="pe-batch">
            <span>${trUI`Imported ${batch.ok_rows} · Batch ${esc(batch.batch_id.slice(0,8))}`}</span>
            <button class="btn pri" data-pe="invite">${trUI("Invite &amp; onboard")}</button>
            <button class="btn sm" data-pe="rollback">${trUI("Roll back")}</button>
            <span class="sm t2">${trUI("Rollback is available for 24 hours, until invitations or activity begin.")}</span>
        </div>` : ""}
        <div class="row wrap">${Object.entries({csv:trUI("CSV upload"),idp:trUI("IdP push / LoginCat"),manual:trUI("Manual entry")})
            .map(([key,label]) => `<button class="btn sm${source == key ? " pri" : ""}" data-source="${key}"
                aria-pressed="${source == key}">${label}</button>`).join("")}</div>
        <form class="pe-view">
            ${source == "manual" ? `
                ${draft.rows.map(_manualRow).join("")}
                <div><button type="button" class="btn sm" data-add>${trUI("Add person")}</button></div>` :
              source == "csv" ? `
                <div class="row wrap sm">
                    <label>${trUI("Upload CSV")} <input type="file" data-optional accept=".csv,text/csv" data-file></label>
                    <a class="btn sm" download="teleworkr-people.csv" href="data:text/csv;charset=utf-8,${encodeURIComponent(header+"\r\n")}">${trUI("Download template")}</a>
                </div>
                <label class="sm">${trUI("Or paste CSV with a header row")}
                    <textarea class="inp pe-csv" required rows="6" id="pe-people-csv" placeholder="${header}">${esc(draft.csv)}</textarea>
                </label>
                <p class="sm t2">${trUI("Required columns are email, display_name, start_date (YYYY-MM-DD), jurisdiction and contract_type.\n                    Add manager_email for reporting lines and home_timezone for email delivery.")}</p>` : `
                <p class="sm">${trUI("Review directory submissions here. To stage a LoginCat export, choose a JSON file containing an array of user records.\n                    Pending batches expire after 24 hours.")}</p>
                <div class="row wrap sm">
                    <label>${trUI("Directory JSON")} <input type="file" data-optional accept=".json,application/json" data-file></label>
                    <button class="btn sm" type="button" data-refresh>${trUI("Refresh inbox")}</button>
                </div>
                <div data-inbox class="row wrap sm"></div>
                <details class="sm"><summary>${trUI("Connect a directory")}</summary>
                    <p>${trUI("Send an authenticated POST to")} <code>${esc(APP_CONSTANTS.API_PATH)}/peopleimport</code>
                    ${trUI("with op \"idp_push\", the operator’s id and org, and a users array.\n                    Use a Teleworkr account with people.import and the organization’s configured API key.")}</p>
                    <p>${trUI`Map ${header}. LoginCat id, name and manager can supply email, display_name and manager_email.`}</p>
                </details>`}
            <div class="row wrap"><button class="btn pri" data-pe="preview">${trUI("Preview")}</button>
                <span class="sm t2">${trUI("Up to 500 people and 1 MiB per batch")}</span></div>
        </form>
        <div data-error role="alert" class="sm"></div>
        <div class="pe-result" data-result>${_review(draft.preview)}</div>
    </div>`;
    const card = root.querySelector(".pe-card"), form = card.querySelector("form");
    const find = query => card.querySelector(query);
    const redraw = () => render(root, call, draft, invite, changed);
    const invalidate = () => {
        draft.preview = null;
        find("[data-result]").replaceChildren();
        find("[data-error]").textContent = "";
    };
    async function run(action) {
        if (card.inert) return;
        card.inert = true;
        find("[data-error]").textContent = "";
        try {await action();}
        catch (err) {find("[data-error]").textContent = err.message;}
        finally {card.inert = false;}
    }

    for (const b of card.querySelectorAll("[data-source]")) b.onclick = () => {
        if (draft.source != b.dataset.source) {invalidate(); draft.source = b.dataset.source; redraw();}
    };
    form.oninput = invalidate;
    if (source == "manual") {
        const read = () => Array.from(form.querySelectorAll("fieldset"), row =>
            Object.fromEntries(Array.from(row.querySelectorAll("[name]"), el => [el.name, el.value])));
        form.oninput = () => {invalidate(); draft.rows = read();};
        find("[data-add]").onclick = () => {invalidate(); draft.rows = [...read(), {}]; redraw();};
        card.querySelectorAll("[data-remove]").forEach((button, i) => {
            button.disabled = draft.rows.length == 1;
            button.onclick = () => {invalidate(); draft.rows.splice(i,1); redraw();};
        });
    }
    if (source == "csv") find("textarea").oninput = e => {draft.csv = e.target.value;};
    async function inbox() {
        const {pushes} = await call("inbox");
        const area = find("[data-inbox]");
        if (!pushes.some(p => p.push_id == draft.push_id)) {
            invalidate();
            draft.push_id = pushes[0]?.push_id;
        }
        find("[data-pe=preview]").disabled = !pushes.length;
        if (!pushes.length) {area.textContent = trUI("No directory submissions waiting."); return;}
        area.innerHTML = `<label>${trUI("Pending batch")} <select class="inp" aria-required="true">${pushes.map(p =>
            `<option value="${esc(p.push_id)}" ${draft.push_id == p.push_id ? "selected" : ""}>
                ${trUI`${new Date(p.submitted_at*1000).toLocaleString(uiLanguage, {timeZone: userZone()})} · ${p.row_count} rows · ${esc(p.push_id.slice(0,8))}`}</option>`).join("")}
            </select></label><button type="button" class="btn sm" data-discard>${trUI("Discard")}</button>`;
        area.querySelector("select").onchange = e => {invalidate(); draft.push_id = e.target.value;};
        find("[data-discard]").onclick = () => run(async () => {
            if (!await states.confirmDestructive({title:trUI("Discard the pending directory batch?"), confirmLabel:trUI("Discard")})) return;
            await call("discard", {push_id:draft.push_id});
            await inbox();
        });
    }
    if (source == "idp") find("[data-refresh]").onclick = () => run(inbox);
    if (find("[data-file]")) find("[data-file]").onchange = e => run(async () => {
        const file = e.target.files[0];
        if (!file) return;
        invalidate();
        e.target.value = "";
        if (file.size > 1024*1024) throw new Error(trUI("Choose a file no larger than 1 MiB."));
        const text = await file.text();
        if (source == "csv") find("textarea").value = draft.csv = text;
        else {
            let json;
            try {json = JSON.parse(text);} catch {throw new Error(trUI("Choose a valid JSON directory export."));}
            const staged = await call("idp_push", {users: Array.isArray(json) ? json : json?.users});
            draft.push_id = staged.push_id;
            await inbox();
        }
    });

    const input = () => source == "csv" ? {source, csv:draft.csv} :
        source == "manual" ? {source, rows:draft.rows} : {source, push_id:draft.push_id};
    form.onsubmit = event => {
        event.preventDefault();
        run(async () => {
            invalidate();
            draft.preview = await call("preview", {input:input()});
            if (card.isConnected) {
                await redraw();
                root.querySelector("[data-result]")?.scrollIntoView({block:"nearest"});
            }
        });
    };
    if (draft.preview?.ok_rows) find("[data-pe=commit]").onclick = () => run(async () => {
        const {preview_id, ok_rows, failures} = draft.preview;
        if (!await states.confirmAction({title: trUI`Import ${ok_rows} ${ok_rows == 1 ? trUI("person") : trUI("people")}?`,
            body: trUI`${failures.length ? failures.length + trUI(" invalid rows will be skipped. ") : ""}Invitations are a separate step.`,
            confirmLabel:trUI("Confirm import")})) return;
        if (!card.isConnected) return;
        const result = await call("commit", {input:input(), preview_id});
        Object.assign(draft, {batch:result, preview:null, csv:"", rows:[{}], push_id:null});
        changed();
        if (card.isConnected) await redraw();
    });
    if (batch) {
        find("[data-pe=invite]").onclick = () => invite(batch.batch_id);
        find("[data-pe=rollback]").onclick = () => run(async () => {
            if (!await states.confirmDestructive({title:trUI("Roll back this batch?"),
                body:trUI`Remove the ${batch.ok_rows} imported accounts and their grants.`, confirmLabel:trUI("Roll back")})) return;
            await call("rollback", {import_batch_id:batch.batch_id});
            draft.batch = null;
            invalidate();
            changed();
            if (card.isConnected) await redraw();
        });
    }
    if (source == "idp") await run(inbox);
}
