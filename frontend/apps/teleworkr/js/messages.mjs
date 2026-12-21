/** Interface copy only. Never translate identifiers, submitted values or user content.
 * English source strings are the keys. Tagged templates keep values separate so
 * that a translator can reorder placeholders without reinterpreting their text.
 */
import {messages} from "../i18n/messages.mjs";

function currentLanguage() {
    try {
        // Standalone mobile and applicant pages do not boot the shell.
        const key = globalThis.$$?.MONKSHU_CONSTANTS?.LANG_ID || "com_monkshu_lang";
        const saved = key && JSON.parse(sessionStorage.getItem(key));
        if (["en", "hi", "ja"].includes(saved)) return saved;
    } catch { /* Standalone pages may have no session storage. */ }
    return "en";
}

export const uiLanguage = currentLanguage();
const index = {hi: 0, ja: 1}[uiLanguage];

function lookup(message) {
    const key = message.replaceAll("&amp;", "&")
        .replaceAll("&#39;", "'").replaceAll("&quot;", '"').replaceAll("&nbsp;", " ").trim().replace(/\s+/g, " ");
    return Object.hasOwn(messages, key) ? messages[key][index] : undefined;
}

export function trUI(source, ...values) {
    const template = Array.isArray(source);
    if (!template && typeof source != "string") return source;
    if (index !== undefined) {
        const key = template ? source.map((part, n) => (n ? `{${n-1}}` : "") + part).join("") : source;
        const translation = lookup(key);
        if (translation !== undefined) {
            const text = template ? translation.replace(/\{(\d+)\}/g, (_, i) => String(values[i])) : translation;
            return key.match(/^\s*/)[0] + text + key.match(/\s*$/)[0];
        }
    }
    return template ? source.reduce((text, part, i) => text + String(values[i-1]) + part) : source;
}

/** Translate a displayed enum without changing the value sent to the API. */
export function statusLabel(value) {
    if (index === undefined || typeof value !== "string") return value;
    const words = value.replaceAll("_", " ");
    return lookup(words) || lookup(words.charAt(0).toUpperCase() + words.slice(1)) || value;
}

/** Translated templates supply the full noun and do not use English endings. */
export function englishSuffix(count, one="", many="s") {
    return uiLanguage === "en" ? (Number(count) === 1 ? one : many) : "";
}
