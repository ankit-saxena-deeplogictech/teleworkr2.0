/** The signed-in workspace element owns unsent comments. Tasks and Calendar
 * share its drafts until the page is replaced, without writing to storage.
 * (C) 2026 TekMonks. All rights reserved.
 */
const workspaces = new WeakMap();

export function commentDraft(workspace, {org, id}, taskRef) {
    let drafts = workspaces.get(workspace);
    if (!drafts) workspaces.set(workspace, drafts = new Map());
    const key = JSON.stringify([org, id, taskRef]);
    return {
        get text() {return drafts.get(key)?.text || "";},
        set text(text) {
            if (text) drafts.set(key, {text});
            else drafts.delete(key);
        },
        get pending() {return drafts.get(key)?.pending;},
        send(post) {
            const current = drafts.get(key);
            if (!current?.text.trim() || current.pending) return;
            current.pending = post(current.text.trim()).then(saved => {
                if (saved && drafts.get(key) === current) drafts.delete(key);
                return saved;
            }).finally(() => {delete current.pending;});
            return current.pending;
        }
    };
}
