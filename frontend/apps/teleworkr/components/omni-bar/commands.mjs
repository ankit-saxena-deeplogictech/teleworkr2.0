/** A3 command grammar. Parsing never executes a write or creates a task. */
import {sectionLabel} from "../../js/navigation.mjs";
import {trUI} from "../../js/messages.mjs";
import {localDate as profileDate, shiftDate} from "../../js/timezone.mjs";
export const actions = {
    clock: {label: trUI("Clock in"), hint: trUI("Start the timer"), surface: "day", capability: "time.read_own"},
    focus: {label: trUI("Block focus time"), hint: trUI("Choose a slot on your calendar"), surface: "calendar"},
    leave: {label: trUI("Request leave"), hint: trUI("Choose dates and a leave type"), surface: "leave"},
    log: {label: trUI("Log time"), hint: trUI("Enter a duration or try “log 30m to 1042”"), surface: "timesheet", capability: "time.read_own"},
    submit: {label: trUI("Submit timesheet"), hint: trUI("Submit this week’s time entries"), surface: "timesheet", capability: "time.read_own"}
};

export function localDate(days=0) {
    return shiftDate(profileDate(), days);
}

export function parseCommand(query) {
    const clock = query.match(/^clock\s*in(?:\s+(?:on|for)\s+(.+))?$/i);
    if (clock) return {action: "clock", fragment: clock[1]};
    const log = query.match(/^log(?:\s+time)?\s+(\d+(?:\.\d+)?)\s*(m|min|minutes?|h|hr|hrs|hours?)(?:\s+(?:on|to|for)\s+(.+))?$/i);
    const focus = query.match(/^(?:block\s+)?focus(?:\s+time)?(?:\s+(?:for\s+)?(\d+(?:\.\d+)?)\s*(m|min|minutes?|h|hr|hrs|hours?))?(?:\s+(today|tomorrow))?(?:\s+on\s+(.+))?$/i);
    if (log || focus) {
        const [, amount, unit] = log || focus;
        const minutes = amount ? Math.round(Number(amount) * (/^h/i.test(unit) ? 60 : 1)) : undefined;
        return {action: log ? "log" : "focus", minutes, fragment: log ? log[3] : focus[4],
            date: localDate(focus?.[3]?.toLowerCase() == "tomorrow" ? 1 : 0)};
    }
    const free = query.match(/^who'?s?\s+free\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
    if (free) return {free};
    return {};
}

export function suggest(query, parsed, allowed, recent=[]) {
    const q = query.toLowerCase().replace(/\s+/g, " ");
    if (parsed.action) return allowed.includes(parsed.action) ? [parsed.action] : [];
    if (!q) return [...new Set([...recent.filter(key => allowed.includes(key)), ...allowed])];
    return allowed.filter(key => {
        const label = actions[key].label.toLowerCase();
        return label.startsWith(q) || (q.length >= 2 && label.includes(" " + q)) || (q.length >= 3 && q.split(" ").every(word =>
            label.split(" ").some(part => part.startsWith(word))));
    }).sort((a,b) => Number(actions[b].label.toLowerCase().startsWith(q)) -
        Number(actions[a].label.toLowerCase().startsWith(q)));
}

// A prefix match is useful for Find, but TASK-1 must never run a timer on TASK-10.
export function matchesTarget(fragment, task) {
    const ref = fragment.match(/^(?:task[- ]?)?(\d+)$/i);
    return !ref || task.id.toUpperCase() == "TASK-" + ref[1];
}

// Keep screen codes as search aliases, without showing them in the results.
export function findSections(query, surfaces) {
    const normalize = value => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const text = normalize(query);
    if (!text) return [];
    const tokens = text.split(" ");
    const near = (token, word) => {
        if (token.length < 4 || /\d/.test(token) || Math.abs(word.length-token.length) > 1) return false;
        let i = 0;
        while (i < token.length && token[i] == word[i]) i++;
        if (token.length != word.length) return token.slice(i + Number(token.length > word.length)) ==
            word.slice(i + Number(word.length > token.length));
        return token.slice(i+1) == word.slice(i+1) || (token[i] == word[i+1] && token[i+1] == word[i] &&
            token.slice(i+2) == word.slice(i+2));
    };
    return surfaces.flatMap(surface => {
        const {id, label, screen} = surface;
        const translated = sectionLabel(surface);
        const names = [translated, trUI(label), label, id, screen].filter(Boolean).map(normalize);
        const words = names.join(" ").split(" ");
        const rank = names.includes(text) ? 0 : tokens.every(t => words.some(w => w.includes(t))) ? 1 :
            tokens.every(t => words.some(w => w.includes(t) || near(t, w))) ? 2 : 3;
        return rank == 3 ? [] : [{type: "section", id, label: translated, rank}];
    }).sort((a,b) => a.rank - b.rank).slice(0, 6);
}
