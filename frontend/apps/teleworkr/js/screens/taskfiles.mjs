/** Task files never use public URLs. Keep tickets and contents in memory only.
 * (C) 2026 TekMonks. All rights reserved.
 */
import {session} from "/framework/js/session.mjs";
import {postPrivate} from "../apiclient.mjs";
import {trUI} from "../messages.mjs";
import {states} from "../states.mjs";
import {timestamp} from "./taskactivity.mjs";

const {esc} = states;
const reasons = {
    forbidden: trUI("You no longer have access to this file."),
    session_expired: trUI("Sign in again to continue."),
    expired: trUI("Download expired. Try again."),
    quota: trUI("File limit reached. Remove a file or contact an administrator."),
    held: trUI("A legal hold prevents removal of this file."),
    invalid_name: trUI("Use a simple filename with one extension."),
    invalid_type: trUI("Choose one of the supported file types."),
    invalid_size: trUI("Choose a nonempty file up to 2 MB."),
    invalid_file: trUI("The file does not match its type."),
    unsafe_file: trUI("This file failed the safety check."),
    scanner_unavailable: trUI("File scanning is unavailable. Nothing was uploaded.")
};

async function encode(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let text = "";
    for (let i=0; i<bytes.length; i+=16384) text += String.fromCharCode(...bytes.subarray(i, i+16384));
    return btoa(text);
}

function download({file, data}) {
    const bytes = Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], {type: "application/octet-stream"}));
    const link = document.createElement("a");
    link.href = url;
    link.download = file.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function row(file) {
    const size = file.size_bytes < 1024 ? file.size_bytes + " B" : Math.ceil(file.size_bytes / 1024) + " KB";
    return `<div class="tk-file">
        <div class="grow">
            <strong>${esc(file.name)}</strong>
            <div class="xs t2">${esc(file.media_type)} · ${size} · ${trUI("Available")}</div>
            <div class="xs t3">${esc(file.uploader || trUI("Unknown"))} · ${timestamp(file.created_at)}</div>
        </div>
        <div class="row wrap">
            <button class="btn sm" data-download="${esc(file.file_id)}">${trUI("Download")}</button>
            ${file.can_remove ? `<button class="btn sm" data-remove="${esc(file.file_id)}">${trUI("Remove")}</button>` : ""}
        </div>
    </div>`;
}

export async function bindTaskFiles(root, {task, refresh, active}) {
    const call = (op, args={}) => postPrivate(`${APP_CONSTANTS.API_PATH}/taskfiles`, {
        id: session.get(APP_CONSTANTS.USERID)?.toString(), org: session.get(APP_CONSTANTS.USERORG)?.toString(),
        op, task_ref: task.task_ref, ...args});
    const error = response => reasons[response?.code] || trUI("Could not access files. Try again.");
    root.tabIndex = -1;
    root.innerHTML = `<div class="sm t2" role="status">${trUI("Files")}…</div>`;
    const result = await call("list");
    if (!active()) return;
    if (!result?.result) {
        root.innerHTML = `<div class="row wrap sm"><span class="grow" role="alert">${error(result)}</span>
            <button class="btn sm">${trUI("Retry")}</button></div>`;
        root.querySelector("button").onclick = () => bindTaskFiles(root, {task, refresh, active});
        return;
    }
    const {files, policy} = result;
    const can_upload = result.can_upload && policy.extensions.length;
    const types = policy.extensions.map(key => "." + key).join(", ");
    root.innerHTML = `<div class="row wrap"><h3 class="grow">${trUI("Files")} · ${files.length}</h3>
        ${can_upload ? `<button class="btn sm" data-attach>${trUI("Attach file")}</button>
            <input type="file" hidden accept="${esc(types)}">` : ""}</div>
        ${can_upload ? `<div class="xs t3">${esc(types)} · ${trUI("Up to 2 MB each")}</div>` : ""}
        <div class="sm" role="status">${result.can_upload && !can_upload ? reasons.scanner_unavailable : ""}</div>
        ${files.map(row).join("")}`;
    const status = root.querySelector('[role="status"]');
    let busy = false;
    async function perform(message, action) {
        if (busy || !active()) return;
        busy = true;
        root.querySelectorAll("button").forEach(button => button.disabled = true);
        status.textContent = message;
        try {
            const response = await action();
            if (!active()) return;
            if (!response?.result) {
                if (["forbidden", "session_expired"].includes(response?.code))
                    root.querySelectorAll(".tk-file").forEach(node => node.remove());
                status.textContent = error(response);
                return;
            }
            if (response.data) {download(response); status.textContent = "";}
            else {
                await refresh({focus: "#tk-files"});
                states.toast({message: trUI("Files updated.")});
            }
        } catch {status.textContent = error();}
        finally {
            busy = false;
            root.querySelectorAll("button").forEach(button => button.disabled = false);
        }
    }
    const input = root.querySelector("input");
    if (input) {
        root.querySelector("[data-attach]").onclick = () => input.click();
        input.onchange = () => {
            const file = input.files[0];
            input.value = "";
            if (!file) return;
            if (!file.size || file.size > policy.max_bytes) {status.textContent = reasons.invalid_size; return;}
            perform(trUI("Checking file…"), async () => {
                const data = await encode(file);
                return active() && call("upload", {name: file.name, data});
            });
        };
    }
    for (const button of root.querySelectorAll("[data-download]")) button.onclick = () =>
        perform(trUI("Preparing download…"), async () => {
            const file_id = button.dataset.download, reply = await call("authorize", {file_id});
            return active() && reply?.result ? call("download", {file_id, ticket: reply.ticket}) : reply;
        });
    for (const button of root.querySelectorAll("[data-remove]")) button.onclick = async () => {
        const file_id = button.dataset.remove;
        if (await states.confirmDestructive({title: trUI("Remove file?"), confirmLabel: trUI("Remove"),
            body: trUI("The attachment will be deleted for everyone on this task.")}))
            perform(trUI("Removing file…"), () => call("remove", {file_id}));
    };
}
