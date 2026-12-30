/** Private task filters. An open always includes a fresh, scoped first page.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {trUI} from "../messages.mjs";
import {states} from "../states.mjs";
import {listRequest} from "./taskfilters.mjs";

const {esc} = states;

export function savedQuery(view) {
    const {filters, sort, direction} = listRequest(view);
    return {filters, sort, direction};
}

export function savedNames(views) {
    return views.map(({view_id, name}) => `<div class="tk-saved-item">
        <button data-view-open="${esc(view_id)}">${esc(name)}</button>
        <button data-view-remove="${esc(view_id)}" aria-label="${esc(trUI`Remove ${name}`)}">×</button>
    </div>`).join("") || `<span class="sm t2">${trUI("No saved views yet.")}</span>`;
}

export function bindSavedViews(view, request, apply) {
    const {root} = view;
    const toggle = root.querySelector('[data-tk="saved"]'), panel = root.querySelector("#tk-saved");
    panel.innerHTML = `<div class="tk-saved-items"></div>
        <form class="row wrap">
            <label class="tw-field grow">${trUI("Private view name")}
                <input class="inp" name="name" maxlength="80" required></label>
            <button class="btn pri">${trUI("Save current filters")}</button>
        </form>`;
    const items = panel.querySelector(".tk-saved-items"), form = panel.querySelector("form");
    const input = form.elements.name;
    const close = () => {
        panel.hidden = true;
        toggle.setAttribute("aria-expanded", "false");
        toggle.focus();
    };
    async function run(op, fields={}) {
        if (panel.hasAttribute("aria-busy") || !panel.isConnected) return;
        const focused = document.activeElement;
        panel.inert = op != "list";
        form.querySelector("button").disabled = true;
        panel.setAttribute("aria-busy", "true");
        let data;
        try {data = await request({op, ...fields});}
        finally {
            panel.inert = false;
            form.querySelector("button").disabled = false;
            panel.removeAttribute("aria-busy");
        }
        if (!panel.isConnected) return;
        if (!data?.result) {
            if (op == "list" || ["session_expired", "forbidden"].includes(data?.code)) items.replaceChildren();
            states.toast({message: data?.reason || trUI("The service did not respond.")});
            if (panel.contains(focused)) focused.focus();
            return;
        }
        if (op == "open") {
            if (!panel.hidden) apply(data);
            return;
        }
        items.innerHTML = savedNames(data.views);
        if (op == "save") {
            input.value = "";
            states.toast({message: trUI("Saved.")});
        }
        for (const button of items.querySelectorAll("[data-view-open]"))
            button.onclick = () => run("open", {view_id: button.dataset.viewOpen});
        for (const button of items.querySelectorAll("[data-view-remove]")) button.onclick = async () => {
            const view_id = button.dataset.viewRemove;
            if (await states.confirmDestructive({title: trUI("Delete saved view?"),
                body: trUI("Your tasks will stay unchanged.")})) run("delete", {view_id});
        };
        if (!panel.hidden && (op != "list" || document.activeElement === toggle))
            (items.querySelector("[data-view-open]") || input).focus();
    }
    toggle.onclick = () => {
        if (!panel.hidden) return close();
        toggle.setAttribute("aria-expanded", "true");
        panel.hidden = false;
        if (!panel.hasAttribute("aria-busy")) {
            items.innerHTML = states.loading({rows: 1});
            run("list");
        }
    };
    panel.onkeydown = event => {if (event.key == "Escape") {event.preventDefault(); close();}};
    form.onsubmit = event => {
        event.preventDefault();
        const name = input.value.trim();
        if (!name) return input.focus();
        run("save", {name, ...savedQuery(view)});
    };
}
