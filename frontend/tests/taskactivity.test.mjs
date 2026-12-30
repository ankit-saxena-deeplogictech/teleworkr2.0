import test from "node:test";
import assert from "node:assert/strict";
import {taskActivity, timestamp} from "../apps/teleworkr/js/screens/taskactivity.mjs";
import {setUserZone} from "../apps/teleworkr/js/timezone.mjs";

const render = detail => taskActivity(detail, {to_do: "To do", done: "Done"},
    value => ({medium: "Normal", urgent: "Urgent"})[value]);

test("drawer history shows actual owners, status, priority, clearing and escaped descriptions", () => {
    const html = render({assignee_names: {a: "<A>", b: "Bee"}, events: [
        {action: "task.created", detail: '{"assignee_person_id":"a","title":"Plan"}'},
        {action: "task.assigned", detail: {from: "a", to: "b"}},
        {action: "task.status_changed", detail: {from: "done", to: "to_do"}},
        {action: "task.updated", detail: {changed: ["priority", "due_date", "description"],
            from: {priority: "medium", due_date: "2027-04-04", description: null},
            to: {priority: "urgent", due_date: null, description: "<img src=x>"}}}
    ]});
    assert.match(html, /Initial assignee · &lt;A&gt;/);
    assert.match(html, /Assignee · &lt;A&gt; → Bee/);
    assert.match(html, /Done → To do/);
    assert.match(html, /Normal → Urgent/);
    assert.match(html, /Due date · Apr 4, 2027 → Not set/);
    assert.match(html, /<summary>Description<\/summary>/);
    assert.match(html, /After · &lt;img src=x&gt;/);
    assert.doesNotMatch(html, /<img/);
});

test("one chronological stream uses stable comment IDs and keeps unknown owners unknown", () => {
    const comment = {task_comment_id: "c", created_at: 200, body: "Please review", display_name: "<Kit>"};
    const html = render({task: {assignee_name: "Current"}, comments: [comment, comment], events: [
        {action: "task.created", created_at: 100, detail: '{"title":"Old"}'},
        {action: "task.commented", created_at: 200, detail: '{"comment_id":"c"}'},
        {action: "task.subtask_added", created_at: 300, detail: null},
        {action: "task.unblocked", created_at: 400, detail: "invalid"}
    ]});
    assert.match(html, /Unblocked.*Subtask added.*Please review.*Old/s);
    assert.match(html, /Initial assignee · Unknown/);
    assert.doesNotMatch(html, /Current|<Kit>|invalid|Task activity/);
    assert.equal(html.match(/Please review/g).length, 1);
    assert.match(html, /&lt;Kit&gt;/);
});

test("drawer timestamps include exact instants in profile time", () => {
    setUserZone("Asia/Kolkata");
    try {
        const html = timestamp(Date.parse("2026-12-31T20:00:01Z") / 1000, true);
        assert.match(html, /datetime="2026-12-31T20:00:01.000Z"/);
        assert.match(html, /2027/);
        assert.match(html, /1:30:01/);
        assert.equal(timestamp(null), "Unknown");
    } finally {setUserZone(null);}
});

test("file events distinguish attachments without revealing storage keys or removed filenames", () => {
    const detail = {file_id: "12345678-private", media_type: "text/plain", size_bytes: 42,
        name: "private name", sealed_data: "secret", ticket: "sensitive"};
    const html = render({events: [{action: "task.file_added", created_at: 10, detail},
        {action: "task.file_removed", created_at: 15, detail: JSON.stringify(detail)}]});
    assert.match(html, /File removed · text\/plain · 42 B · 12345678.*File added/s);
    assert.doesNotMatch(html, /private|secret|sensitive/);
});
