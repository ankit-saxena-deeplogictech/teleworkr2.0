/**
 * A2 — the shell, and A7 — the projection that fills it.
 *
 * The nav is not built here. It is fetched, already decided, from the server: a
 * client that computes its own menu from a role name is a role fork waiting to
 * happen, and it also tells the person what exists that they cannot have. What
 * arrives is a list of surfaces this person can reach, and this module draws it.
 *
 * Hiding is a courtesy. Every action behind every surface is still refused by the
 * permission engine on its own terms.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

import {createWorkspace} from "./workspace.mjs";
import {effectiveTheme} from "./navigation.mjs";
import {language} from "./language.mjs";
import {trUI, englishSuffix, uiLanguage, statusLabel} from "./messages.mjs";
import {session} from "/framework/js/session.mjs";
import {apiman} from "./apiclient.mjs";
import {states} from "./states.mjs";
import {locale} from "./locale.mjs";
import {localClock, localDate, safeZone, setUserZone, userZone} from "./timezone.mjs";
import {meetingAlert, meetingCategories} from "../push/meeting.mjs";
import {alertMeetings, watchMeetings, wireMeetingAlerts} from "./meetingalerts.mjs";
import {render as renderDayBoard} from "./screens/dayboard.mjs";
import {render as renderTraining} from "./screens/training.mjs";
import {render as renderSurveys} from "./screens/surveys.mjs";
import {render as renderTasks} from "./screens/tasks.mjs";
import {render as renderTimesheet} from "./screens/timesheet.mjs";
import {render as renderTeam} from "./screens/team.mjs";
import {render as renderCalendar} from "./screens/calendar.mjs";
import {render as renderLeave} from "./screens/leave.mjs";
import {render as renderPolicy} from "./screens/policy.mjs";
import {render as renderRuns} from "./screens/runs.mjs";
import {render as renderPeople} from "./screens/people.mjs";
import {render as renderDisclosure} from "./screens/disclosure.mjs";
import {render as renderRecruitment} from "./screens/recruitment.mjs";
import {render as renderWellbeing} from "./screens/wellbeing.mjs";
import {render as renderWiki} from "./screens/wiki.mjs";
import {render as renderAccess} from "./screens/access.mjs";
import {renderJoinRequest, stopJoinRequest} from "./screens/joinrequests.mjs";
import {render as renderData} from "./screens/data.mjs";
import {render as renderIdentity} from "./screens/identity.mjs";
import {render as renderSecurity} from "./screens/security.mjs";
import {render as renderActivity} from "./screens/activity.mjs";
import {render as renderChat} from "./screens/chat.mjs";
import {render as renderTelemeet, showCall, stopCall} from "./screens/telemeet.mjs";
import {render as renderAudit} from "./screens/audit.mjs";
import {render as renderWindows} from "./screens/windows.mjs";
import {render as renderOfficedays} from "./screens/officedays.mjs";
import {render as renderApprovals} from "./screens/approvals.mjs";
import {render as renderWorkload} from "./screens/workload.mjs";
import {render as renderReports} from "./screens/reports.mjs";
import {render as renderApps} from "./screens/apps.mjs";
import {render as renderMetrics} from "./screens/metrics.mjs";
import {render as renderSettings} from "./screens/settings.mjs";
import {omniBar} from "../components/omni-bar/omni-bar.mjs";

const API_SHELL = "shell", API_CLOCK = "clock", API_NOTIF = "notifications", API_CHAT = "chat";

/**
 * Screens land one increment at a time. A surface with no entry here still shows
 * — the catalogue and the person's access to it are already decided by A7 — but
 * renders the "not built yet" placeholder instead of a page. Adding a screen is
 * one line here, not a branch in setSurface.
 */
const SCREENS = {day: renderDayBoard, training: renderTraining, trainingtrack: renderTraining,
    surveys: renderSurveys, surveybuild: renderSurveys, tasks: renderTasks, timesheet: renderTimesheet,
    team: renderTeam, calendar: renderCalendar, leave: renderLeave, policy: renderPolicy, runs: renderRuns,
    people: renderPeople,
    me: renderDisclosure, recruitment: renderRecruitment, wellbeing: renderWellbeing, wiki: renderWiki,
    permissions: renderAccess, data: renderData, identity: renderIdentity, security: renderSecurity, activity: renderActivity, chat: renderChat, telemeet: renderTelemeet,
    audit: renderAudit, windows: renderWindows, officedays: renderOfficedays, approvals: renderApprovals,
    workload: renderWorkload, reports: renderReports, apps: renderApps, metrics: renderMetrics,
    settings: renderSettings};
const CLOCK_POLL_MS = 30000;        // the server is the record; the local tick is only the seconds between polls
const NOTIF_POLL_MS = 2000, NOTIF_FEED_MS = 10000;
const CHAT_POLL_MS = 20000;
const THEME_KEY = "__teleworkr_theme";
const A11Y_KEY = "__teleworkr_a11y_prefs";   // I2 slice 1 — client-local, same as THEME_KEY: purely presentational, no server meaning

/** A9: category label and whether the person may change its volume — mirrors lib/notifications.js's own CATALOGUE. */
const CATEGORY_META = {
    security_incident: {label: trUI("Security incident affecting you"), mutable: false},
    account_deprovisioned: {label: trUI("Your account was deprovisioned"), mutable: false},
    access_requested: {label: trUI("New access request"), mutable: true},
    access_approved: {label: trUI("Your access request was approved."), mutable: true},
    access_rejected: {label: trUI("Your access request was rejected."), mutable: true},
    approval_sla: {label: trUI("Approval waiting past SLA"), mutable: true},
    became_blocker: {label: trUI("You became the blocker"), mutable: true},
    leave_decision: {label: trUI("Leave decision on your request"), mutable: false},
    ...meetingCategories,
    page_past_review: {label: trUI("Page you own is past review"), mutable: true},
    wellbeing_signal: {label: trUI("Wellbeing signal lit"), mutable: true},
    task_assigned: {label: trUI("Task assigned to you"), mutable: true},
    timesheet_reminder: {label: trUI("Your timesheet needs submitting"), mutable: true},
    comment_mention: {label: trUI("Comment, mention, wiki change"), mutable: true}
};

let workspace, chromeController;
let projection = null, currentSurface = null, clockState = null, clockTimer = null, pollTimer = null, dateTimer = null;
let notifWatch = null, notifTimer = null, notifTab = "feed", chatTimer = null;
let wizardStep = 1, wizardSkipped = false, wizardTimezone = null, wizardRoster = null;

const _me = _ => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});

/**
 * Boots the shell into the page. Called once, from main.html.
 */
