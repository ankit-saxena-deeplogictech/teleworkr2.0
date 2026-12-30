import test from "node:test";
import assert from "node:assert/strict";
import {draftAssignees, taskSubmitter} from "../apps/teleworkr/js/screens/taskcreate.mjs";

test("a reopened draft keeps the selected person by ID even when names match or the team order changes", () => {
    const team = [{display_name: "Jay", person_id: "a"}, {display_name: "Jay", person_id: "b"}];
    for (const group of [undefined, {member: true}, {member: false}]) {
        for (const people of [team, [...team].reverse()]) {
            const {options, index} = draftAssignees(group, people, "b");
            assert.equal(options[index].id, "b");
        }
    }
});

test("an unavailable assignee cannot silently become Me or the first eligible teammate", () => {
    const team = [{display_name: "Jay", person_id: "a"}];
    assert.equal(draftAssignees({member: true}, team, "removed").index, -1);
    assert.equal(draftAssignees(undefined, [], "removed").index, -1);
    assert.equal(draftAssignees({member: false}, team, "").index, -1);
    assert.equal(draftAssignees({member: true}, team, "").index, 0);
    assert.equal(draftAssignees(undefined, [], "").index, 0);
});

test("a lost create reply and manual retry reuse the key until confirmed", async () => {
    let id = 0;
    const requests = [];
    const submit = taskSubmitter(async request => {
        requests.push(request);
        if (requests.length == 1) throw new Error("Response lost");
        if (requests.length == 2) return null;
        return {result: true};
    }, () => "key-" + ++id);
    const task = {title: "Launch"};
    assert.equal(await submit(task), null);
    assert.ok((await submit({...task})).result);
    assert.ok((await submit(task)).result);
    assert.deepEqual(requests.map(req => req.idempotency_key), ["key-1", "key-1", "key-1", "key-2"]);
    assert.ok(requests.every(req => req.op == "create" && req.task.title == task.title));
});

test("retry only transient service errors and use a fresh key after editing the draft", async () => {
    let id = 0;
    const requests = [];
    const submit = taskSubmitter(async request => {
        requests.push(request);
        return {result: false, retryable: requests.length == 1};
    }, () => "key-" + ++id);
    await submit({title: "First"});
    await submit({title: "Changed"});
    assert.deepEqual(requests.map(req => req.idempotency_key), ["key-1", "key-1", "key-2"]);
});
