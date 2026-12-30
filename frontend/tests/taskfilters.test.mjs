import test from "node:test";
import assert from "node:assert/strict";
import {initialQuery, listRequest, controls, pager} from "../apps/teleworkr/js/screens/taskfilters.mjs";
import {taskRow} from "../apps/teleworkr/components/task-row/task-row.mjs";

test("Day and Projects links narrow the standard query without resetting other fields", () => {
    const filters = {view: "assigned", unfinished: true, project_id: "launch", due_date: "2027-01-09"};
    const view = initialQuery({type: "filters", filters, sort: "due_date", direction: "asc"});
    view.filter.q = "estimate";
    view.filter.status = "in_review";
    view.page = 2;
    assert.deepEqual(listRequest(view), {filters: {...filters, q: "estimate", status: "in_review"},
        sort: "due_date", direction: "asc", options: true, page: 2});
    view.filter.status = "all";
    assert.deepEqual(listRequest(view).filters, {...filters, q: "estimate"});
    assert.deepEqual(listRequest(initialQuery()).filters, {});
});

test("the last page shows its exact range and disables Next", () => {
    const last = pager({page: 2, page_size: 50, total: 55, rows: Array(5)});
    assert.match(last, /51–55 of 55/);
    assert.match(last, /data-page="1" disabled/);
    assert.doesNotMatch(last, /data-page="-1" disabled/);
    assert.doesNotMatch(pager({page: 1, page_size: 50, total: 0, rows: []}), /data-page/);
});

test("user text stays inert in filters, managed names, and multiple blocker reasons", () => {
    const view = initialQuery();
    view.filter.q = '"><img src=x>';
    assert.doesNotMatch(controls(view, {all: "All"}), /<img/);
    const row = taskRow.render({task_ref: "TASK-1", priority: "medium", status: "blocked",
        project_name: "Launch & review", project: "Old label", blocked_on: [
            {blocker: "TASK-3", reason: "<script>"}, {blocker: "TASK-4", reason: "Waiting"}]});
    assert.match(row, /Normal/);
    assert.match(row, /Launch &amp; review/);
    assert.match(row, /TASK-3[\s\S]*TASK-4/);
    assert.doesNotMatch(row, /<script>|Old label/);
});

test("only the task scope, layout, search, filters and creation stay in the toolbar", () => {
    const html = controls(initialQuery(), {all: "All", done: "Done"});
    const [toolbar, panel] = html.split('<section id="tk-filters"');
    for (const token of ['id="tk-view"', 'data-layout="list"', 'data-layout="board"', 'id="tk-q"',
        'data-tk="filters"', 'data-tk="create-toggle"']) assert.ok(toolbar.includes(token));
    for (const token of ['id="tk-sort"', 'data-field="status"', 'data-tk="saved"', 'id="tk-project"']) {
        assert.ok(!toolbar.includes(token));
        assert.ok(panel.includes(token));
    }
    assert.match(panel, /hidden>/);
});

test("a task title opens details and its date remains available alongside the relative deadline", () => {
    const row = taskRow.render({task_ref: "TASK-19", title: "Final <check>", assignee_name: "A & B",
        due_date: "2026-12-30", priority: "medium", status: "to_do"}, {today: "2026-12-30"});
    assert.match(row, /<button [^>]*data-tk="open"[^>]*>Final &lt;check&gt;<\/button>/);
    assert.match(row, /A &amp; B/);
    assert.match(row, /datetime="2026-12-30"[^>]*>Today · Dec 30<\/time>/);
    assert.match(row, /aria-label="Start timer · TASK-19"/);
});