async function initShell() {
    chromeController?.abort();
    currentSurface = workspace = null;
    wizardStep = 1; wizardSkipped = false; wizardTimezone = wizardRoster = null;
    document.documentElement.lang = uiLanguage;
    _applyTheme(session.get(THEME_KEY)?.toString());
    _applyA11yPrefs(_a11yPrefs());
    document.querySelector("#surface").innerHTML = states.loading({rows: 4});
    if (!await refreshProjection()) return;
    _wireChrome();
    clearInterval(dateTimer);
    dateTimer = setInterval(_paintWhen, 30000);

    // B2: first sign-in, no working window declared yet. Skippable — the
    // ongoing nag lives in the banner projectAsync now populates, not in
    // anything this wizard itself persists.
    if (projection.window_declared === false && !wizardSkipped) {_renderFirstRunWizard(); return;}

    await _enterShell();
}

/** The normal shell's own boot tail — shared by initShell and the wizard's Skip/Finish paths. */
async function _enterShell() {
    workspace = createWorkspace({navigate: setSurface, dismissPopovers: _dismissPopovers, signal: chromeController.signal});
    _renderChrome();
    await _refreshClock();
    pollTimer = setInterval(_refreshClock, CLOCK_POLL_MS);
    watchMeetings(_openMeetings);
    notifWatch = {fetched: 0};
    document.addEventListener("visibilitychange", _syncVisibleBell);
    window.addEventListener("online", _syncVisibleBell);
    notifTimer = setInterval(_refreshNotifBadge, NOTIF_POLL_MS);
    _refreshNotifBadge(true);
    await _refreshChatBadge();
    chatTimer = setInterval(_refreshChatBadge, CHAT_POLL_MS);

    const wanted = window.teleworkrInitialSurface || window.location.hash.slice(1);
    delete window.teleworkrInitialSurface;
    window.addEventListener("hashchange", _taskLocationChanged);
    if (!_openTaskLocation(wanted)) setSurface(_canReach(wanted) ? wanted : projection.home);
}

// Direct links go through the same capability gate and task lookup as search.
function _openTaskLocation(location) {
    const task = /^tasks\/(TASK-\d+)$/.exec(location);
    if (!task) return false;
    setSurface("tasks", {type: "task", id: task[1]});
    return true;
}

function _taskLocationChanged() {
    _openTaskLocation(window.location.hash.slice(1));
}

/**
 * Re-reads the projection. Called on boot and whenever a grant may have changed —
 * an expired elevation should take its tab away without a sign-out.
 * @returns true if a projection was obtained
 */
async function refreshProjection() {
    const me = _me();
    let response; try {
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_SHELL}`, "GET", {op: "bootstrap", ...me}, true);
    } catch (err) {response = null; LOG.error(`Shell bootstrap failed: ${err}`);}

    if (me.id !== _me().id || me.org !== _me().org) return false;
    if (!response || !response.result) {
        // First-run: the org named by the IdP does not exist yet. Phase 0's
        // gate is "create an org, sign in via IdP" — this is the create half,
        // and it is the one failure the shell answers with a form instead of
        // an error.
        const loginResponse = session.get(APP_CONSTANTS.LOGIN_RESPONSE);
        if (loginResponse?.provisioning_status == "no_org") {
            _renderOrgBootstrap(loginResponse);
            document.querySelector("#tabs").innerHTML = "";
            return false;
        }

        // The shell itself could not load. This is the one error that cannot be
        // rendered inside the shell, so it replaces it.
        const root = document.querySelector("#surface");
        root.innerHTML = states.error({title: trUI("TeleWorkr could not start"),
            what: response?.reason || trUI("The server did not respond."),
            safe: trUI("Nothing you have recorded is affected."),
            reference: `SHELL-${Date.now().toString(36).toUpperCase().slice(-4)}`});
        states.bind(root, {retry: _ => window.location.reload()});
        document.querySelector("#tabs").innerHTML = "";
        return false;
    }

    if (["en", "hi", "ja"].includes(response.language) && response.language !== uiLanguage) {
        language.changeLanguage(response.language);
        return false;
    }
    projection = response;
    setUserZone(projection.person?.home_timezone || projection.window_timezone || "UTC");
    _paintWhen();
    if (projection.access_required) {
        document.querySelector(".hdr").classList.add("awaiting-access");
        await renderJoinRequest(document.querySelector("#surface"));
        return false;
    }
    if (projection.org_missing) {
        // First-run, decided by the server: the org the IdP named does not
        // exist. Render the creation form regardless of what the login result
        // carried, so a stale login response can never blank the screen.
        const loginResponse = session.get(APP_CONSTANTS.LOGIN_RESPONSE);
        _renderOrgBootstrap({suborg: loginResponse?.suborg || loginResponse?.org || null,
            org: projection.org_id});
        document.querySelector("#tabs").innerHTML = "";
        return false;
    }
    if (workspace) _renderChrome();
    return true;
}

/**
 * The first-run screen: the IdP verified this person and named an org that
 * does not exist here yet. Creating it makes them its first admin — the Phase
 * 0 gate, rendered as a form rather than an error.
 *
 * @param {object} loginResponse The stored login result (org/suborg claims)
 */
function _renderOrgBootstrap(loginResponse) {
    const root = document.querySelector("#surface");
    const today = localDate();
    const orgName = loginResponse.suborg || loginResponse.org || "";
    root.innerHTML = `<div class="page">
        <div class="orgboot">
            <div class="up t3">${trUI("TeleWorkr · first sign-in")}</div>
            <h2>${trUI("Set up your organisation")}</h2>
            <p class="t2 sm">${trUI("Your identity is verified.")} <b>${states.esc(orgName)}</b> ${trUI("does not exist\n                here yet — creating it makes you its first admin.")}</p>
            <div class="orgboot-form">
                <label class="col sm t3">${trUI("Organisation name")}
                    <input class="inp" id="ob-name" aria-required="true" value="${states.esc(orgName)}"></label>
                <label class="col sm t3">${trUI("Home jurisdiction")}
                    <input class="inp" id="ob-home" data-optional placeholder="e.g. IN"></label>
                <label class="col sm t3">${trUI("Your jurisdiction")}
                    <input class="inp" id="ob-jur" aria-required="true" placeholder="e.g. IN"></label>
                <label class="col sm t3">${trUI("Start date")}
                    <input class="inp" id="ob-start" aria-required="true" type="date" value="${today}"></label>
                <label class="col sm t3">${trUI("Employment status")}
                    <select class="inp" id="ob-status" aria-required="true">
                        <option value="active">${trUI("active")}</option><option value="on_probation">${trUI("on probation")}</option>
                        <option value="terminated">${trUI("terminated")}</option><option value="retired">${trUI("retired")}</option>
                    </select></label>
                <label class="col sm t3">${trUI("Contract type")}
                    <select class="inp" id="ob-contract" aria-required="true">
                        <option value="employee">${trUI("employee")}</option><option value="contractor">${trUI("contractor")}</option>
                    </select></label>
                <button class="btn pri" id="ob-create">${trUI("Create organisation")}</button>
            </div>
            <div id="ob-error" class="t3 sm"></div>
        </div>
    </div>`;

    root.querySelector("#ob-create").addEventListener("click", async _ => {
        const button = root.querySelector("#ob-create");
        button.disabled = true;
        const response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/org`, "GET",
            {op: "create", ..._me(),
                name: root.querySelector("#ob-name").value.trim(),
                home_jurisdiction: root.querySelector("#ob-home").value.trim(),
                jurisdiction: root.querySelector("#ob-jur").value.trim(),
                start_date: root.querySelector("#ob-start").value,
                employment_status: root.querySelector("#ob-status").value,
                contract_type: root.querySelector("#ob-contract").value}, true);
        if (!response?.result) {
            button.disabled = false;
            root.querySelector("#ob-error").textContent =
                response?.reason || trUI("The organisation could not be created.");
            return;
        }
        states.toast({message: trUI("Organisation created — you are its first admin.")});
        window.location.reload();
    });
}

