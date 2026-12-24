/**
 * E5 — weekly locations, office capacity and personal desk reservations.
 * (C) 2026 TekMonks. All rights reserved.
 * License: See the enclosed LICENSE file.
 */

import {trUI, uiLanguage} from "../messages.mjs";
import {apiman} from "../apiclient.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../states.mjs";

const API = "officedays";
const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});

const STATUS_LABELS = {home: trUI("Home"), office: trUI("Office"), elsewhere: trUI("Elsewhere")};

let state = null;

/** Renders the screen. @param {HTMLElement} root */
export async function render(root) {
    const now = new Date();
    const today = new Date(now.getTime() - now.getTimezoneOffset()*60000).toISOString().slice(0,10);
    state = {root, weekStart: _mondayOf(today), today, editingDate: null};
    await _view();
}

async function _view() {
    const root = state.root;
    root.innerHTML = `<div class="page od">${states.loading({rows: 5})}</div>`;
    const loading = root.firstElementChild;
    try {
        const data = await _rest("week_status", {week_start: state.weekStart});
        if (!loading.isConnected) return;
        const today = data.office?.today || state.today;
        if (!data.days.includes(state.date)) state.date = data.days.includes(today) ? today : data.days[0];
        _render(root, data);
    } catch (err) {
        if (!loading.isConnected) return;
        root.innerHTML = states.error({title: trUI("Couldn't load Office days"), what: err.message});
        states.bind(root, {retry: _view});
    }
}

function _render(root, data) {
    root.innerHTML = `<div class="page od">
        <div class="od-head">
            <button class="btn sm" aria-label="${trUI("Previous week")}" data-od="prev">‹</button>
            <div class="grow od-week">
                <div class="up t3">${trUI("Office days")}</div>
                <div class="sm t2">${_dateRange(state.weekStart)}</div>
            </div>
            <button class="btn sm" aria-label="${trUI("Next week")}" data-od="next">›</button>
        </div>

        <div class="od-stats">
            <div class="tr-card"><span class="up t3">${trUI("Your office days")}</span><b>${data.my_days} / ${data.days.length}</b></div>
            <div class="tr-card"><span class="up t3">${trUI("Team average")}</span><b>${trUI`${Number(data.team_average).toFixed(1)} days`}</b></div>
            <div class="tr-card"><span class="up t3">${trUI`Desks free · ${_shortDate(state.date)}`}</span>
                <b>${data.office ? data.office.capacity[state.date].available + " / " + data.office.capacity[state.date].total : "—"}</b></div>
        </div>
        <div class="tr-card od-schedule">
            <div class="sm t2">${trUI("Select a day in your row to set your work location.")}</div>
            <div class="od-grid od-header">
                <span></span>
                ${data.days.map(d => `<span class="t3 xs up">${_shortDate(d)}</span>`).join("")}
            </div>
            ${data.people.map(p => _personRowHtml(p, data.days)).join("")}
        </div>

        ${state.editingDate ? _editPanelHtml(data) : ""}

        ${_deskPanel(data)}
        ${data.can_configure ? _officeSetup(data.office) : ""}
        ${data.co_location.length ? `<div class="tr-panel" style="margin-top:10px">
            ${data.co_location.map(c => `<p class="sm">${trUI`You and ${states.esc(c.with.join(", "))} are in the
                office on ${states.esc(_shortDate(c.date))}.`}</p>`).join("")}
        </div>` : ""}
    </div>`;
    _wire(root, data);
    _wireDesks(root, data);
    // Pick up other people's releases without disturbing forms or confirmation dialogs.
    const page = root.firstElementChild;
    let refreshing = false;
    const idle = () => !document.hidden && !page.inert && !state.editingDate &&
        !page.querySelector("details[open]") && !document.querySelector(".confirm-back");
    const timer = setInterval(async () => {
        if (!page.isConnected) return clearInterval(timer);
        if (refreshing || !idle() || !data.office) return;
        refreshing = true;
        try {
            const latest = await _rest("week_status", {week_start: state.weekStart});
            if (page.isConnected && idle() && JSON.stringify(latest.office) != JSON.stringify(data.office))
                _render(root, latest);
        } catch { /* Keep the last confirmed state until the next poll. */ }
        finally {refreshing = false;}
    }, 15000);
}

function _personRowHtml(person, days) {
    return `<div class="od-grid od-row">
        <span class="sm od-name">${states.esc(person.display_name)}${person.is_self ? trUI(" (you)") : ""}</span>
        ${days.map(d => _cellHtml(person, d)).join("")}
    </div>`;
}

