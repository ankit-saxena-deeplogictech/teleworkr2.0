/** A3 — node --test frontend/tests/commands.test.mjs */
import test from "node:test";
import assert from "node:assert/strict";
import {findSections, actions, localDate, matchesTarget, parseCommand, suggest} from "../apps/teleworkr/components/omni-bar/commands.mjs";

import {clientEventId} from "../apps/teleworkr/js/clientevent.mjs";

test("clock and log commands work on origins without randomUUID", () => {
    assert.equal(clientEventId({randomUUID: () => "native-id"}), "native-id");
    assert.equal(clientEventId({getRandomValues: bytes => bytes.fill(10)}), "0a".repeat(16));
});

const all = Object.keys(actions);
const commands = (text, allowed=all) => suggest(text, parseCommand(text), allowed);

test("unmatched text never resolves to a creation command", () => {
    assert.deepEqual(commands("buy some stationery"), []);
    assert.deepEqual(commands("Create task from this"), []);
    assert.deepEqual(commands("TASK-1"), []);
});

test("suggestions and recent commands respect access", () => {
    for (const [query, key] of [["clo", "clock"], ["focus", "focus"], ["request l", "leave"],
        ["log ti", "log"], ["submit", "submit"]]) {
        assert.equal(commands(query)[0], key);
        assert.deepEqual(commands(query, []), []);
    }
    assert.deepEqual(suggest("", {}, ["focus"], ["leave", "clock"]), ["focus"]);
});

test("task numbers cannot dispatch a command to another task sharing a prefix", () => {
    assert.equal(parseCommand("clock in on 1042").fragment, "1042");
    for (const query of ["1", "task-1", "TASK 1"]) {
        assert(matchesTarget(query, {id: "TASK-1"}));
        assert(!matchesTarget(query, {id: "TASK-10"}));
    }
});

test("focus and log prefills use local dates and minute units", () => {
    assert.deepEqual(parseCommand("block focus time 1.5h tomorrow on TASK-42"),
        {action: "focus", minutes: 90, date: localDate(1), fragment: "TASK-42"});
    assert.deepEqual(parseCommand("log 30m to 1038"),
        {action: "log", minutes: 30, date: localDate(), fragment: "1038"});
    assert.equal(parseCommand("who's free at 3").free[1], "3");
});

test("Find matches only reachable navigation labels, partial names and screen codes", () => {
    const surfaces = [{id: "calendar", label: "Calendar", screen: "E1"}, {id: "team", label: "Team", screen: "E3"}];
    for (const query of ["Calendar (E1)", "calen", "Calednar", "e1"])
        assert.equal(findSections(query, surfaces)[0].id, "calendar");
    const match = findSections("e1", surfaces)[0];
    assert.equal(match.label, "Calendar");
    assert.equal(match.sub, undefined);
    assert.equal(findSections("e3", surfaces)[0].id, "team");
    assert.deepEqual(findSections("Settings", surfaces), []);
    assert.deepEqual(findSections("I1", surfaces), []);
});

test("the shorter Timesheet label keeps the full name searchable", () => {
    const surfaces = [{id: "timesheet", label: "Timesheet & Friday close", screen: "C5"}];
    for (const query of ["timesheet", "Friday close", "C5"])
        assert.equal(findSections(query, surfaces)[0].label, "Timesheet");
});