/**
 * B2 — first sign-in, no working window declared yet. Two screens, matching
 * the wireframe's own layout: identity/timezone confirmation, then the
 * window form and the tracking disclosure shown together (one grid, not
 * sequential pages). Skippable from either — the ongoing reminder lives in
 * the banner projectAsync already populates when no window exists, so
 * skipping here loses nothing permanent.
 */
function _renderFirstRunWizard() {
    if (wizardStep == 1) return _renderWizardStep1();
    return _renderWizardStep2();
}

function _renderWizardStep1() {
    const root = document.querySelector("#surface");
    document.querySelector("#tabs").innerHTML = "";
    const person = projection.person || {};
    if (!wizardTimezone) wizardTimezone = projection.person?.home_timezone || projection.window_timezone ||
        safeZone(Intl.DateTimeFormat().resolvedOptions().timeZone) || "UTC";

    root.innerHTML = `<div class="page">
        <div class="orgboot">
            <div class="up t3">${trUI("TeleWorkr · first sign-in")}</div>
            <h2>${trUI`Welcome, ${states.esc(person.display_name || person.email || "")}`}</h2>
            <p class="t2 sm">${states.esc(person.email || "")}</p>
            <div class="orgboot-form">
                <label class="col sm t3" style="grid-column:1/-1">${trUI("Home timezone")}
                    <input class="inp" id="wz-tz" data-optional value="${states.esc(wizardTimezone)}"></label>
                <button class="btn pri" id="wz-continue">${trUI("Continue")}</button>
                <button class="btn" id="wz-skip">${trUI("Skip — you can finish later")}</button>
            </div>
        </div>
    </div>`;

    root.querySelector("#wz-continue").addEventListener("click", _ => {
        wizardTimezone = root.querySelector("#wz-tz").value.trim() || wizardTimezone;
        if (!_validWizardZone(wizardTimezone)) return;
        wizardStep = 2; _renderFirstRunWizard();
    });
    root.querySelector("#wz-skip").addEventListener("click", _ => {wizardSkipped = true; _enterShell();});
}

