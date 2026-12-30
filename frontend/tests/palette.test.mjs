import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

const css = readFileSync(new URL("../apps/teleworkr/css/tokens.css", import.meta.url), "utf8");

// Check the actual token pairs for each palette. Browser checks cover the cascade.
function tokens(selector) {
    const start = css.indexOf(selector + " {");
    assert.notEqual(start, -1, selector);
    const rule = css.slice(start, css.indexOf("}", start));
    return Object.fromEntries(Array.from(rule.matchAll(/--([\w-]+):\s*(#[\da-f]{6}|var\(--[\w-]+\))/gi),
        ([, key, value]) => [key, value]));
}

function luminance(hex) {
    const [r,g,b] = hex.match(/../g).map(pair => parseInt(pair, 16)/255)
        .map(n => n <= 0.04045 ? n/12.92 : ((n+0.055)/1.055)**2.4);
    return 0.2126*r + 0.7152*g + 0.0722*b;
}

function contrast(palette, foreground, background) {
    const resolve = key => palette[key].startsWith("var(") ? palette[palette[key].slice(6, -1)] : palette[key];
    const a = luminance(resolve(foreground).slice(1)), b = luminance(resolve(background).slice(1));
    return (Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
}

for (const selector of [':root[data-theme="day"]', ':root[data-theme="night"]', ':root:not([data-theme="night"])']) {
    test("increased contrast darkens or lightens secondary labels against their surface " + selector, () => {
        const normal = {...tokens(":root"), ...tokens(selector)};
        const high = {...normal, ...tokens(':root[data-contrast="high"]')};
        for (const bg of ["panel", "canvas", "hover", "raise"]) {
            for (const fg of ["t2", "t3"]) {
                assert.ok(contrast(normal, fg, bg) >= 4.5, fg + " on " + bg);
                assert.ok(contrast(high, fg, bg) > contrast(normal, fg, bg), "increased " + fg + " on " + bg);
            }
            assert.ok(contrast(high, "stroke-2", bg) >= 3, "control border on " + bg);
            assert.ok(contrast(normal, "brand-text", bg) >= 4.5, "accent text on " + bg);
        }
        assert.ok(contrast(normal, "on-ember", "ember") >= 4.5, "destructive actions");
    });
}
