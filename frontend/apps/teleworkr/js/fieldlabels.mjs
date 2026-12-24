/** Field hints shared by desktop, mobile and portal forms. */
import {trUI} from "./messages.mjs";

const controls = "input:not([type=hidden]), select, textarea";

export function fieldHints(field, edited) {
    const required = field.required || field.getAttribute("aria-required") == "true";
    const choice = field.type == "radio" || field.type == "checkbox";
    const filled = choice ? field.checked : !!field.value || field.hasAttribute("data-default");
    return {
        requirement: required ? trUI("Required") : field.hasAttribute("data-optional") ? trUI("Optional") : "",
        prefilled: !edited && filled && !field.readOnly && field.type != "file" ? trUI("Prefilled") : ""
    };
}

/** Decorate the caption only. Never change a control's value, name or validation. */
export function observeFields(root) {
    const edited = new WeakSet();
    function update(field) {
        const label = field.labels?.[0];
        // Question cards print the requirement once per question, above the options.
        if (!label || label.closest(".q-card")) return;
        const {requirement, prefilled} = fieldHints(field, edited.has(field));
        let caption = label.querySelector(":scope > .tw-caption");
        if (!caption) {
            if (!requirement && !prefilled) return;
            const text = Array.from(label.childNodes).find(n => n.nodeType == 3 && n.textContent.trim());
            if (text) {
                caption = root.createElement("span");
                caption.className = "tw-caption";
                text.replaceWith(caption);
                caption.append(text);
            } else {
                // Some settings use a styled caption in its own column.
                caption = label.querySelector(":scope > span.grow, :scope > strong");
                if (!caption) return;
                caption.classList.add("tw-caption");
            }
        }
        for (const [kind, value] of [["requirement", requirement], ["prefilled", prefilled]]) {
            let note = caption.querySelector(".tw-" + kind);
            if (!value) {note?.remove(); continue;}
            if (!note) {
                note = root.createElement("small");
                note.className = "tw-" + kind;
                note.setAttribute("aria-hidden", "true");
                caption.append(note);
            }
            if (kind == "requirement") note.classList.toggle("tw-required", field.required || field.getAttribute("aria-required") == "true");
            if (note.textContent != value) note.textContent = value;
        }
    }

    // The router replaces the document with document.open(), which clears its
    // event listeners. Delegate on each new body, including after sign-in.
    let body;
    function scan(node) {
        if (root.body && root.body !== body) {
            body = root.body;
            body.addEventListener("input", onEdit, true);
            body.addEventListener("change", onEdit, true);
            body.addEventListener("reset", onReset, true);
        }
        if (node.matches?.(controls)) update(node);
        else node.querySelectorAll(controls).forEach(update);
    }
    // Screens replace fragments with innerHTML, and conditional fields can become
    // required after a selection. Inspect only the changed controls and new subtrees.
    new MutationObserver(records => {
        for (const record of records) {
            if (record.target.matches?.(controls)) update(record.target);
            else for (const node of record.addedNodes) if (node.nodeType == 1) scan(node);
        }
    }).observe(root, {childList: true, subtree: true, attributes: true,
        attributeFilter: ["required", "aria-required", "data-optional", "value", "checked"]});
    function onEdit({target}) {
        if (!target.matches?.(controls)) return;
        edited.add(target);
        update(target);
        if (target.type == "radio" && target.name)
            for (const peer of root.getElementsByName(target.name)) if (peer.type == "radio") update(peer);
    }
    const onReset = event => queueMicrotask(() => {
        if (event.defaultPrevented) return;
        for (const field of event.target.querySelectorAll(controls)) {edited.delete(field); update(field);}
    });
    scan(root);
}