async function _renderWizardStep2() {
    const root = document.querySelector("#surface");
    root.innerHTML = `<div class="page">${states.loading({rows: 4})}</div>`;
    if (!wizardRoster) {
        const response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/calendar`, "GET",
            {op: "roster", date: localDate(undefined, wizardTimezone), ..._me()}, true);
        wizardRoster = response?.roster || [];
    }

    root.innerHTML = `<div class="page">
        <div class="up t3">${trUI("TeleWorkr · first sign-in")}</div>
        <h2 style="margin-top:4px">${trUI("Your working window")}</h2>
        <p class="t2 sm">${trUI("Declaring it is what makes the overlap board, send-later and your own capacity view work.")}</p>
        <div class="row wrap" style="gap:14px;margin-top:14px;align-items:flex-start">
            <div class="tr-card" style="flex:1;min-width:280px">
                <div class="up t3">${trUI("Hours")}</div>
                <div class="row wrap" style="gap:8px;margin-top:8px">
                    <label class="tw-field">${trUI("Start time")}<input aria-required="true" class="inp" id="wz-start" type="time" value="09:00" style="width:110px"></label>
                    <label class="tw-field">${trUI("End time")}<input aria-required="true" class="inp" id="wz-end" type="time" value="17:30" style="width:110px"></label>
                </div>
                <label class="tw-field" style="margin-top:6px;width:100%">${trUI("Timezone")}<input aria-required="true" class="inp" id="wz-window-tz" value="${states.esc(wizardTimezone)}" style="margin-top:4px;width:100%"></label>
                <div class="sm t3" style="margin-top:8px">${trUI("Days")}</div>
                <div class="row wrap" style="gap:4px;margin-top:4px">
                    ${[1,2,3,4,5,6,7].map(d => `<label class="sm"><input type="checkbox" data-wz-day="${d}"${d<=5?" checked":""}> ${[trUI("Mon"),trUI("Tue"),trUI("Wed"),trUI("Thu"),trUI("Fri"),trUI("Sat"),trUI("Sun")][d-1]}</label>`).join("")}
                </div>
                <div class="sm t3" style="margin-top:8px" id="wz-target"></div>
                <button class="btn sm" id="wz-preview" style="margin-top:10px">${trUI("Preview against the team")}</button>
                <div class="sm" id="wz-preview-result" style="margin-top:6px"></div>
            </div>
            <div class="tr-card" style="flex:1;min-width:280px">
                <div class="up t3">${trUI("What TeleWorkr records")}</div>
                <div class="sm" style="margin-top:8px">
                    <div class="row" style="gap:8px"><span class="chip">${trUI("Yes")}</span><span class="grow">${trUI("Clock in and out times, and which task the timer is on")}</span></div>
                    <div class="row" style="gap:8px;margin-top:6px"><span class="chip">${trUI("Yes")}</span><span class="grow">${trUI("Which apps you launch from TeleWorkr, and when")}</span></div>
                    <div class="row" style="gap:8px;margin-top:6px"><span class="chip">${trUI("Yes")}</span><span class="grow">${trUI("Idle periods over 10 minutes — you always get to keep or discard them")}</span></div>
                    <div class="row" style="gap:8px;margin-top:6px"><span class="chip warn">${trUI("No")}</span><span class="grow">${trUI("Screenshots, keystrokes, your screen, or anything outside TeleWorkr")}</span></div>
                    <div class="row" style="gap:8px;margin-top:6px"><span class="chip warn">${trUI("No")}</span><span class="grow">${trUI("Your location beyond the timezone you set above")}</span></div>
                </div>
                <div class="sm t3" style="margin-top:10px">${trUI("Your manager sees weekly totals and task time — not minute-by-minute activity.")}</div>
            </div>
        </div>
        <div class="row wrap" style="gap:8px;margin-top:14px">
            <button class="btn" id="wz-back">${trUI("Back")}</button>
            <button class="btn pri" id="wz-finish">${trUI("I understand — finish setup")}</button>
            <button class="btn" id="wz-skip">${trUI("Skip — you can finish later")}</button>
        </div>
    </div>`;

    const paintTarget = _ => {
        const start = _wzMinutes(root.querySelector("#wz-start").value), end = _wzMinutes(root.querySelector("#wz-end").value);
        const span = end > start ? end - start : (1440 - start) + end;
        root.querySelector("#wz-target").textContent = trUI`Daily target: ${Math.floor(span/60)}h ${String(span%60).padStart(2,"0")}m`;
    };
    root.querySelector("#wz-start").addEventListener("input", paintTarget);
    root.querySelector("#wz-end").addEventListener("input", paintTarget);
    paintTarget();

    root.querySelector("#wz-back").addEventListener("click", _ => {wizardStep = 1; _renderFirstRunWizard();});
    root.querySelector("#wz-skip").addEventListener("click", _ => {wizardSkipped = true; _enterShell();});

    root.querySelector("#wz-preview").addEventListener("click", async _ => {
        const myId = projection.person?.person_id, managerId = projection.employment?.manager_person_id;
        const siblings = wizardRoster.filter(p => p.manager_person_id == managerId && p.person_id != myId);
        const cohort = (siblings.length ? siblings : wizardRoster.filter(p => p.person_id != myId)).slice(0, 3);
        const result = root.querySelector("#wz-preview-result");
        if (!cohort.length) {result.textContent = trUI("No colleagues to compare against yet."); return;}
        result.textContent = trUI("Checking…");

        // Reads colleagues' own already-declared hours rather than simulating the
        // form's unsaved values — team_overlap only ever reads from the database,
        // and there is nothing to preview against for someone who hasn't saved yet.
        const response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/windows`, "GET",
            {op: "team_overlap", person_ids: cohort.map(p => p.person_id),
                date: localDate(undefined, wizardTimezone), ..._me()}, true);
        if (!response?.result) {result.textContent = trUI("Couldn't check right now."); return;}

        const declared = response.per_person.filter(p => p.workday && p.span);
        if (!declared.length) {
            result.textContent = trUI`${cohort.length} nearby colleague${englishSuffix(cohort.length)}, none with hours declared yet.`;
            return;
        }
        result.innerHTML = declared.map(p => {
            const name = cohort.find(c => c.person_id == p.person_id)?.display_name || p.person_id;
            const zone = p.timezone || userZone();
            return `${states.esc(name)}: ${localClock(p.span.from*60, zone)}–${localClock(p.span.to*60, zone)} ${states.esc(zone)}`;
        }).join("<br>");
    });

    root.querySelector("#wz-finish").addEventListener("click", async _ => {
        const days = [...root.querySelectorAll("[data-wz-day]:checked")].map(b => Number(b.getAttribute("data-wz-day")));
        if (!days.length) {states.toast({message: trUI("Pick at least one working day.")}); return;}
        const timezone = root.querySelector("#wz-window-tz").value.trim();
        if (!_validWizardZone(timezone)) return;
        const button = root.querySelector("#wz-finish");
        button.disabled = true;
        let response;
        try {
            response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/windows`, "GET",
                {op: "set", timezone, home_timezone: wizardTimezone,
                    start_minute: _wzMinutes(root.querySelector("#wz-start").value),
                    end_minute: _wzMinutes(root.querySelector("#wz-end").value), days,
                    valid_from: localDate(undefined, timezone), ..._me()}, true);
        } catch (err) {LOG.error(`Window setup failed: ${err}`);}
        if (!button.isConnected) return;
        if (!response?.result) {
            button.disabled = false;
            states.toast({message: response?.reason || trUI("Could not save your working window.")});
            return;
        }
        states.toast({message: trUI("Working window set.")});
        if (await refreshProjection()) await _enterShell();
    });
}

const _wzMinutes = hhmm => {const [h, m] = (hhmm||"0:0").split(":").map(Number); return h*60 + (m||0);};
function _validWizardZone(timeZone) {
    if (safeZone(timeZone)) return true;
    states.toast({message: trUI("Enter an IANA time zone, such as Europe/London.")});
    return false;
}

/**
 * Switches the visible surface. Refuses to open one the projection does not
 * contain, rather than rendering a screen whose every call would be refused.
 * @param {string} surfaceId The surface to show
 */
function setSurface(surfaceId, item) {
    if (!projection) return;
    if (!_canReach(surfaceId)) {
        const root = document.querySelector("#surface");
        showCall(root, false);
        root.innerHTML = states.denied({title: trUI("Permission denied"),
            who_can: trUI("Your administrator can grant the capability it needs."), actions: []});
        return;
    }

    const moveFocus = currentSurface !== null;
    currentSurface = surfaceId;
    window.history.replaceState(null, "", `#${surfaceId}`);
    _dismissPopovers();
    const surface = _surface(surfaceId);
    workspace?.activate(surface);
    const content = document.querySelector("#content");
    const root = document.querySelector("#surface");
    content.scrollTop = 0;
    if (moveFocus) content.focus({preventScroll: true});
    const screen = SCREENS[surfaceId];
    if (showCall(root, surfaceId == "telemeet") && surfaceId == "telemeet") return;
    if (screen) return screen(root, item);

    // No screen registered yet. Say so plainly rather than rendering an empty
    // page that looks like a bug — access to the surface is already decided,
    // only the screen itself is still pending.
    root.innerHTML = `<div class="page">
        <h2 class="disp" style="font-size:19px">${states.esc(trUI(surface.label))}</h2>
        <p class="t2 sm" style="margin-top:4px">${trUI`Wireframe ${states.esc(surface.screen)} · ${states.esc(surface.classification)} surface`}</p>
        <div style="margin-top:22px">${states.empty({
            title: trUI("This screen is not built yet"),
            body: trUI("The surface is in the catalogue and your access to it is already decided. The screen itself lands in a later increment.")})}</div>
    </div>`;
}

const _canReach = surfaceId => Boolean(surfaceId) && Boolean(_surface(surfaceId));
const _reachable = _ => [...(projection?.tabs||[]),
    ...(projection?.consoles||[]).flatMap(group => group.surfaces)];
const _surface = surfaceId => _reachable().find(surface => surface.id == surfaceId);

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------

function _renderChrome() {
    _renderIdentity();
    _renderMeMenu();
    workspace.render(projection);
    _renderBanners();
}

function _closeProfile() {
    document.querySelector("#memenu")?.classList.remove("on");
    document.querySelector("#avatar")?.setAttribute("aria-expanded", "false");
}

function _dismissPopovers() {
    _closeProfile();
    _closeNotifPanel();
}

const _theme = () => effectiveTheme(document.documentElement.dataset.theme, matchMedia("(prefers-color-scheme: light)").matches);
function _renderMeMenu() {
    const labels = new Map([["admin", trUI("Org admin")], ["hr", trUI("HR")], ["lead", trUI("Team lead")],
        ["employee", trUI("Employee")], ["guest", trUI("Guest")]]);
    const name = projection.person?.display_name?.trim() || projection.person?.email;
    const roles = projection.roles?.map(role => labels.get(role) || role).join(" · ");
    document.querySelector("#me-info").innerHTML = `<strong>${states.esc(name)}</strong>
        <div class="sm t2">${states.esc(roles || (projection.roles ? trUI("No role assigned") : trUI("Role unavailable")))}</div>`;
    document.querySelector("#overlap").hidden = !_canReach("team");
    document.querySelector("#me-actions").innerHTML = `<button type="button" data-me="theme"></button>
        <button type="button" data-me="signout">${trUI("Sign out")}</button>`;
    document.querySelector('[data-me="theme"]').onclick = () => {
        const next = _theme() === "day" ? "night" : "day";
        _applyTheme(next);
        session.set(THEME_KEY, next);
        _closeProfile();
        document.querySelector("#avatar").focus();
    };
    document.querySelector('[data-me="signout"]').onclick = () =>
        window.monkshu_env.apps[APP_CONSTANTS.APP_NAME].main.logoutClicked();
}

function _renderIdentity() {
    const person = projection.person||{}, employment = projection.employment;
    const name = person.display_name || person.email || "";
    const avatar = document.querySelector("#avatar");
    avatar.textContent = (name.trim()[0]||"?").toUpperCase();
    avatar.setAttribute("aria-label", trUI("Profile") + " · " + name);
    avatar.title = employment ? `${name} · ${employment.jurisdiction} · ${statusLabel(employment.status)}` : name;
}

/** A2's system banner slot. An empty list means nothing is degraded — never that nothing was checked. */
function _renderBanners() {
    const region = document.querySelector("#banners");
    const banners = projection.banners||[];
    region.innerHTML = banners.map(banner => {
        const level = {blocked: "block", degraded: "warn", read_only: "warn",
            local_only: "info", queued: "queued"}[banner.level] || "info";
        return `<div class="banner ${level}" role="status">
            <span>${states.esc(trUI(banner.message))}</span>
            ${banner.what_to_do ? `<span class="what">${states.esc(trUI(banner.what_to_do))}</span>` : ""}
        </div>`;
    }).join("");
}

// ---------------------------------------------------------------------------
// the clock — persistent, and it states what it is bound to
// ---------------------------------------------------------------------------

let clockRequest = 0;
async function _refreshClock() {
    const request = ++clockRequest;
    let response; try {
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_CLOCK}`, "GET", {op: "status", ..._me()}, true);
    } catch (err) {response = null;}

    if (request != clockRequest) return;
    document.querySelector("#surface .page:is(.tm, .day-board)")?.dispatchEvent(new Event("clockrefresh"));
    if (!response || !response.result) {   // the header degrades, the page does not
        document.querySelector("#clock").classList.add("idle");
        document.querySelector("#clock-task").textContent = trUI("clock unavailable");
        return;
    }
    clockState = response; _paintClock();

    if (clockTimer) clearInterval(clockTimer);
    if (clockState.running) clockTimer = setInterval(_paintClock, 1000);
}

function _paintClock() {
    if (!clockState) return;
    const element = document.querySelector("#clock");
    const running = clockState.running;

    let seconds = clockState.today_total_seconds || 0;
    if (running?.started_at) {  // count the seconds between polls locally
        const elapsedNow = Math.max(0, Math.floor(Date.now()/1000) - running.started_at);
        seconds = (clockState.today_total_seconds - (running.elapsed_seconds||0)) + elapsedNow;
    }

    element.classList.toggle("idle", !running);
    const elapsed = _hms(seconds);
    document.querySelector("#clock-val").textContent = elapsed;
    const dayTime = document.querySelector(".day-board [data-db-time]");
    if (dayTime) dayTime.textContent = elapsed;
    document.querySelector("#clock-task").textContent = running ?
        (running.task_ref ? trUI`on ${running.task_ref}` : trUI("no task bound")) : trUI("not clocked in");
    document.querySelector("#clock-act").textContent = running ? trUI("Clock out") : trUI("Clock in");
    document.querySelector("#clock-act").classList.toggle("stop", Boolean(running));

    // A2 asks for the week total here. Only today's is a read the server currently
    // offers, so this states today rather than presenting a week figure it cannot back.
    document.querySelector("#hdr-logged").textContent = trUI`Today · ${locale.formatDuration(seconds)} logged`;

    const status = document.querySelector("#statusctl");
    status.setAttribute("data-status", running ? "working" : "offline");
    document.querySelector("#status-label").textContent = running ? trUI("Working") :
        (clockState.workday === false ? trUI("Not a working day") : trUI("Off the clock"));
}

/** A2 carries the date and what is logged beside the instrument that produces it. */
function _paintWhen() {
    const now = new Date();
    const zone = userZone();
    const date = now.toLocaleDateString(uiLanguage, {timeZone: zone, weekday: "short", day: "numeric", month: "short"});
    const time = locale.formatTime(Math.floor(now.getTime()/1000));
    const header = document.querySelector("#hdr-date");
    if (header) header.textContent = `${date} · ${time} ${zone}`;
    const mobileDate = document.querySelector("#me-date");
    if (mobileDate) mobileDate.textContent = header?.textContent || "";
}

function applyProfile(person) {
    if (!person || person.person_id !== projection?.person?.person_id) return;
    projection.person = person;
    setUserZone(person.home_timezone || projection.window_timezone || "UTC");
    _paintWhen();
    _renderIdentity();
    _renderMeMenu();
}

const _hms = total => {
    const h = Math.floor(total/3600), m = Math.floor((total%3600)/60), s = Math.floor(total%60);
    return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`;
};

/**
 * C2's one button, driven by state. Clocking in is immediate — hesitating in front
 * of a dialog is how the first ten minutes of a day go unrecorded. Clocking out
 * confirms, because it states a total that is about to become the record.
 */
async function toggleClock(expectedRunning) {
    const button = document.querySelector("#clock-act");
    if (button.disabled || button.hasAttribute("aria-busy")) return;
    // A Day card may still be refreshing after a change in the header.
    if (typeof expectedRunning === "boolean" && expectedRunning !== Boolean(clockState?.running))
        return _refreshClock();
    // Keep the opener focusable during the clock-out confirmation.
    button.setAttribute("aria-disabled", "true");
    button.setAttribute("aria-busy", "true");

    try {
        if (!clockState?.running) {
            const started = await _clockOp("in");
            if (started) states.toast({message: trUI`Clocked in at ${_time(started.entry?.started_at)}.`});
            return;
        }

        const preview = await _clockOp("out_preview");
        if (!preview) return;

        const confirmed = await states.confirmAction({
            title: trUI`Clock out at ${_time(preview.at)}?`,
            body: trUI`${locale.formatDuration(preview.session_seconds)} will be recorded for today, bringing the day to ${
                locale.formatDuration(preview.today_total_seconds)}.`,
            collateral: preview.warnings.map(warning => {
                if (warning.kind === "timer_running") return preview.running?.task_ref ?
                    trUI`The timer is running on ${preview.running.task_ref}.` : trUI("The timer is running.");
                if (warning.kind === "tasks_in_progress") return warning.count === 1 ?
                    trUI("1 task is still in progress.") : trUI`${warning.count} tasks are still in progress.`;
                return trUI(warning.message);
            }),
            confirmLabel: trUI("Clock out")});
        if (!confirmed) return;

        const stopped = await _clockOp("out");
        if (stopped) states.toast({message: trUI`Clocked out. ${locale.formatDuration(stopped.recorded_seconds)} recorded.`});
    } finally {
        try {await _refreshClock();}
        finally {
            button.removeAttribute("aria-disabled");
            button.removeAttribute("aria-busy");
        }
    }
}

/**
 * One place where a clock operation can fail, so the failure is stated once and
 * the same way. A refused clock action says why — the engine already explains
 * itself, and swallowing that into "something went wrong" wastes it.
 */
async function _clockOp(op, extra={}) {
    let response; try {
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_CLOCK}`, "GET", {op, ..._me(), ...extra}, true);
    } catch (err) {response = null; LOG.error(`Clock op ${op} failed: ${err}`);}

    if (!response || !response.result) {
        states.toast({message: response?.reason || trUI("The clock could not be reached. Your recorded time is safe."),
            ms: 8000});
        return null;
    }
    return response;
}

const _time = seconds => seconds ? locale.formatTime(seconds) : trUI("now");

// ---------------------------------------------------------------------------
// A9 — the notification bell: opens a panel, never a page
// ---------------------------------------------------------------------------

// Keep one request in flight across polling, panel opens and read receipts.
// A count check is cheap. The full feed also checks for imminent meetings.
function _syncVisibleBell() {
    if (!document.hidden) _refreshNotifBadge(true);
}

function _openFeedBody() {
    return !document.hidden && notifTab == "feed" && document.querySelector("#notifpanel.on #notifbody");
}

async function _refreshNotifBadge(force = false) {
    const watch = notifWatch;
    if (!watch) return;
    if (watch.busy) {if (force) watch.again = true; return;}
    const due = Date.now() - watch.fetched >= NOTIF_FEED_MS;
    if (document.hidden && !due) return;
    watch.busy = true;
    try {
        if (!force && !due) {
            const current = await _notifOp("summary", {}, true);
            if (!current || watch !== notifWatch) return;
            _updateNotifBadge(current.unread_count);
            if (current.read_cursor === watch.cursor && current.unread_count === watch.count &&
                !(current.unread_count && _openFeedBody())) return;
        }
        const feed = await _notifOp("feed", {}, true);
        if (watch !== notifWatch) return;
        const body = _openFeedBody();
        if (!feed) {
            if (body && !body.dataset.loaded) {
                body.innerHTML = `<div class="tr-empty">${trUI("Couldn’t load notifications.")} <button class="btn sm">${trUI("Retry")}</button></div>`;
                body.querySelector("button").onclick = _syncVisibleBell;
            }
            return;
        }
        watch.fetched = Date.now();
        watch.cursor = feed.read_cursor;
        watch.count = feed.unread_count;
        _updateNotifBadge(watch.count);
        alertMeetings(feed).catch(err => LOG.error(`Meeting alert failed: ${err}`));
        if (!body) return;
        _renderNotifFeed(body, feed);
        if (!feed.unread_count) body.querySelector("[data-retry]")?.remove();
        if (feed.unread_count > 0) {
            const receipt = await _notifOp("mark_read", {read_cursor: feed.read_cursor}, true);
            if (watch !== notifWatch) return;
            if (!receipt) {
                if (body === _openFeedBody() && !body.querySelector("[data-retry]")) {
                    const retry = document.createElement("button");
                    retry.className = "btn sm"; retry.dataset.retry = "read";
                    retry.textContent = trUI("Couldn’t mark as read. Retry");
                    retry.onclick = _syncVisibleBell;
                    body.prepend(retry);
                }
                return;
            }
            body.querySelector("[data-retry]")?.remove();
            _updateNotifBadge(receipt.unread_count);
            watch.count = receipt.unread_count;
            if (watch.count > 0 && receipt.read_cursor > feed.read_cursor) watch.again = true;
        }
    } finally {
        watch.busy = false;
        if (watch.again && watch === notifWatch) {watch.again = false; _refreshNotifBadge(true);}
    }
}

function _openMeetings() {
    if (currentSurface != "telemeet" || !document.querySelector(".tmt-room"))
        setSurface(_canReach("telemeet") ? "telemeet" : "calendar");
}

/** Unread team-chat messages, painted on the workspace Team chat entry. Silent on failure, like the bell. */
async function _refreshChatBadge() {
    if (document.hidden || !projection?.capabilities?.includes("chat.use")) return;
    let response; try {
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_CHAT}`, "GET", {op: "unread", ..._me()}, true);
    } catch (err) {LOG.error(`Chat unread poll failed: ${err}`); return;}
    if (!response?.result) return;
    const link = document.querySelector("#workspace [data-surface=\"chat\"]");
    if (!link) return;
    let badge = link.querySelector(".chatbadge");
    if (!response.total_unread) {badge?.remove(); return;}
    if (!badge) {badge = document.createElement("span"); badge.className = "chatbadge"; link.appendChild(badge);}
    badge.textContent = response.total_unread > 99 ? "99+" : String(response.total_unread);
}

