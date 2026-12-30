/** Calendar actions must ignore repeat activations until their response arrives.
 * (C) 2026 TekMonks. All rights reserved.
 */
export async function runMeetingAction(button, pendingLabel, action) {
    if (button.disabled || !button.isConnected) return;
    const label = button.textContent;
    const fields = button.form?.querySelector("fieldset");
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.textContent = pendingLabel;
    if (fields) fields.disabled = true;
    try {
        return await action();
    } finally {
        if (fields) fields.disabled = false;
        button.disabled = false;
        button.removeAttribute("aria-busy");
        button.textContent = label;
    }
}
