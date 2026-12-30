import test from "node:test";
import assert from "node:assert/strict";
import {initialQuery} from "../apps/teleworkr/js/screens/taskfilters.mjs";
import {savedQuery, savedNames} from "../apps/teleworkr/js/screens/taskviews.mjs";

test("private task views save only active filters and sorting, then open on the first page", () => {
    const filters = {view: "assigned", project_id: "A", overdue: true, priority: "high", q: "draft"};
    const query = {filters, sort: "due_date", direction: "asc"};
    const state = {...initialQuery({type: "filters", ...query}), page: 4, options: {managed: ["Private project"]}};
    const saved = savedQuery(state);
    assert.deepEqual(saved, query);
    state.filter.project_id = "B";
    const reopened = initialQuery({type: "filters", ...saved});
    assert.equal(reopened.filter.project_id, "A");
    assert.equal(reopened.page, 1);
});

test("private names are escaped in visible and accessible labels", () => {
    const names = savedNames([{view_id: "id", name: '"><img src=x>'}]);
    assert.doesNotMatch(names, /<img/);
    assert.match(names, /aria-label="Remove &quot;&gt;&lt;img src=x&gt;"/);
    assert.match(savedNames([]), /No saved views yet/);
});