function _updateNotifBadge(count) {
    const badge = document.querySelector("#notifbadge");
    if (!badge) return;
    document.querySelector("#notifbtn").setAttribute("aria-label", count ? trUI`Notifications, ${count} unread` : trUI("Notifications"));
    badge.hidden = count <= 0;
    badge.textContent = count > 99 ? "99+" : String(count);
}

async function _renderNotifPanel() {
    const panel = document.querySelector("#notifpanel");
    panel.innerHTML = `<div class="tr-tabs">
        <button class="tr-tab${notifTab == "feed" ? " on" : ""}" data-notif="tab" data-tab="feed">${trUI("Feed")}</button>
        <button class="tr-tab${notifTab == "settings" ? " on" : ""}" data-notif="tab" data-tab="settings">${trUI("Settings")}</button>
    </div><div id="notifbody"></div>`;
    for (const button of panel.querySelectorAll("[data-notif=\"tab\"]"))
        button.addEventListener("click", _ => {notifTab = button.getAttribute("data-tab"); _renderNotifPanel();});

    for (const tab of panel.querySelectorAll("[data-notif=tab]"))
        tab.setAttribute("aria-pressed", String(tab.dataset.tab === notifTab));
    panel.querySelector("[aria-pressed=true]")?.focus();
    const body = panel.querySelector("#notifbody");
    if (notifTab == "settings") await _renderNotifSettings(body);
    else {
        body.innerHTML = states.loading({rows: 3});
        _refreshNotifBadge(true);
    }
}

