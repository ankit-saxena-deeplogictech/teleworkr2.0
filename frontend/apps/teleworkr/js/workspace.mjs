/** Sidebar, compact workspace drawer and phone navigation share one projection.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {icon} from "./navigationicons.mjs";
import {navigationFor, sectionLabel} from "./navigation.mjs";
import {trUI} from "./messages.mjs";
import {states} from "./states.mjs";
import {session} from "/framework/js/session.mjs";

const SIDEBAR_KEY = "__teleworkr_sidebar";
const link = surface => `<button type="button" class="nav-item" data-surface="${states.esc(surface.id)}">
    ${icon(surface.id === "apps" ? "more" : surface.id)}<span>${states.esc(sectionLabel(surface))}</span></button>`;

export function createWorkspace({navigate, dismissPopovers, signal}) {
    const byId = id => document.getElementById(id);
    const app = byId("workspace-app"), panel = byId("workspace"), shade = byId("workspace-shade");
    const toggle = byId("nav-toggle"), close = byId("workspace-close"), content = byId("content");
    const mobile = byId("mobile-tabs"), groups = byId("workspace-groups"), tabs = byId("tabs");
    const compact = matchMedia("(max-width: 1180px)"), phone = matchMedia("(max-width: 900px)");
    let collapsed = session.get(SIDEBAR_KEY)?.toString() === "collapsed";
    let release = null, active = null, model = null;
    const background = new Set();
    const trigger = () => phone.matches ? byId("workspace-more") : toggle;
    const head = byId("workspace-title");
    head.textContent = trUI("Workspace");
    close.setAttribute("aria-label", trUI("Close"));
    const skip = byId("skip-content");
    skip.textContent = trUI("Skip to content");
    skip.onclick = () => content.focus({preventScroll: true});

    function layout() {
        const open = !!release;
        panel.hidden = compact.matches ? !open : collapsed;
        shade.hidden = !open;
        toggle.ariaExpanded = String(!panel.hidden);
        toggle.title = compact.matches ? trUI("Open workspace") : collapsed ? trUI("Expand sidebar") : trUI("Collapse sidebar");
        toggle.setAttribute("aria-label", toggle.title);
        if (byId("workspace-more")) byId("workspace-more").ariaExpanded = String(open);
    }

    function dismiss(restore=true) {
        if (!release) return;
        for (const child of background) child.inert = false;
        background.clear();
        panel.removeAttribute("role");
        panel.removeAttribute("aria-modal");
        panel.removeAttribute("aria-labelledby");
        release(restore);
        release = null;
        layout();
    }

    function open() {
        dismissPopovers();
        if (!compact.matches) {
            collapsed = !collapsed;
            session.set(SIDEBAR_KEY, collapsed ? "collapsed" : "expanded");
            layout();
            return;
        }
        if (release) return;
        panel.hidden = false;
        panel.setAttribute("role", "dialog");
        panel.setAttribute("aria-modal", "true");
        panel.setAttribute("aria-labelledby", head.id);
        for (const child of app.children) {
            if (child === panel || child === shade || child.inert) continue;
            child.inert = true;
            background.add(child);
        }
        release = states.trapFocus(panel, {initial: close, opener: trigger(), onEscape: dismiss});
        layout();
        revealCurrent();
    }

    function revealCurrent() {
        const selected = panel.querySelector('[aria-current="page"]');
        if (selected?.getClientRects().length) selected.scrollIntoView({block: "nearest"});
        else byId("workspace-links").scrollTop = 0;
    }

    function activate(surface) {
        dismiss(false);
        active = surface;
        const name = surface ? sectionLabel(surface) : "";
        content.setAttribute("aria-label", name);
        byId("surface-name").textContent = name;
        byId("surface-name").title = name;
        for (const button of app.querySelectorAll(".nav-item[data-surface]")) {
            if (button.dataset.surface === surface?.id) {
                button.setAttribute("aria-current", "page");
                const group = button.closest("details");
                if (group) group.open = true;
            } else button.removeAttribute("aria-current");
        }
        const more = byId("workspace-more");
        const secondary = model.groups.some(group => group.items.some(item => item.id === surface?.id));
        more.classList.toggle("selected", secondary);
        more.setAttribute("aria-label", secondary ? `${trUI("More")} – ${name}` : trUI("More"));
        if (!panel.hidden) revealCurrent();
    }

    function render(projection) {
        dismiss(false);
        model = navigationFor(projection);
        tabs.innerHTML = model.primary.map(link).join("");
        const expanded = new Map([...groups.querySelectorAll("details")].map(d => [d.dataset.group, d.open]));
        groups.innerHTML = model.groups.map(group => {
            const isOpen = expanded.get(group.id) ?? (group.id === "work");
            return `<details data-group="${group.id}" ${isOpen ? "open" : ""}>
                <summary>${states.esc(group.label)}${icon("arrow")}</summary>
                ${group.items.map(link).join("")}</details>`;
        }).join("");
        mobile.innerHTML = model.primary.slice(0,4).map(link).join("") +
            `<button type="button" class="nav-item" id="workspace-more" aria-controls="workspace" aria-haspopup="dialog">
                ${icon("more")}<span>${trUI("More")}</span></button>`;
        byId("workspace-more").onclick = open;
        byId("account-links").innerHTML = model.profile.map(link).join("");
        app.classList.add("workspace-ready");
        layout();
        activate(active);
    }

    for (const region of [panel, mobile, byId("account-links")]) {
        region.addEventListener("click", event => {
            const target = event.target.closest(".nav-item[data-surface]");
            if (!target) return;
            dismiss(false);
            dismissPopovers();
            navigate(target.dataset.surface);
        }, {signal});
    }
    toggle.onclick = open;
    close.onclick = shade.onclick = () => dismiss();
    const resize = () => {
        const move = release || panel.contains(document.activeElement) || mobile.contains(document.activeElement);
        dismiss(false);
        layout();
        if (move) trigger()?.focus();
    };
    for (const media of [compact, phone]) media.addEventListener("change", resize, {signal});
    signal.addEventListener("abort", () => dismiss(false));
    return {render, activate, dismiss};
}
