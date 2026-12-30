/**
 * A3 global Find — run with the "search" test selector.
 * (C) 2026 TekMonks. All rights reserved.
 */
const db = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const tasks = require(`${TELEWORKR_CONSTANTS.LIBDIR}/tasks.js`);
const wiki = require(`${TELEWORKR_CONSTANTS.LIBDIR}/wiki.js`);
const chat = require(`${TELEWORKR_CONSTANTS.LIBDIR}/chat.js`);
const apps = require(`${TELEWORKR_CONSTANTS.LIBDIR}/apps.js`);
const telemeet = require(`${TELEWORKR_CONSTANTS.LIBDIR}/telemeet.js`);
const meetings = require(`${TELEWORKR_CONSTANTS.LIBDIR}/meetings.js`);
const api = require(`${TELEWORKR_CONSTANTS.APIDIR}/search.js`);

exports.runTestsAsync = async function(argv) {
    if (argv[0]?.toLowerCase() != "search") return true;
    await db.readyAsync();
    const stamp = Date.now(), people = [];
    const {org_id} = await spine.createOrgAsync({name: `Find ${stamp}`, home_jurisdiction: "GB"});
    let passed = 0, failed = 0;
    const check = (label, ok) => {
        if (ok) passed++;
        else {failed++; LOG.console(`  FAIL  ${label}\n`);}
    };
    const member = async (display_name, role, status="active") => {
        const user = await spine.createPersonAsync({display_name, email: `find.${stamp}.${people.length}@example.invalid`});
        people.push(user.person_id);
        await spine.recordEmploymentAsync({org_id, person_id: user.person_id, status, jurisdiction: "GB",
            valid_from: "2024-01-01", source: "manual", contract_type: "employee"});
        await permissions.assignRoleAsync(org_id, user.person_id, role, {granted_by: "system", valid_from: "2024-01-01"});
        return user;
    };
    try {
        await permissions.ensureBuiltinRolesAsync(org_id);
        const actor = await member("Atlas Rémy", "employee"), owner = await member("Owner", "admin");
        const outsider = await member("Other", "employee"), inactive = await member("Atlas inactive", "employee", "suspended");
        const base = {org_id, actor_person_id: owner.person_id};
        const request = (query, extra={}) => api.doService({query, id: actor.email, org: org_id, ...extra});
        const find = async query => (await request(query)).items;
        const task = await tasks.createTaskAsync({...base, title: "Atlas design handoff", description: "Body-only fixture", assignee_person_id: actor.person_id});
        const hidden = await tasks.createTaskAsync({org_id, actor_person_id: outsider.person_id, title: "Atlas restricted draft", description: "Hidden proposal"});
        check("body-only matches return the accessible title without snippets",
            (await find("body-only"))[0]?.id == task.task_ref && !JSON.stringify(await find("fixture")).includes("fixture") &&
            !(await find("hidden proposal")).length);
        check("an unrelated task is invisible by exact reference and fuzzy title",
            !(await find(hidden.task_ref)).length && !(await find("restrcited draft")).length);
        check("an admin can find another user's work by reference", (await request(hidden.task_ref, {id: owner.email})).items[0]?.id == hidden.task_ref);
        const {space_id} = await wiki.createSpaceAsync({...base, name: "Design", slug: "design"});
        const {page_id} = await wiki.createPageDraftAsync({...base, space_id, title: "Atlas playbook", slug: "atlas-playbook"});
        const draft = await wiki.saveDraftVersionAsync({...base, page_id, sections: [{heading: "Agenda", body: "Overview"}],
            embedded_file_refs: ["https://example.invalid/private/Project%20Poster.fig?secret=123", "diagram.pdf"]});
        await wiki.addSpaceMemberAsync({...base, space_id, person_id: outsider.person_id});
        const {review_id} = await wiki.requestReviewAsync({...base, page_id, wiki_page_version_id: draft.wiki_page_version_id,
            reviewer_person_id: outsider.person_id});
        await wiki.approveReviewAsync({org_id, actor_person_id: outsider.person_id, review_id});
        await wiki.publishPageAsync({...base, page_id, wiki_page_version_id: draft.wiki_page_version_id, review_cadence_months: 3});
        await wiki.saveDraftVersionAsync({...base, page_id, sections: [{heading: "Revision"}], embedded_file_refs: ["unpublished.doc"]});
        const {app_id} = await apps.saveAppAsync({...base, name: "Atlas editor", launch_url: "https://example.invalid/unlisted"});
        const {room} = await telemeet.createRoomAsync({...base, title: "Atlas discussion", invitee_person_ids: [actor.person_id]});
        const {conversation} = await chat.createGroupAsync({...base, title: "Planning", member_person_ids: [actor.person_id, outsider.person_id]});
        const conversation_id = conversation.conversation_id;
        const {message} = await chat.sendAsync({...base, conversation_id, body: "Atlas is ready"});
        const dm = await chat.openDmAsync({...base, other_person_id: outsider.person_id});
        await chat.sendAsync({...base, conversation_id: dm.conversation.conversation_id, body: "Confidential"});
        // Compare the complete response. Checking items alone would miss a
        // total or per-type count leaking the existence of a restricted hit.
        const absent = await request("quartz floater");
        const noLeak = async (query, extra) => JSON.stringify(await request(query, extra)) == JSON.stringify(absent);
        check("no private message or count", absent.result && !absent.items.length && await noLeak("Confidential"));
        check("hidden task IDs and transposed titles are indistinguishable from a miss",
            await noLeak(hidden.task_ref) && await noLeak("restrcited draft"));
        check("uninvited rooms and unpublished or restricted file names leak no counts",
            await noLeak("discussion", {id: outsider.email}) && await noLeak("Poster") && await noLeak("unpublished"));
        check("cannot spoof the actor", !(await request("Confidential", {actor_person_id: owner.person_id})).items.length);
        check("memberships protect both page titles and embedded names", !(await find("playbook")).length && !(await find("Poster")).length);
        await wiki.addSpaceMemberAsync({...base, space_id, person_id: actor.person_id});
        const starts_at = Math.floor(Date.now()/1000) + 3600;
        const event = await meetings.createAsync({org_id, owner_person_id: owner.person_id, title: "Atlas roadmap",
            starts_at, ends_at: starts_at + 1800, attendee_person_ids: [actor.person_id], agenda: "Internal notes"});
        const results = await find("atlas");
        check("all seven types, no suspended staff", results.map(r => r.type).join(",") == "task,person,file,message,app,room,meeting");
        check("task and person deep links", results[0].id == task.task_ref && results[1].id == actor.person_id);
        check("message deep link", results[3].conversation_id == conversation_id && results[3].id == message.message_id &&
            results[3].seq == message.seq);
        check("file, catalogue and room deep links", results[2].id == page_id && results[2].space_id == space_id &&
            results[4].id == app_id && results[5].id == room.room_id);
        const hit = (await find("atla raodmap"))[0];
        check("a meeting without a room supports partial and fuzzy titles and Calendar navigation",
            hit?.id == event.meeting_id && hit.label == event.title && hit.starts_at == starts_at &&
            Object.keys(hit).sort().join(",") == "id,label,starts_at,sub,type");
        check("organizer can find the meeting", (await request(event.title, {id: owner.email})).items[0]?.id == event.meeting_id);
        check("an outsider cannot find a meeting by title or ID", await noLeak(event.title, {id: outsider.email}) &&
            await noLeak(event.meeting_id, {id: outsider.email, actor_person_id: actor.person_id}));
        for (const {type, id} of results.slice(1))
            check(`partial ${type} identifier`, (await find(id.slice(2, 12))).some(item => item.type == type && item.id == id));
        await meetings.cancelAsync({...base, meeting_id: event.meeting_id});
        check("cancellation immediately hides a meeting", await noLeak(event.meeting_id) && await noLeak(event.title));
        check("no launch URLs or email addresses in results", !JSON.stringify(results).includes("example.invalid"));
        const ref = (await find("project poster"))[0];
        const shown = await wiki.pageAsync(org_id, actor.person_id, page_id);
        check("displayed version only, strips URL details", ref.label == "Project Poster.fig" && ref.id == page_id &&
            shown.embedded_file_names[ref.file_index] == ref.label && !(await find("unpublished")).length &&
            !JSON.stringify(ref).includes("secret"));
        check("accent insensitive", (await find("remy"))[0].id == actor.person_id);
        check("transposition and partial multiword", (await find("desgin hand"))[0].id == task.task_ref);
        check("task reference and bare number", (await find(task.task_ref))[0].id == task.task_ref &&
            (await find(task.task_ref.split("-")[1]))[0].id == task.task_ref);
        check("no approximation of numeric task ids", !(await find("TASK-555555")).length);
        check("empty, malformed and overlong input refused", !(await request(" ")).result && !(await request({})).result &&
            !(await request("x".repeat(201))).result);
        check("inactive and foreign actors refused", !(await request("atlas", {id: inactive.email})).result &&
            !(await request("atlas", {org: "other-" + stamp})).result);
        check("a room is visible only to invitees", !(await request("discussion", {id: outsider.email})).items.length);
        await db.runCmdOrThrow(`WITH RECURSIVE n(seq) AS (SELECT 2 UNION ALL SELECT seq+1 FROM n WHERE seq<260)
            INSERT INTO chat_message(message_id, org_id, conversation_id, sender_person_id, body, seq, created_at)
            SELECT ? || seq, ?, ?, ?, 'Handoff update', seq, seq FROM n`, [conversation_id, org_id, conversation_id, owner.person_id]);
        check("a previous page can still match", (await find("ready"))[0].id == message.message_id);
        check("a batch of repeated matches is capped", (await find("handoff update")).length == 6);
        await chat.deleteAsync({...base, message_id: message.message_id});
        check("deletion drops message text", !(await find("ready")).length);
        await db.runCmdOrThrow("UPDATE chat_conversation SET next_seq=260 WHERE conversation_id=?", [conversation_id]);
        await chat.sendAsync({...base, conversation_id, body: "Atlas again"});
        await chat.leaveAsync({org_id, actor_person_id: actor.person_id, conversation_id});
        check("former group members excluded", !(await find("again")).length);
        await wiki.removeSpaceMemberAsync({...base, space_id, person_id: actor.person_id});
        check("removed members lose file references", !(await find("Poster")).length);
        for (let n = 0; n < 7; n++) await tasks.createTaskAsync({...base, actor_person_id: actor.person_id, title: `Atlas workstream ${n}`});
        check("cap is per group", (await find("atlas")).filter(r => r.type == "task").length == 6);
        for (const capability of ["task.read", "telemeet.join"]) await permissions.grantAsync({org_id,
            person_id: actor.person_id, scope_type: "org", capability, effect: "deny", granted_by: owner.person_id});
        check("explicit deny hides scoped groups", (await find("atlas")).map(r => r.type).join(",") == "person,app");
        check("denied tasks and rooms expose no counts even for an assignee or invitee",
            await noLeak(task.task_ref) && await noLeak("discussion"));
        const past = await meetings.createAsync({org_id, owner_person_id: actor.person_id, title: "Review notes",
            starts_at: starts_at - 86400, ends_at: starts_at - 84600});
        check("Calendar history remains searchable without live call access", (await find(past.title))[0]?.id == past.meeting_id);
        check("an admin outside the meeting cannot find it", await noLeak(past.title, {id: owner.email}));
        const unmatched = await request("quartz floater");
        check("an unmatched query never creates a task", unmatched.result && !unmatched.items.length &&
            (await tasks.listTasksAsync(base)).total == 9);
    } catch (err) {
        failed++; LOG.console(`  FAIL  Search tests threw: ${err.stack}\n`);
    } finally {
        for (const table of ["room_invitee", "meeting_room", "meeting", "chat_message", "chat_member", "chat_conversation", "app_catalogue",
            "wiki_review", "wiki_page_version", "wiki_page_pointer", "wiki_space_member", "wiki_page", "wiki_space", "task_event", "task",
            "notification", "audit_event", "capability_grant", "role_capability", "role", "employment", "org"])
            await db.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [org_id]);
        for (const id of people) await db.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [id]);
    }
    LOG.console(`Search tests: ${passed} passed, ${failed} failed.\n`);
    return failed == 0;
}