/** Rows raised since the *previous* visit stay visually distinct for this viewing, then the watermark moves. */
function _renderNotifFeed(body, feed) {
    const ids = JSON.stringify([userZone(), ...feed.notifications.map(n => n.notification_id)]);
    if (body.dataset.loaded == ids) return;
    body.dataset.loaded = ids;
    body.innerHTML = feed.notifications.length ? feed.notifications.map(row => {
        const meeting = meetingAlert(row, userZone());
        return `
        <div class="notif-item${row.unread ? " unread" : ""}">
            <div class="sm">${states.esc(row.label || trUI(CATEGORY_META[row.category]?.label) || statusLabel(row.category))}</div>
            ${row.task_ref && _canReach("tasks") ?
                `<button class="btn sm" data-notif="task" data-ref="${states.esc(row.task_ref)}">${states.esc(row.task_ref)}</button>` : ""}
            ${meeting ? `<button class="btn sm" data-notif="meeting">${states.esc(meeting.body)}</button>` : ""}
            ${row.category == "access_requested" && _canReach("permissions") ?
                `<button class="btn sm" data-notif="join">${trUI("Access requests")}</button>` : ""}
            <div class="sm t3">${_relativeTime(row.raised_at)} · ${localDate(row.raised_at)} ${locale.formatTime(row.raised_at)} ${states.esc(userZone())}</div>
        </div>`;
    }).join("") : `<div class="tr-empty">${trUI("Nothing yet.")}</div>`;
    for (const button of body.querySelectorAll("[data-notif=task]"))
        button.onclick = () => setSurface("tasks", {type: "task", id: button.dataset.ref});
    for (const button of body.querySelectorAll("[data-notif=meeting]")) button.onclick = _openMeetings;
    for (const button of body.querySelectorAll("[data-notif=join]"))
        button.onclick = () => setSurface("permissions", {type: "requests"});
}

