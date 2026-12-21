/* 
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed license.txt file.
 */
import {i18n} from "/framework/js/i18n.mjs";

function changeLanguage(lang) {
    if (!["en", "hi", "ja"].includes(lang)) return;
    i18n.setSessionLang(lang);
    // A new document also recreates labels defined at module initialisation.
    window.location.reload();
}

export const language = {changeLanguage};