function _cellHtml(person, date) {
    const entry = person.statuses[date];
    const chip = entry ? `<span class="od-chip ${entry.status}">${STATUS_LABELS[entry.status]}${
        entry.location ? ` · ${states.esc(entry.location)}` : ""}</span>` : `<span class="t3 xs">—</span>`;
    if (!person.is_self) return `<span class="od-cell">${chip}</span>`;
    return `<button class="od-cell od-cell-self" data-od="cell" aria-label="${trUI`Edit ${_shortDate(date)}`}" data-date="${states.esc(date)}">${chip}</button>`;
}

function _editPanelHtml(data) {
    const entry = data.people[0].statuses[state.editingDate];
    const booking = data.office?.bookings[state.editingDate];
    return `<div class="tr-panel" style="margin-top:10px">
        <div class="up t3">${states.esc(_shortDate(state.editingDate))}</div>
        ${booking && booking.status != "released" ? `<p class="sm">${trUI("Changing to Home or Elsewhere releases your desk.")}</p>` : ""}
        <div class="row wrap" style="gap:6px;margin-top:6px">
            <label class="tw-field">${trUI("Work location")}
                <select class="inp" required id="od-status">
                    ${["home", "office", "elsewhere"].map(s => `<option value="${s}"${entry?.status == s ? " selected" : ""}>${STATUS_LABELS[s]}</option>`).join("")}
                </select></label>
            <label class="tw-field grow">${trUI("Location")}
                <input class="inp" data-optional id="od-location" placeholder="${trUI("Where, optional — e.g. SF, LDN")}" value="${states.esc(entry?.location || "")}"></label>
            <button class="btn sm pri" data-od="save">${trUI("Save")}</button>
            <button class="btn sm" data-od="cancel-edit">${trUI("Cancel")}</button>
        </div>
    </div>`;
}

function _deskPanel(data) {
    const office = data.office;
    if (!office) return `<div class="tr-card"><b>${trUI("No office configured")}</b>
        <p class="sm t2">${trUI("You can still set your location for each day. Desk booking needs an office and desk list.")}</p></div>`;
    const date = state.date;
    const capacity = office.capacity[date], mine = office.bookings[date];
    const active = mine && mine.status != "released";
    const reservations = data.days.filter(d => office.capacity[d].bookable && office.bookings[d] &&
        office.bookings[d].status != "released");
    return `<div class="tr-card">
        <div class="row wrap"><b>${states.esc(office.name)}</b>
            <span class="sm t2">${states.esc(office.timezone)}${office.release_time ?
                trUI(" · Check in by ") + states.esc(office.release_time) + trUI(" or your desk will be released.") : ""}</span></div>
        <div class="od-dates">${data.days.map(d => {
            const day = office.capacity[d];
            return `<button class="btn" data-od="date" data-date="${d}" aria-pressed="${date == d}">
                ${_shortDate(d)}<b>${day.available ? trUI`${day.available} / ${day.total} free` : trUI("At capacity")}</b></button>`;
        }).join("")}</div>
        ${reservations.length ? `<div><div class="up t3">${trUI("My desk bookings this week")}</div>
            ${reservations.map(d => {
                const booking = office.bookings[d];
                return `<div class="row wrap od-booking">
                    <b>${_shortDate(d)} · ${trUI`Desk ${states.esc(booking.label)}`}</b>
                    <span class="grow">${booking.status == "checked_in" ? trUI("Checked in") : trUI("Reserved")}</span>
                    ${office.capacity[d].can_check_in && booking.status == "reserved" ?
                        `<button class="btn pri" data-od="check_in" data-date="${d}">${trUI("Check in")}</button>` : ""}
                    <button class="btn" data-od="cancel_desk" data-date="${d}">${booking.status == "checked_in" ?
                        trUI("Release desk") : trUI("Cancel booking")}</button>
                </div>`;
            }).join("")}</div>` : ""}
        ${mine && !reservations.includes(date) ? `<div class="row wrap od-booking">
            <b>${trUI`Desk ${states.esc(mine.label)}`}</b>
            ${mine.status == "released" ? trUI("Automatically released") : mine.status == "checked_in" ?
                trUI("Checked in") : trUI("Reserved")}</div>` : ""}
        <div class="row wrap"><strong class="sm">${trUI`${_shortDate(date)} · Desks`}</strong>
            <span class="sm t2">${!capacity.bookable ? trUI("Past date") : !capacity.available ?
                trUI("Office at capacity") : capacity.requires_check_in ? trUI("Book only if you are at the office now.") :
                trUI("Booking sets your location to Office.")}</span></div>
        <div class="od-desks">${office.desks.map(desk => {
            const free = desk.available.includes(date);
            return `<div class="od-desk"><div class="grow"><b>${states.esc(desk.label)}</b>
                <div class="sm t2">${states.esc(desk.facilities || trUI("No facilities listed"))}</div></div>
                ${free && capacity.bookable && !active ?
                    `<button class="btn pri" data-od="book_desk" data-id="${states.esc(desk.desk_id)}">
                        ${capacity.requires_check_in ? trUI("Book and check in") : trUI("Book desk")}</button>` :
                    `<span class="sm">${free ? trUI("Available") : active && desk.desk_id == mine.desk_id ? trUI("Your desk") : trUI("Booked")}</span>`}
            </div>`;
        }).join("")}</div>
    </div>`;
}