function _closeNotifPanel() {
    document.querySelector("#notifpanel")?.classList.remove("on");
    document.querySelector("#notifbtn")?.setAttribute("aria-expanded", "false");
}

async function _renderNotifSettings(body) {
    body.innerHTML = states.loading({rows: 3});
    const settingsResponse = await _notifOp("settings", {});
    if (!settingsResponse) return;
    const settings = settingsResponse.settings || {};

    body.innerHTML = '<div class="tr-track-row sm" data-meeting-alerts></div>' +
        Object.entries(CATEGORY_META).map(([category, meta]) => {
        const level = settings[category] || "live";
        return `<div class="tr-track-row">
            ${meta.mutable ? `<label class="grow sm" for="notif-${states.esc(category)}">${states.esc(trUI(meta.label))}</label>` :
                `<span class="grow sm">${states.esc(trUI(meta.label))}</span>`}
            ${meta.mutable ? `<select class="inp" id="notif-${states.esc(category)}" aria-required="true" data-notif="level" data-category="${states.esc(category)}" style="width:90px">
                <option value="live"${level == "live" ? " selected" : ""}>${trUI("Live")}</option>
                <option value="digest"${level == "digest" ? " selected" : ""}>${trUI("Digest")}</option>
                <option value="off"${level == "off" ? " selected" : ""}>${trUI("Off")}</option>
            </select>` : `<span class="sm t3">${trUI("Live — fixed")}</span>`}
        </div>`;
    }).join("");

    wireMeetingAlerts(body);
    for (const select of body.querySelectorAll("[data-notif=\"level\"]")) select.addEventListener("change", async _ => {
        const result = await _notifOp("set_volume",
            {category: select.getAttribute("data-category"), level: select.value});
        if (result) states.toast({message: trUI("Saved.")});
    });
}

const _relativeTime = epochSeconds => {
    const diff = Math.max(0, Math.floor(Date.now()/1000) - epochSeconds);
    if (diff < 60) return trUI("just now");
    if (diff < 3600) return trUI`${Math.floor(diff/60)}m ago`;
    if (diff < 86400) return trUI`${Math.floor(diff/3600)}h ago`;
    return trUI`${Math.floor(diff/86400)}d ago`;
}

async function _notifOp(op, extra={}, silent=false) {
    let response; try {
        response = await apiman.rest(`${APP_CONSTANTS.API_PATH}/${API_NOTIF}`, "GET", {op, ..._me(), ...extra}, true);
    } catch (err) {response = null; LOG.error(`Notifications op ${op} failed: ${err}`);}

    if (!response || !response.result) {
        if (!silent) states.toast({message: response?.reason || trUI("The notification service did not respond."), ms: 8000});
        return null;
    }
    return response;
}

// ---------------------------------------------------------------------------

