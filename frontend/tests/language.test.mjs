/** Run with node --test frontend/tests/language.test.mjs */
import test from "node:test";
import assert from "node:assert/strict";
import {readdirSync, readFileSync} from "node:fs";
import {messages} from "../apps/teleworkr/i18n/messages.mjs";
import {i18n as en} from "../apps/teleworkr/i18n/i18n_en.mjs";
import {i18n as hi} from "../apps/teleworkr/i18n/i18n_hi.mjs";
import {i18n as ja} from "../apps/teleworkr/i18n/i18n_ja.mjs";

test("every translated message retains the same placeholders and contains only text", () => {
    const slots = text => (text.match(/\{\d+\}/g) || []).sort();
    for (const [key, translations] of Object.entries(messages)) {
        assert.equal(translations.length, 2, key);
        for (const text of translations) {
            assert.ok(text.trim(), key);
            assert.doesNotMatch(text, /[<>"]/, key);
            assert.deepEqual(slots(text), slots(key), key);
        }
    }
    for (const bundle of [hi, ja]) assert.deepEqual(Object.keys(bundle).sort(), Object.keys(en).sort());
});

async function fresh(language) {
    const original = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    try {
        Object.defineProperty(globalThis, "sessionStorage", {configurable: true,
            value: {getItem: key => key === "com_monkshu_lang" ? JSON.stringify(language) : null}});
        return await import(`../apps/teleworkr/js/messages.mjs?test=${language}`);
    } finally {
        if (original) Object.defineProperty(globalThis, "sessionStorage", original);
        else delete globalThis.sessionStorage;
    }
}

test("literal interface labels in the shell and screens have both translations", async () => {
    const screens = new URL("../apps/teleworkr/js/", import.meta.url);
    const labels = new Set();
    for (const file of readdirSync(screens, {recursive: true}).filter(path => path.endsWith(".mjs"))) {
        const source = readFileSync(new URL(file, screens), "utf8");
        for (const [, literal] of source.matchAll(/\btrUI\(("(?:[^"\\]|\\.)*")\)/g)) {
            const text = JSON.parse(literal);
            if (/[a-z]/i.test(text)) labels.add(text);
        }
    }
    for (const code of ["hi", "ja"]) {
        const {trUI} = await fresh(code);
        const missing = [...labels].filter(text => trUI(text) === text && !Object.hasOwn(messages, text.trim()));
        assert.deepEqual(missing, [], code);
    }
});

test("clock-out warnings and activity tiers use the selected language", async () => {
    for (const code of ["hi", "ja"]) {
        const {trUI, statusLabel} = await fresh(code);
        assert.notEqual(statusLabel("quiet"), "quiet");
        assert.notEqual(trUI("The timer is running."), "The timer is running.");
        const ref = "TASK-123";
        const timer = trUI`The timer is running on ${ref}.`;
        assert.ok(timer.includes(ref) && !timer.includes("timer"));
        assert.ok(!trUI`${5} tasks are still in progress.`.includes("progress"));
    }
});

test("language is restored on load, preserving literal data and enum values", async () => {
    for (const [code, tasks] of [["en", "Tasks"], ["hi", "कार्य"], ["ja", "タスク"], ["unknown", "Tasks"]]) {
        const {trUI, statusLabel, uiLanguage, englishSuffix} = await fresh(code);
        assert.equal(trUI("Tasks"), tasks);
        assert.equal(trUI("unrecognised key"), "unrecognised key");
        const title = "Tasks {0} &amp; {1}";
        assert.ok(trUI`Delete ${title}?`.includes(title));
        assert.equal(englishSuffix(2), uiLanguage === "en" ? "s" : "");
        if (uiLanguage === "en") {
            assert.equal(statusLabel("off_day"), "off_day");
            assert.equal(trUI`Today · ${123} logged`, "Today · 123 logged");
        } else {
            assert.notEqual(statusLabel("off_day"), "off_day");
            assert.notEqual(trUI("Language &amp; region"), "Language &amp; region");
            assert.ok(trUI`Today · ${123} logged`.includes("123"));
        }
    }
});
