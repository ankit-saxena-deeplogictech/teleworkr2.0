import test from "node:test";
import assert from "node:assert/strict";
import {navigationFor, effectiveTheme} from "../apps/teleworkr/js/navigation.mjs";

const item = id => ({id, label: id.toUpperCase()});
const projection = (tabs, consoles) => ({tabs: tabs.map(item), consoles: consoles.map(ids => ({surfaces: ids.map(item)}))});

test("primary navigation follows the projection and leaves out unavailable tools", () => {
    const employee = projection(["day", "calendar", "team"], [["settings", "me", "timesheet"], ["chat", "training"]]);
    const {primary, profile, groups} = navigationFor(employee);
    assert.deepEqual(primary, employee.tabs);
    assert.deepEqual(profile, ["settings", "me"].map(item));
    assert.deepEqual(groups.map(g => g.id), ["work", "hr"]);
    assert.deepEqual(groups.flatMap(g => g.items), ["chat", "timesheet", "training"].map(item));
    assert.deepEqual(navigationFor({}), {primary: [], groups: [], profile: []});
});

test("new destinations stay reachable and duplicates appear only once", () => {
    const admin = projection(["day", "tasks", "team"], [["tasks", "people", "reports", "security"],
        ["leave", "chat", "reports", "future"]]);
    const {primary, profile, groups} = navigationFor(admin);
    assert.deepEqual(groups.map(g => g.id), ["work", "team", "hr", "admin", "other"]);
    assert.deepEqual([...primary, ...profile, ...groups.flatMap(g => g.items)].map(row => row.id),
        ["day", "tasks", "team", "security", "chat", "reports", "leave", "people", "future"]);
    assert.equal(admin.consoles[0].surfaces.length, 4);
});

test("the first theme switch starts from the actual system appearance", () => {
    assert.equal(effectiveTheme(null, true), "day");
    assert.equal(effectiveTheme(undefined, false), "night");
    assert.equal(effectiveTheme("night", true), "night");
    assert.equal(effectiveTheme("day", false), "day");
});
