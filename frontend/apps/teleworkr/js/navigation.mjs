/** Only the server projection supplies destinations. These lists control presentation.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {trUI} from "./messages.mjs";

export function sectionLabel({id, label}) {
    return id === "timesheet" ? trUI("Timesheet") : trUI(label);
}

export function navigationFor({tabs=[], consoles=[]}) {
    const remaining = new Map(consoles.flatMap(group => group.surfaces).map(surface => [surface.id, surface]));
    for (const tab of tabs) remaining.delete(tab.id);
    const take = ids => ids.flatMap(id => {
        const item = remaining.get(id);
        remaining.delete(id);
        return item ? [item] : [];
    });
    const profile = take(["settings", "security", "me"]);
    const groups = [
        {id: "work", label: trUI("Work"), items: take(["chat", "telemeet", "wiki", "timesheet", "apps"])},
        {id: "team", label: trUI("Team"), items: take(["approvals", "workload", "reports", "windows", "officedays"])},
        {id: "hr", label: trUI("HR"), items: take(["leave", "wellbeing", "training", "surveys", "recruitment",
            "policy", "trainingtrack", "surveybuild"])},
        {id: "admin", label: trUI("Admin"), items: take(["people", "identity", "permissions", "data", "activity",
            "audit", "runs", "metrics"])}
    ];
    // Keep new catalogue entries reachable until a display group is assigned.
    if (remaining.size) groups.push({id: "other", label: trUI("Other tools"), items: [...remaining.values()]});
    return {primary: tabs, profile, groups: groups.filter(group => group.items.length)};
}

export function effectiveTheme(saved, lightSystem) {
    return saved === "day" || saved === "night" ? saved : lightSystem ? "day" : "night";
}
