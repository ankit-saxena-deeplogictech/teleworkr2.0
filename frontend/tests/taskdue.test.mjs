import test from "node:test";
import assert from "node:assert/strict";
import {taskDue} from "../apps/teleworkr/js/taskdue.mjs";

test("deadlines keep their calendar date across year, leap day and daylight saving boundaries", () => {
    for (const [today, tomorrow] of [["2026-12-31", "2027-01-01"], ["2028-02-28", "2028-02-29"],
        ["2026-03-08", "2026-03-09"]]) {
        assert.equal(taskDue({due_date: today}, today).label, "Today");
        const due = taskDue({due_date: tomorrow}, today);
        assert.equal(due.label, "Tomorrow");
        assert.match(due.date, new RegExp(tomorrow.slice(0, 4)));
    }
});

test("only actionable late tasks are called overdue, and missing dates stay distinct", () => {
    const due = status => taskDue({due_date: "2026-12-12", status}, "2026-12-30");
    assert.equal(due("in_progress").label, "Overdue");
    for (const status of ["done", "blocked"]) {
        assert.equal(due(status).overdue, false);
        assert.equal(due(status).label, due(status).short);
    }
    assert.equal(taskDue({due_date: null}).label, "No due date");
    assert.equal(taskDue({due_date: "2027-03-01"}, "2026-12-30").label, "Mar 1, 2027");
});
