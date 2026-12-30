import test from "node:test";
import assert from "node:assert/strict";
import {fieldHints} from "../apps/teleworkr/js/fieldlabels.mjs";
import {questionCard} from "../apps/teleworkr/components/question-card/question-card.mjs";

const field = (properties, attrs = {}) => ({
    getAttribute: key => attrs[key], hasAttribute: key => Object.hasOwn(attrs, key), ...properties
});

test("visible values show the requirement alone, including before an edit", () => {
    const date = field({type: "date", required: true, value: "2026-06-01"});
    assert.deepEqual(fieldHints(date, false), {requirement: "Required", prefilled: ""});
    assert.deepEqual(fieldHints(date, true), {requirement: "Required", prefilled: ""});
    const textbox = field({value: ""}, {"aria-required": "true"});
    assert.deepEqual(fieldHints(textbox, false), {requirement: "Required", prefilled: ""});
    const select = field({type: "select-one", required: true, value: "live"});
    assert.deepEqual(fieldHints(select, false), {requirement: "Required", prefilled: ""});
    const self = field({value: ""}, {"data-default": "", "data-optional": ""});
    assert.deepEqual(fieldHints(self, false), {requirement: "Optional", prefilled: "Prefilled"});
    assert.deepEqual(fieldHints(self, true), {requirement: "Optional", prefilled: ""});
    self.value = "Avery";
    assert.deepEqual(fieldHints(self, false), {requirement: "Optional", prefilled: ""});
});

test("choices and read-only links have no prefilled badge", () => {
    assert.equal(fieldHints(field({type: "select-one", value: ""})).prefilled, "");
    assert.equal(fieldHints(field({type: "checkbox", value: "on", checked: false})).prefilled, "");
    assert.equal(fieldHints(field({type: "checkbox", checked: true})).prefilled, "");
    assert.equal(fieldHints(field({readOnly: true, value: "link"})).prefilled, "");
});

test("question cards associate escaped prompts with text fields and declare radio group requirements", () => {
    const html = questionCard.render({type: "text", id: 'feedback"', text: "<Comments>"});
    assert.match(html, /<label [^>]*for="answer-feedback&quot;">&lt;Comments&gt;<\/label>/);
    assert.match(html, /<textarea id="answer-feedback&quot;" aria-required="false"/);
    assert.match(html, />Optional<\/span>/);
    const group = questionCard.render({id: "q1", text: "Choose", type: "choice", required: true});
    assert.match(group, /role="radiogroup" aria-required="true" aria-label="Choose"/);
});
