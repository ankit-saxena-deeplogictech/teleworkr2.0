/** People and Training share a compact picker and full-width desktop tabs.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {trUI} from "../messages.mjs";
import {states} from "../states.mjs";

export function sectionPicker(tabs, current, prefix) {
    const label = trUI("Section");
    return `<select class="inp section-picker" aria-label="${label}">
        ${tabs.map(([id, text]) => `<option value="${id}"${current === id ? " selected" : ""}>${states.esc(text)}</option>`).join("")}
    </select>
    <div class="tr-tabs" role="group" aria-label="${label}">
        ${tabs.map(([id, text]) => `<button type="button" class="tr-tab${current === id ? " on" : ""}"
            data-${prefix}="tab" data-tab="${id}" aria-pressed="${current === id}">${states.esc(text)}</button>`).join("")}
    </div>`;
}

export function bindSectionPicker(root, navigate) {
    const picker = root.querySelector(".section-picker");
    const change = id => {
        navigate(id);
        // Both screens replace the header synchronously before loading their data.
        const next = root.querySelector(".section-picker");
        (next.getClientRects().length ? next : root.querySelector(".tr-tabs [aria-pressed=true]")).focus({preventScroll: true});
    };
    picker.onchange = () => change(picker.value);
    for (const tab of root.querySelectorAll(".section-picker + .tr-tabs button"))
        tab.onclick = () => change(tab.dataset.tab);
}
