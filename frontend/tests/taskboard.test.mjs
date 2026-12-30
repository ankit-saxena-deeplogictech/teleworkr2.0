import test from "node:test";
import assert from "node:assert/strict";
import {board} from "../apps/teleworkr/js/screens/taskboard.mjs";
import {initialQuery, listRequest, controls} from "../apps/teleworkr/js/screens/taskfilters.mjs";

const labels = {to_do: "To do", in_progress: "In progress", in_review: "In review", blocked: "Blocked", done: "Done"};
const rows = Object.keys(labels).map((status, i) => ({
    status, task_ref: "TASK-" + (i + 1), title: "<Review>", project_name: "Planning & more", priority: "medium"
}));

test("the status board groups each supplied task once, escapes content and hides writes from readers", () => {
    const html = board(rows, labels, false);
    assert.deepEqual([...html.matchAll(/data-lane="(\w+)"/g)].map(m => m[1]), Object.keys(labels));
    assert.deepEqual([...html.matchAll(/data-card="([^"]+)"/g)].map(m => m[1]), rows.map(row => row.task_ref));
    assert.match(html, /&lt;Review&gt;/);
    assert.match(html, /Planning &amp; more/);
    assert.doesNotMatch(html, /<Review>|draggable|data-move|data-review-blocks/);
});

test("blocked cards require the drawer and other cards can request a reasoned block", () => {
    const blocked = board([{...rows[3], blocked_on: [{blocker: "TASK-2", reason: "<Unsafe>"}]}], labels, true);
    assert.match(blocked, /data-review-blocks/);
    assert.match(blocked, /TASK-2 · &lt;Unsafe&gt;/);
    assert.doesNotMatch(blocked, /<Unsafe>|draggable|data-move/);
    const done = board([rows[4]], labels, true);
    assert.match(done, /draggable="true"/);
    assert.match(done, /aria-label="Move TASK-5"/);
    assert.match(done, /value="blocked"/);
    assert.doesNotMatch(done, /value="done"/);
});

test("the board and list share one filter, sort and page contract", () => {
    const view = initialQuery({type: "filters", filters: {project_id: "launch", status: "done"}});
    view.page = 2;
    const before = listRequest(view);
    view.layout = "board";
    assert.deepEqual(listRequest(view), before);
    assert.match(controls(view, labels), /data-layout="board" aria-pressed="true"/);
});
