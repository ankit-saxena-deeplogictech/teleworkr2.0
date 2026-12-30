import test from "node:test";
import assert from "node:assert/strict";
import {commentDraft} from "../apps/teleworkr/js/screens/taskcomments.mjs";

const owner = {org: "sample", id: "alex"};

test("a task comment survives reopening only in the same workspace and account", () => {
    const workspace = {};
    const draft = commentDraft(workspace, owner, "TASK-1");
    draft.text = "  Review the estimate.  ";
    assert.equal(commentDraft(workspace, owner, "TASK-1").text, draft.text);
    assert.equal(commentDraft(workspace, owner, "TASK-2").text, "");
    assert.equal(commentDraft(workspace, {...owner, id: "jay"}, "TASK-1").text, "");
    assert.equal(commentDraft(workspace, {...owner, org: "other"}, "TASK-1").text, "");
    assert.equal(commentDraft({}, owner, "TASK-1").text, "");
    draft.text = "";
    assert.equal(commentDraft(workspace, owner, "TASK-1").text, "");
});

test("a rejected comment stays available and a successful retry clears it", async () => {
    const draft = commentDraft({}, owner, "TASK-1");
    draft.text = " Check due date. ";
    await draft.send(async () => null);
    assert.equal(draft.text, " Check due date. ");
    assert.equal(draft.pending, undefined);
    await draft.send(async body => {
        assert.equal(body, "Check due date.");
        return {result: true};
    });
    assert.equal(draft.text, "");
});

test("reopening during a send shares its pending state without losing later edits", async () => {
    const workspace = {}, draft = commentDraft(workspace, owner, "TASK-1");
    draft.text = "Original";
    const pending = draft.send(async () => ({result: true}));
    const reopened = commentDraft(workspace, owner, "TASK-1");
    assert.equal(reopened.pending, pending);
    reopened.send(() => assert.fail("duplicate send"));
    reopened.text = "Next comment";
    await pending;
    assert.equal(reopened.text, "Next comment");
});