function _deskInputs(desk = {}) {
    return `<div class="row wrap od-inputs">
        <label class="tw-field">${trUI("Desk label")}
            <input class="inp" required maxlength="80" pattern=".*\\S.*" placeholder="${trUI("Desk label")}" aria-label="${trUI("Desk label")}" value="${states.esc(desk.label || "")}"></label>
        <label class="tw-field grow">${trUI("Facilities")}
            <input class="inp" data-optional maxlength="300" placeholder="${trUI("Facilities")}" aria-label="${trUI("Facilities")}" value="${states.esc(desk.facilities || "")}"></label>
        <button type="button" class="btn" data-od="remove">${trUI("Remove")}</button></div>`;
}

function _officeSetup(office) {
    return `<details class="tr-card"><summary>${trUI("Configure office")}</summary><form id="od-setup">
        <div class="row wrap od-inputs">
            <label>${trUI("Office name")} <input class="inp" name="office" maxlength="100" required pattern=".*\\S.*" value="${states.esc(office?.name || "")}"></label>
            <label>${trUI("Time zone")} <input class="inp" name="timezone" maxlength="80" required pattern=".*\\S.*" value="${states.esc(office?.timezone ||
                Intl.DateTimeFormat().resolvedOptions().timeZone)}"></label>
            <label>${trUI("Release unclaimed desks at")} <input class="inp" data-optional type="time" name="release" value="${states.esc(office?.release_time || "")}"></label>
        </div>
        <p class="sm t2">${trUI("Leave the time blank to disable automatic release. Keep existing desk labels to preserve reservations.")}</p>
        <div id="od-desks">${(office?.desks || [{}]).map(_deskInputs).join("")}</div>
        <div class="row wrap od-inputs"><button type="button" class="btn" data-od="add">${trUI("Add desk")}</button>
            <span class="sm t2 grow" data-desk-count aria-live="polite"></span>
            <span role="alert" id="od-save-error" class="sm" data-office-error></span>
            <button class="btn pri" type="submit" aria-describedby="od-save-error">${trUI("Save office")}</button>
        </div></form></details>`;
}

function _wireDesks(root, data) {
    const form = root.querySelector("#od-setup");
    const update = () => {
        const count = form.querySelectorAll("#od-desks .od-inputs").length;
        form.querySelector("[data-desk-count]").textContent = trUI`Desk capacity · ${count}`;
        form.querySelector("[data-office-error]").textContent = "";
        form.querySelector('[type="submit"]').textContent = trUI("Save office");
    };
    if (form) {
        update();
        form.addEventListener("input", update);
    }
    form?.addEventListener("click", event => {
        const action = event.target.dataset.od;
        if (action == "add") form.querySelector("#od-desks").insertAdjacentHTML("beforeend", _deskInputs());
        if (action == "remove") event.target.parentElement.remove();
        if (action == "add" || action == "remove") update();
    });
    form?.addEventListener("submit", async event => {
        event.preventDefault();
        const desks = [...form.querySelectorAll("#od-desks .od-inputs")].map(row => {
            const [label, facilities] = row.querySelectorAll("input");
            return {label: label.value.trim(), facilities: facilities.value.trim()};
        });
        const error = form.querySelector("[data-office-error]");
        if (!desks.length) {error.textContent = trUI("Add at least one desk."); return;}
        if (new Set(desks.map(d => d.label.toLowerCase())).size !== desks.length) {
            error.textContent = trUI("Desk labels must be unique.");
            return;
        }
        error.textContent = "";
        await _save(root, "configure_office", {name: form.elements.office.value.trim(), timezone: form.elements.timezone.value.trim(),
            release_time: form.elements.release.value || null, desks});
    });
    for (const button of root.querySelectorAll('[data-od="date"]')) button.onclick = () => {
        state.date = button.dataset.date;
        _render(root, data);
    };
    for (const button of root.querySelectorAll('[data-od="book_desk"],[data-od="cancel_desk"],[data-od="check_in"]'))
        button.onclick = async () => {
            const date = button.dataset.date || state.date, op = button.dataset.od;
            const booking = data.office.bookings[date];
            if (op == "cancel_desk") {
                if (!await states.confirmAction({title: trUI("Release this desk?"),
                    body: [booking.label, _shortDate(date), data.office.name].join(" · "),
                    collateral: [trUI("Your work location will stay unchanged.")],
                    confirmLabel: trUI("Release desk"), cancelLabel: trUI("Keep booking")})) return;
                if (!button.isConnected) return;
            }
            state.date = date;
            await _save(root, op, {status_date: date, desk_id: button.dataset.id || booking?.desk_id,
                booking_id: op == "cancel_desk" ? booking.booking_id : undefined,
                check_in: data.office.capacity[date].requires_check_in});
        };
}

