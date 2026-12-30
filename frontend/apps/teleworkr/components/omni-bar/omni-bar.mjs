/**
 * A3 — scoped search and explicit actions. Only the chosen command can write.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {trUI, uiLanguage} from "../../js/messages.mjs";
import {apiman} from "../../js/apiclient.mjs";
import {clientEventId} from "../../js/clientevent.mjs";
import {session} from "/framework/js/session.mjs";
import {states} from "../../js/states.mjs";
import {localEpoch, shiftDate, userZone} from "../../js/timezone.mjs";
import {locale} from "../../js/locale.mjs";
import {actions, localDate, parseCommand, suggest, matchesTarget, findSections} from "./commands.mjs";

const TYPES = {
    section: [trUI("Sections")], meeting: [trUI("Meetings"), "calendar"],
    task: [trUI("Tasks"), "tasks"], person: [trUI("People"), "team"], file: [trUI("Files"), "wiki"],
    message: [trUI("Messages"), "chat"], app: [trUI("Apps"), "apps"], room: [trUI("Rooms"), "telemeet"]
};
const _me = () => ({id: session.get(APP_CONSTANTS.USERID)?.toString(),
    org: session.get(APP_CONSTANTS.USERORG)?.toString()});

async function _call(api, op, extra={}) {
    const search = api == "search";
    const result = await apiman.rest(APP_CONSTANTS.API_PATH + "/" + api, search ? "POST" : "GET",
        {..._me(), ...(search ? {} : {op}), ...extra}, true, false, false, false, false, 15000);
    if (!result?.result) throw new Error(result?.reason || trUI("The service did not respond."));
    return result;
}

function _open(options) {
    const previous = document.querySelector(".omni-input");
    if (previous) {previous.focus(); return;}
    const back = document.createElement("div");
    back.className = "confirm-back";
    back.innerHTML = `<div class="omnibar" role="dialog" aria-label="${trUI("Search and commands")}" aria-modal="true">
        <label class="sm t2" for="omni-query">${trUI("Search and commands")}</label>
        <input id="omni-query" class="inp omni-input" placeholder="${trUI("Find something or type a command")}" autocomplete="off"
            role="combobox" aria-label="${trUI("Search and commands")}" aria-expanded="true" aria-controls="omni-list" maxlength="200">
        <div class="omni-status sm" role="status"></div>
        <div class="omni-results" id="omni-list" role="listbox" aria-label="${trUI("Suggestions")}"></div>
        <div class="omni-hint t3 xs">${trUI("↑ ↓ Select &nbsp; · &nbsp; Enter Run &nbsp; · &nbsp; Ctrl/⌘ Enter Open &nbsp; · &nbsp; Esc Close")}</div>
    </div>`;
    document.body.appendChild(back);
    const input = back.querySelector("input"), list = back.querySelector(".omni-results");
    const status = back.querySelector(".omni-status");
    const allowed = Object.keys(actions).filter(key => {
        const {surface, capability} = actions[key];
        return options.canReach(surface) && (!capability || options.capabilities.includes(capability));
    });
    // Retain command names only. Results are always looked up with current access.
    const recentKey = "teleworkr.omni.commands." + JSON.stringify(_me());
    let recent = [];
    try {recent = JSON.parse(sessionStorage.getItem(recentKey) || "[]").filter(key => allowed.includes(key));}
    catch {recent = [];}

    let revision = 0, timer, busy = false, rows = [], active = -1;
    const close = () => {
        revision++;
        clearTimeout(timer);
        back.remove();
        document.removeEventListener("keydown", keys);
        if (document.activeElement == document.body) document.querySelector("#omni")?.focus();
    };
    const keys = event => {
        if (event.key == "Escape") close();
        if (event.key == "Tab" && back.isConnected) {
            const controls = [...back.querySelectorAll("input,button")];
            const index = controls.indexOf(document.activeElement);
            event.preventDefault();
            controls[(index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length].focus();
        }
    };
    document.addEventListener("keydown", keys);
    back.onclick = event => {if (event.target == back) close();};

    function message(text, retry) {
        status.textContent = text;
        if (!retry) return;
        const button = document.createElement("button");
        button.className = "btn sm";
        button.textContent = trUI("Retry");
        button.onclick = () => {input.focus(); retry();};
        status.append(button);
    }

    function select(index) {
        active = index;
        for (const el of list.querySelectorAll("[data-i]")) {
            const on = +el.dataset.i == index;
            el.classList.toggle("on", on);
            el.setAttribute("aria-selected", String(on));
            if (on) {input.setAttribute("aria-activedescendant", el.id); el.scrollIntoView({block: "nearest"});}
        }
        if (active < 0) input.removeAttribute("aria-activedescendant");
    }

    function render(query, commands, items, complete) {
        const lastKey = rows[active]?.key;
        rows = [];
        let html = "";
        const heading = label => {html += `<div role="presentation" class="omni-sec t3 xs">${label}</div>`;};
        const add = row => {
            const i = rows.length;
            rows.push(row);
            html += `<div class="omni-row row" id="omni-option-${i}" role="option" data-i="${i}">
                <span class="grow"><span>${states.esc(row.label)}</span>
                <span class="t3 xs">${states.esc(row.sub || "")}</span></span>
                <span class="t3 xs push">${row.hint}</span></div>`;
        };
        if (commands.length) {
            heading(trUI("Do"));
            for (const command of commands) {
                const {action, task, minutes} = command;
                const spec = actions[action];
                const sub = task ? [minutes ? minutes + " min" : "", task.id, task.label].filter(Boolean).join(" · ") :
                    minutes ? trUI`${minutes} min · ${command.date}` : spec.hint;
                add({key: action + (task?.id || ""), command, label: spec.label, sub,
                    hint: !query && recent.includes(action) ? trUI("Recent") : "↵"});
            }
        }
        if (items.length) heading(trUI("Find"));
        for (const [type, [name]] of Object.entries(TYPES)) {
            const matches = items.filter(item => item.type == type);
            if (!matches.length) continue;
            heading(name);
            for (const item of matches) add({key: type + item.id + (item.file_index ?? ""), item,
                label: item.label, sub: type == "meeting" ? new Date(item.starts_at*1000).toLocaleString(uiLanguage,
                    {timeZone: userZone(), dateStyle: "medium", timeStyle: "short"}) + " " + userZone() : item.sub, hint: "↗"});
        }
        list.innerHTML = html;
        const chosen = rows.findIndex(row => row.key == lastKey);
        select(chosen >= 0 ? chosen : rows.length && query ? 0 : -1);
        if (complete && !rows.length && query) {
            message(trUI("No results found"));
            if (options.canReach("tasks") && options.capabilities.includes("task.create")) {
                const draft = document.createElement("button");
                draft.className = "btn sm";
                draft.textContent = trUI("Create task from this");
                draft.onclick = () => run({item: {type: "draft", label: query}});
                status.append(draft);
            }
        }
    }

    function update() {
        const rev = ++revision, query = input.value.trim();
        const parsed = parseCommand(query);
        clearTimeout(timer);
        active = -1;
        list.scrollTop = 0;
        message("");
        const suggestions = suggest(query, parsed, allowed, recent);
        const commands = parsed.fragment || parsed.free ? [] : suggestions.map(action => ({...parsed, action}));
        const sections = parsed.fragment || parsed.free ? [] : findSections(query, options.surfaces);
        render(query, commands, sections, false);
        if (!query) return;
        message(parsed.free ? trUI("Checking working hours…") : trUI("Searching…"));
        timer = setTimeout(async () => {
            try {
                if (parsed.free && options.canReach("team")) {
                    const answer = await _workingHours(parsed.free, options);
                    if (rev == revision) message(answer);
                    return;
                }
                const result = await _call("search", null, {query: parsed.fragment || query});
                if (rev != revision) return;
                const items = result.items.filter(item => TYPES[item.type] && options.canReach(TYPES[item.type][1]));
                if (parsed.fragment && suggestions.length) {
                    for (const task of items.filter(item => item.type == "task" && matchesTarget(parsed.fragment, item)))
                        commands.push({...parsed, task});
                }
                message("");
                render(query, commands, [...sections, ...items], true);
            } catch (err) {
                if (rev == revision) message(err.message || trUI("Search failed."), update);
            }
        }, 160);
    }

    async function run(row, openInstead=false) {
        if (!row || busy) return;
        busy = true;
        input.readOnly = true;
        clearTimeout(timer);
        const rev = ++revision;
        message("");
        try {
            const {command, item} = row;
            if (item?.type == "section") await options.setSurface(item.id);
            else if (item) await options.setSurface(item.type == "draft" ? "tasks" : TYPES[item.type][1], item);
            else if (openInstead && command.task) await options.setSurface("tasks", command.task);
            else if (openInstead) await options.setSurface(actions[command.action].surface);
            else {
                await _execute(command, options);
                recent = [command.action, ...recent.filter(key => key != command.action)];
                try {sessionStorage.setItem(recentKey, JSON.stringify(recent));} catch {}
            }
            if (rev == revision) close();
        } catch (err) {
            if (rev == revision) {
                message(err.message || trUI("The action failed."), () => run(row, openInstead));
                input.focus();
            }
        } finally {
            input.readOnly = false;
            busy = false;
        }
    }

    input.oninput = update;
    input.onkeydown = event => {
        if (busy || event.isComposing) return;
        if (event.key == "Enter") {event.preventDefault(); run(rows[active], event.metaKey || event.ctrlKey);}
        if (rows.length && ["ArrowDown", "ArrowUp"].includes(event.key)) {
            event.preventDefault();
            const next = event.key == "ArrowDown" ? active + 1 : (active < 0 ? rows.length - 1 : active - 1);
            select((next + rows.length) % rows.length);
        }
    };
    list.onclick = event => {
        const target = event.target.closest("[data-i]");
        if (target) run(rows[+target.dataset.i], event.ctrlKey || event.metaKey);
    };
    update();
    input.focus();
}

async function _execute(command, options) {
    const {action, task, minutes, date} = command;
    if (minutes !== undefined && (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 1440))
        throw new Error(trUI("Use a duration between 1 minute and 24 hours."));
    if (action == "clock" || (action == "log" && task && minutes)) {
        command.eventId ||= clientEventId();
        const params = {client_event_id: command.eventId};
        if (task) {
            params.task_ref = task.id;
            await _call("tasks", "get", {task_ref: task.id});
        }
        if (action == "clock") {
            await _call("clock", "in", params);
            states.toast({message: task ? trUI`Clocked in on ${task.id}.` : trUI("Clocked in.")});
        } else {
            const {timesheet} = await _call("time", "week", {week_start: date});
            if (timesheet && timesheet.status != "open" &&
                !(timesheet.status == "returned" && JSON.parse(timesheet.unlocked_dates || "[]").includes(date)))
                throw new Error(trUI("This date is locked. Ask your manager to return it before logging more time."));
            await _call("time", "record", {...params, source: "manual", entry_date: date, duration_seconds: minutes*60});
            states.toast({message: trUI`Logged ${minutes} min to ${task.id}.`});
        }
        await options.refreshClock();
    } else if (action == "submit") {
        const today = localDate(), monday = shiftDate(today, -((new Date(today).getUTCDay()+6)%7));
        await _call("time", "submit", {week_start: monday});
        states.toast({message: trUI("Timesheet submitted.")});
    } else {
        await options.setSurface(actions[action].surface, {type: "command", action, task_ref: task?.id, minutes, date});
        return;
    }
    if (location.hash == "#timesheet") options.setSurface("timesheet");
}

async function _workingHours(match, options) {
    let hour = Number(match[1]);
    const minute = Number(match[2] || 0), meridiem = match[3]?.toLowerCase();
    if (minute > 59 || hour > 23 || (meridiem && (hour < 1 || hour > 12))) return trUI("Use a time like 3 pm or 15:30.");
    if (meridiem == "pm" && hour < 12) hour += 12;
    if (meridiem == "am" && hour == 12) hour = 0;
    if (!meridiem && hour >= 1 && hour <= 7) hour += 12;
    const date = localDate();
    const target = localEpoch(date, `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`);
    if (target == null) return trUI("Choose a valid date and start time in your time zone.");
    const minutes = target/60;   // Windows returns UTC epoch minutes.
    const {roster} = await _call("calendar", "roster", {date});
    const others = roster.filter(p => p.person_id != options.myPersonId);
    const team = others.filter(p => p.manager_person_id == options.managerId);
    const cohort = (team.length ? team : others).slice(0, 8);
    if (!cohort.length) return trUI("No colleagues to check.");
    const names = new Map(cohort.map(p => [p.person_id, p.display_name]));
    const result = await _call("windows", "team_overlap", {person_ids: [...names.keys()], date});
    const working = result.per_person.filter(p => p.workday && p.span && minutes >= p.span.from && minutes < p.span.to)
        .map(p => names.get(p.person_id));
    const label = locale.formatTime(target) + " " + userZone();
    return working.length ? trUI`Working at ${label} · ${working.join(", ")}` : trUI`Nobody nearby is working at ${label}.`;
}

export const omniBar = {open: _open};
