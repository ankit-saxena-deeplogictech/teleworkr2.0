/**
 * B6 — import sources. The IdP pushes a proposal. Only a reviewed batch
 * committed by an authorised operator can provision people.
 * (C) 2026 TekMonks. All rights reserved.
 */
const crypto = require("node:crypto");
const csv = require("papaparse");
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const setup = require(`${TELEWORKR_CONSTANTS.LIBDIR}/setup.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);

const _now = () => Math.floor(Date.now()/1000);
const COLUMNS = ["email", "display_name", "start_date", "jurisdiction", "contract_type",
    "employment_status", "manager_email", "home_timezone"];
const MAX_ROWS = 500, MAX_BYTES = 1024 * 1024;
const _expire = () => db.runCmdOrThrow("DELETE FROM people_idp_push WHERE expires_at<=?", [_now()])
    .catch(err => LOG.error(`Directory inbox cleanup failed: ${err.message}`));

exports.initSync = () => {
    _expire();
    setInterval(_expire, 3600000).unref();
};

function _checkSize(input) {
    if (Buffer.byteLength(input) > MAX_BYTES) throw new Error("Split the import into files under 1 MiB.");
}

function _parseCSV(text) {
    if (typeof text != "string" || !text.trim()) throw new Error("Choose a CSV file or paste its contents.");
    _checkSize(text);
    const {data, errors} = csv.parse(text, {delimiter: ",", skipEmptyLines: "greedy"});
    if (errors.length) throw new Error(`Invalid CSV near row ${(errors[0].row ?? 0)+1}. Check quotation marks.`);
    const header = data.shift()?.map(key => key.trim().toLowerCase()) || [];
    if (new Set(header).size != header.length) throw new Error("Each CSV column must have a unique name.");
    const missing = COLUMNS.slice(0, 5).filter(key => !header.includes(key));
    if (missing.length) throw new Error(`Missing columns — ${missing.join(", ")}.`);
    return data.map((cells, index) => {
        if (cells.length != header.length) throw new Error(`CSV row ${index+2} has the wrong number of fields.`);
        return Object.fromEntries(header.map((key,i) => [key,cells[i]]).filter(([key]) => COLUMNS.includes(key)));
    });
}

function _checkRows(rows) {
    if (!Array.isArray(rows) || !rows.length || rows.length > MAX_ROWS)
        throw new Error(`Supply between 1 and ${MAX_ROWS} people per batch.`);
    _checkSize(JSON.stringify(rows));
    if (rows.some(row => !row || typeof row != "object" || Array.isArray(row)))
        throw new Error("Each person must be a row of named fields.");
    return rows;
}

exports.directoryAsync = async function(actor, request) {
    await permissions.requireAsync({...actor, capability: "people.import"});
    const {org_id, actor_person_id} = actor;
    if (request.op == "idp_push") {
        // Accept LoginCat's identity attributes, never credentials or role assignments.
        const rows = _checkRows(request.users).map(user => {
            if (user.org && String(user.org).toLowerCase() !== org_id.toLowerCase())
                throw new Error("Directory records must belong to the signed-in organization.");
            const mapped = {...user, email: user.email ?? user.id, display_name: user.display_name ?? user.name,
                manager_email: user.manager_email ?? user.manager};
            if (COLUMNS.some(key => mapped[key] != null && typeof mapped[key] != "string"))
                throw new Error("Directory attributes must be text. Check the identity field mapping.");
            return Object.fromEntries(COLUMNS.map(key => [key, typeof mapped[key] == "string" ? mapped[key].trim() : ""]));
        });
        const push_id = crypto.randomUUID(), now = _now();
        await db.runCmdOrThrow(
            `INSERT INTO people_idp_push (push_id, org_id, submitted_by, submitted_at, expires_at, row_count, payload)
             VALUES (?,?,?,?,?,?,?)`, [push_id, org_id, actor_person_id, now, now+86400, rows.length, JSON.stringify(rows)]);
        return {push_id, row_count: rows.length, expires_at: now+86400};
    }
    if (request.op == "discard") await db.runCmdOrThrow(
        "DELETE FROM people_idp_push WHERE org_id=? AND push_id=?", [org_id, request.push_id]);
    const pushes = await db.getQueryOrThrow(
        `SELECT push_id, row_count, submitted_at, expires_at FROM people_idp_push
         WHERE org_id=? AND expires_at>? ORDER BY submitted_at DESC`, [org_id, _now()]);
    return {pushes};
};

exports.reviewAsync = async function(actor, input, commit, preview_id) {
    await permissions.requireAsync({...actor, capability: "people.import"});
    const source = input.source || "csv";
    let rows = input.rows;
    if (source == "idp") {
        const [push] = await db.getQueryOrThrow(
            "SELECT payload FROM people_idp_push WHERE org_id=? AND push_id=? AND expires_at>?",
            [actor.org_id, input.push_id, _now()]);
        if (!push) throw new Error("This directory batch expired or was removed. Refresh the inbox.");
        rows = JSON.parse(push.payload);
    } else if (source == "csv" && input.csv !== undefined) rows = _parseCSV(input.csv);
    const request = {...actor, source, rows: _checkRows(rows), push_id: source == "idp" ? input.push_id : undefined};
    const preview = await setup.importPeopleAsync(request);

    // Keep only a short-lived receipt in cluster memory. Editing input or
    // changing a manager/duplicate/policy warning requires another review.
    const key = "teleworkr.people.review." + JSON.stringify([actor.org_id, actor.actor_person_id]);
    const digest = crypto.createHash("sha256").update(JSON.stringify([request, preview])).digest("hex");
    if (!commit) {
        const id = crypto.randomUUID();
        CLUSTER_MEMORY.set(key, {id, digest, expires: _now()+900});
        return {...preview, preview_id: id};
    }
    const receipt = CLUSTER_MEMORY.get(key);
    if (!preview.ok_rows || !receipt || receipt.id !== preview_id || receipt.expires <= _now() || receipt.digest !== digest)
        throw new Error("The data changed or the review expired. Run a fresh preview before importing.");
    const result = await setup.importPeopleAsync({...request, commit: true, expected_valid: preview.valid});
    if (CLUSTER_MEMORY.get(key)?.id == preview_id) CLUSTER_MEMORY.set(key, null);
    return result;
};