async function _save(root, op, payload) {
    const screen = root.querySelector(".od");
    if (screen.inert) return;
    screen.inert = true;
    try {
        await _rest(op, payload);
        if (!screen.isConnected) return;
        states.toast({message: op == "configure_office" ? trUI("Office saved.") :
            op == "cancel_desk" ? trUI("Desk released.") : trUI("Saved.")});
        state.editingDate = null;
        await _view();
    } catch (err) {
        if (!screen.isConnected) return;
        screen.inert = false;
        if (op == "configure_office") {
            const form = screen.querySelector("#od-setup");
            form.querySelector("[data-office-error]").textContent = err.message;
            const retry = form.querySelector('[type="submit"]');
            retry.textContent = trUI("Retry save");
            retry.focus();
            retry.scrollIntoView({block: "nearest"});
            return;
        }
        states.toast({message: err.message, ms: 8000});
        if (["book_desk", "check_in", "cancel_desk"].includes(op)) await _view();
    }
}

function _wire(root, data) {
    root.querySelector("[data-od=\"prev\"]").addEventListener("click", _ => _shift(-7));
    root.querySelector("[data-od=\"next\"]").addEventListener("click", _ => _shift(7));
    for (const cell of root.querySelectorAll("[data-od=\"cell\"]")) cell.addEventListener("click", _ => {
        state.date = state.editingDate = cell.getAttribute("data-date"); _render(root, data);
    });
    root.querySelector("[data-od=\"cancel-edit\"]")?.addEventListener("click", _ => {
        state.editingDate = null; _render(root, data);
    });
    root.querySelector("#od-status")?.addEventListener("change", () => {
        const location = root.querySelector("#od-location");
        if (location.value == data.office?.name) location.value = "";
    });
    root.querySelector("[data-od=\"save\"]")?.addEventListener("click", async _ => {
        const status = root.querySelector("#od-status").value;
        const location = root.querySelector("#od-location").value.trim() || null;
        await _save(root, "set_status", {status_date: state.editingDate, status, location});
    });
}

function _shift(days) {
    const d = new Date(`${state.weekStart}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    state.weekStart = d.toISOString().substring(0, 10);
    state.editingDate = null;
    _view();
}

const _mondayOf = iso => {
    const d = new Date(`${iso}T00:00:00Z`);
    const day = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() - day + 1);
    return d.toISOString().substring(0, 10);
};
const _dateFor = (weekStart, i) => {
    const d = new Date(`${weekStart}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + i);
    return d.toISOString().substring(0, 10);
};
const _dateRange = weekStart => {
    const fmt = iso => new Date(`${iso}T00:00:00Z`).toLocaleDateString(uiLanguage, {timeZone: "UTC", day: "numeric", month: "short"});
    return `${fmt(weekStart)} – ${fmt(_dateFor(weekStart, 4))}`;
};
const _shortDate = iso => new Date(`${iso}T00:00:00Z`).toLocaleDateString(uiLanguage, {timeZone: "UTC", weekday: "short", day: "numeric"});

async function _rest(op, extra = {}) {
    const read = op == "week_status";
    const response = await apiman.rest({url: APP_CONSTANTS.API_PATH + "/" + API + (read ? "" : "post"),
        type: read ? "GET" : "POST", req: {op, ..._me(), ...extra}, sendToken: true, sendErrResp: true, timeout: 20000});
    if (!response?.result) throw new Error(response?.reason || trUI("The office service did not respond. Please try again."));
    return response;
}