function _wireChrome() {
    chromeController = new AbortController();
    const {signal} = chromeController;
    const omni = document.querySelector("#omni");
    const menu = document.querySelector("#memenu"), avatar = document.querySelector("#avatar");
    const notifPanel = document.querySelector("#notifpanel"), notifBtn = document.querySelector("#notifbtn");
    const activeDialog = () => document.querySelector('[aria-modal="true"]:not([hidden])');
    omni.onclick = () => {
        if (!workspace || activeDialog()) return;
        _dismissPopovers();
        omniBar.open({myPersonId: projection?.person?.person_id, managerId: projection?.employment?.manager_person_id,
            surfaces: _reachable(), capabilities: projection?.capabilities || [], canReach: _canReach, setSurface, refreshClock: _refreshClock});
    };

    avatar.onclick = () => {
        if (menu.classList.contains("on")) return _closeProfile();
        _closeNotifPanel();
        menu.classList.add("on");
        avatar.setAttribute("aria-expanded", "true");
        menu.scrollTop = 0;
        menu.querySelector('[data-me="theme"]').textContent = _theme() === "day" ?
            trUI("Switch to dark theme") : trUI("Switch to light theme");
        menu.querySelector("button:not([hidden])")?.focus();
    };
    document.querySelector("#overlap").onclick = () => setSurface("team");
    document.querySelector("#clock-act").onclick = () => toggleClock();

    notifBtn.onclick = () => {
        if (notifPanel.classList.contains("on")) return _closeNotifPanel();
        _closeProfile();
        notifTab = "feed";
        notifPanel.classList.add("on");
        notifPanel.scrollTop = 0;
        notifBtn.setAttribute("aria-expanded", "true");
        _renderNotifPanel();
    };

    const dismissOutside = event => {
        // A notification tab replaces itself during the click. Use the original event path.
        const path = event.composedPath();
        if (!path.includes(menu) && !path.includes(avatar)) _closeProfile();
        if (!path.includes(notifPanel) && !path.includes(notifBtn)) _closeNotifPanel();
    };
    document.addEventListener("click", dismissOutside, {signal});
    document.addEventListener("focusin", dismissOutside, {signal});
    const returnToTrigger = () => {
        if (notifPanel.classList.contains("on")) {_closeNotifPanel(); notifBtn.focus();}
        if (menu.classList.contains("on")) {_closeProfile(); avatar.focus();}
    };
    document.addEventListener("keydown", event => {
        if (!workspace || activeDialog() || event.isComposing || event.defaultPrevented) return;
        if (event.key === "Escape") {
            returnToTrigger();
        } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
            event.preventDefault();
            returnToTrigger();
            omni.click();
        } else if (event.key === "?" && !event.metaKey && !event.ctrlKey && !event.altKey) {
            const target = document.activeElement;
            if (target?.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target?.tagName)) return;
            event.preventDefault();
            returnToTrigger();
            _showShortcutSheet();
        }
    }, {signal});

    window.addEventListener("offline", () => _systemBanner("local_only",
        trUI("You are offline. Time is still recording locally."), trUI("It syncs when you reconnect.")), {signal});
    window.addEventListener("online", async () => {
        if (projection) projection.banners = [];
        _renderBanners();
        await refreshProjection();
    }, {signal});
}

function _systemBanner(level, message, what_to_do) {
    if (!projection) return;
    projection.banners = [...(projection.banners||[]).filter(b => b.level != level), {level, message, what_to_do}];
    _renderBanners();
}

function _applyTheme(theme) {
    if (theme == "day" || theme == "night") document.documentElement.setAttribute("data-theme", theme);
}

// ---------------------------------------------------------------------------
// I2 slice 1 — accessibility preferences, same client-local shape as theme
// ---------------------------------------------------------------------------

/** @returns {object} {reduce_motion, contrast, kbd_mode} — all false/"normal" when nothing is stored yet */
function _a11yPrefs() {
    try {return {reduce_motion: false, contrast: "normal", kbd_mode: false, ...JSON.parse(session.get(A11Y_KEY)||"{}")};}
    catch (err) {return {reduce_motion: false, contrast: "normal", kbd_mode: false};}
}

function _applyA11yPrefs(prefs) {
    const root = document.documentElement;
    if (prefs.reduce_motion) root.setAttribute("data-reduce-motion", "on"); else root.removeAttribute("data-reduce-motion");
    if (prefs.kbd_mode) root.setAttribute("data-kbd-mode", "on"); else root.removeAttribute("data-kbd-mode");
    if (prefs.contrast == "high") root.setAttribute("data-contrast", "high"); else root.removeAttribute("data-contrast");
}

/** Persists and immediately applies — called from the I1 Settings screen's Accessibility tab. */
function setA11yPrefs(partial) {
    const merged = {..._a11yPrefs(), ...partial};
    session.set(A11Y_KEY, JSON.stringify(merged));
    _applyA11yPrefs(merged);
    return merged;
}

/** The only three real keyboard shortcuts in this app — listed honestly,
 *  not invented. Same backdrop+dialog+Esc-to-close shape as
 *  states.confirmAction, duplicated locally rather than imported (this
 *  app's established per-module convention). */
function _showShortcutSheet() {
    const back = document.createElement("div");
    back.className = "confirm-back";
    back.innerHTML = `<div class="confirm" role="dialog" aria-modal="true" aria-label="${trUI("Keyboard shortcuts")}">
        <h3>${trUI("Keyboard shortcuts")}</h3>
        <div class="col" style="gap:8px;margin-top:10px">
            <div class="row"><span class="mono up" style="width:90px">⌘K / Ctrl+K</span><span>${trUI("Open the command bar")}</span></div>
            <div class="row"><span class="mono up" style="width:90px">Esc</span><span>${trUI("Close the open dialog")}</span></div>
            <div class="row"><span class="mono up" style="width:90px">?</span><span>${trUI("This sheet")}</span></div>
        </div>
        <div class="actions" style="margin-top:14px"><button class="btn pri" data-x="close">${trUI("Close")}</button></div>
    </div>`;

    const done = () => {release(); back.remove();};
    back.addEventListener("click", event => {
        if (event.target.getAttribute?.("data-x") == "close" || event.target == back) done();
    });
    document.body.appendChild(back);
    const release = states.trapFocus(back.querySelector(".confirm"), {onEscape: done});
}

/** Stops the timers, so a signed-out shell does not keep polling. */
function stopShell() {
    chromeController?.abort();
    workspace = null;
    ++clockRequest;
    stopCall();
    stopJoinRequest();
    watchMeetings(null);
    notifWatch = null;
    document.removeEventListener("visibilitychange", _syncVisibleBell);
    window.removeEventListener("online", _syncVisibleBell);
    window.removeEventListener("hashchange", _taskLocationChanged);
    if (clockTimer) clearInterval(clockTimer);
    if (pollTimer) clearInterval(pollTimer);
    clearInterval(dateTimer);
    if (notifTimer) clearInterval(notifTimer);
    if (chatTimer) clearInterval(chatTimer);
    clockTimer = pollTimer = notifTimer = null;
}

export const shell = {initShell, refreshProjection, applyProfile, setSurface, stopShell, toggleClock, refreshClock: _refreshClock, refreshChatBadge: _refreshChatBadge,
    a11yPrefs: _a11yPrefs, setA11yPrefs,
    get projection() {return projection;}};
