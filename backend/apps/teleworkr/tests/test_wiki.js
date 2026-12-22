/**
 * Tests N — wiki & documentation. The versioned-pointer publish discipline
 * (owner + review cadence required, outstanding reviews gate it, old
 * versions stay queryable); the pre-publish scan as `wiki.publish_public`'s
 * own required precheck; the "capability AND named approver, both" rule;
 * unpublish's stated-not-404 behaviour; share-link expiry; and the
 * leave-policy page rendering live, never a stored copy.
 *
 * Run: <monkshu>/backend/server/testing/runTests.sh.bat <app>/tests wiki
 *
 * (C) 2026 TekMonks. All rights reserved.
 */

const {randomUUID} = require("node:crypto");
const spine = require(`${TELEWORKR_CONSTANTS.LIBDIR}/spine.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const permissions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/permissions.js`);
const leave = require(`${TELEWORKR_CONSTANTS.LIBDIR}/leave.js`);
const wiki = require(`${TELEWORKR_CONSTANTS.LIBDIR}/wiki.js`);
const wikiapi = require(`${TELEWORKR_CONSTANTS.APIDIR}/wiki.js`);
const wikipost = require(`${TELEWORKR_CONSTANTS.APIDIR}/wikipost.js`);

let passed = 0, failed = 0;

const _check = (label, condition, detail) => {
    if (condition) {passed++; LOG.console(`  ok    ${label}\n`);}
    else {failed++; LOG.console(`  FAIL  ${label}${detail?` — ${detail}`:""}\n`); LOG.error(`Wiki test failed: ${label} ${detail||""}`);}
}
const _checkThrows = async (label, fn) => {
    try {await fn(); _check(label, false, "expected a refusal, got success");}
    catch (err) {_check(`${label} — refused: ${err.message.substring(0, 100)}`, true);}
}
const _now = () => Math.floor(Date.now()/1000);

exports.runTestsAsync = async function(argv) {
    if ((!argv[0]) || (argv[0].toLowerCase() != "wiki")) {
        LOG.console("Skipping wiki test case, not called.\n"); return true;
    }
    LOG.console("\nN wiki & documentation\n");

    await dblayer.readyAsync();
    let w;
    try {
        w = await _buildWorld();
        await _testCreation(w);
        await _testPublishDiscipline(w);
        await _testReviewWorkflow(w);
        await _testSaveAndReload(w);
        await _testIndependentDrafts(w);
        await _testFreshness(w);
        await _testPageReviewNotification(w);
        await _testWatchers(w);
        await _testVisibilityCeiling(w);
        await _testPublicScan(w);
        await _testPublicApproval(w);
        await _testShareLinks(w);
        await _testLeavePolicyRendering(w);
        await _testCapabilityRefusals(w);
    } catch (err) {
        failed++; LOG.console(`  FAIL  wiki tests threw: ${err}\n`); LOG.error(`Wiki tests threw: ${err.stack}`);
    } finally {
        if (w) await _cleanup(w);
        LOG.console(`\nWiki tests: ${passed} passed, ${failed} failed.\n`);
        return failed == 0;
    }
}

async function _testCreation(w) {
    LOG.console("\n space and draft creation through the Wiki API\n");
    const call = (api, who, op, args) => api.doService({org: w.org_id, id: `${who}.${w.stamp}@example.invalid`, op, ...args});
    const spaces = who => call(wikiapi, who, "spaces");
    const space = {name: "Support", slug: `support-${w.stamp}`, default_visibility: "space",
        owner_person_id: w.dave, member_person_ids: [w.alice], client_event_id: randomUUID()};
    const create = (changes, who = "carol") => call(wikipost, who, "create_space", {...space, ...changes});
    _check("guests cannot create spaces", !(await create({}, "guest")).result);
    _check("the owner must work in this organization", !(await create({owner_person_id: "unknown"})).result);
    _check("unknown members prevent creation", !(await create({member_person_ids: [w.alice, "unknown"]})).result);
    const before = await spaces("carol");
    _check("writers can select active colleagues", before.can_write &&
        before.candidates.some(p => p.person_id == w.alice && p.display_name == "alice"));
    _check("rejected requests leave no space behind", !before.spaces.some(s => s.slug == space.slug));
    const first = await create(), retry = await create();
    const {space_id} = first;
    _check("retrying space creation returns the original space", first.result && space_id && retry.result &&
        retry.space_id == space_id, first.reason || retry.reason);
    _check("a changed space cannot reuse a request ID", !(await create({name: "Renamed", slug: "renamed"})).result);
    _check("different requests must choose distinct space slugs", !(await create({client_event_id: randomUUID()})).result);
    const listed = (await spaces("alice")).spaces.filter(s => s.slug == space.slug);
    _check("the member sees one writable space with the chosen owner and audience", listed.length == 1 &&
        listed[0].space_id == space_id && listed[0].owner_person_id == w.dave &&
        listed[0].default_visibility == "space" && listed[0].can_write);
    const members = await dblayer.getQueryOrThrow("SELECT person_id FROM wiki_space_member WHERE org_id=? AND space_id=?",
        [w.org_id, space_id]);
    _check("owner, creator and selected member are enrolled exactly once", members.length == 3 &&
        [w.dave, w.carol, w.alice].every(id => members.some(m => m.person_id == id)));

    const review_date = new Date(Date.now() + 90*86400000).toISOString().slice(0,10);
    const page = {space_id, title: "Triage", slug: "triage", review_cadence_months: 3, review_date,
        client_event_id: randomUUID()};
    const draft = (changes, who = "alice") => call(wikipost, who, "create_page", {...page, ...changes});
    _check("a writer outside the space cannot create drafts", !(await draft({}, "erin")).result);
    _check("unsupported cadence is refused", !(await draft({review_cadence_months: 5})).result);
    _check("an impossible review date is refused", !(await draft({review_date: "2099-02-30"})).result);
    const [created, repeated] = await Promise.all([draft(), draft()]);
    const {page_id} = created;
    _check("simultaneous draft requests return one page", created.result && page_id && repeated.result &&
        repeated.page_id == page_id, created.reason || repeated.reason);
    _check("a changed draft cannot reuse a request ID", !(await draft({title: "Other", slug: "other"})).result);
    _check("different requests must choose distinct page slugs", !(await draft({client_event_id: randomUUID()})).result);
    const loaded = await call(wikiapi, "alice", "page", {page_id});
    _check("the empty draft retains owner, inherited visibility and review schedule", loaded.result &&
        loaded.page.status == "draft" && loaded.page.owner_person_id == w.alice && loaded.page.visibility === null &&
        loaded.page.review_cadence_months == 3 && loaded.page.review_date == review_date && !loaded.page.last_reviewed_at);
    const browse = who => call(wikiapi, who, "search", {space_id, q: ""});
    const visible = await browse("carol"), hidden = await browse("erin");
    _check("space members can immediately find one draft", visible.result && visible.pages.length == 1 && visible.pages[0].page_id == page_id);
    _check("space visibility excludes other writers", hidden.result && hidden.pages.length == 0);
}

async function _draftPage(w, spaceId, actor, title, slug) {
    const page = await wiki.createPageDraftAsync({org_id: w.org_id, actor_person_id: actor, space_id: spaceId, title, slug});
    const draft = await wiki.saveDraftVersionAsync({org_id: w.org_id, actor_person_id: actor, page_id: page.page_id,
        sections: [{heading: "Overview", body: "Plain body text."}], reason: "Initial draft."});
    return {page, draft};
}

async function _testPublishDiscipline(w) {
    LOG.console("\n publish discipline — the versioned pointer\n");
    const space = await wiki.createSpaceAsync({org_id: w.org_id, actor_person_id: w.carol,
        name: "Engineering", slug: `eng-${w.stamp}`, default_visibility: "org"});
    const {page, draft} = await _draftPage(w, space.space_id, w.carol, "Deploying the gateway", "deploy-gateway");

    // an unowned page: created, then owner cleared directly (createPageDraftAsync always assigns one)
    await dblayer.runCmdOrThrow("UPDATE wiki_page SET owner_person_id=NULL WHERE page_id=?", [page.page_id]);
    await _checkThrows("publish refuses without an owner (N1 item 5)",
        _ => wiki.publishPageAsync({org_id: w.org_id, actor_person_id: w.carol, page_id: page.page_id,
            wiki_page_version_id: draft.wiki_page_version_id, review_cadence_months: 6}));
    await dblayer.runCmdOrThrow("UPDATE wiki_page SET owner_person_id=? WHERE page_id=?", [w.carol, page.page_id]);

    const review = await wiki.requestReviewAsync({org_id: w.org_id, actor_person_id: w.carol, page_id: page.page_id,
        wiki_page_version_id: draft.wiki_page_version_id, reviewer_person_id: w.dave});
    await _checkThrows("publish refuses while a requested review is outstanding",
        _ => wiki.publishPageAsync({org_id: w.org_id, actor_person_id: w.carol, page_id: page.page_id,
            wiki_page_version_id: draft.wiki_page_version_id, review_cadence_months: 6}));

    await wiki.approveReviewAsync({org_id: w.org_id, actor_person_id: w.dave, review_id: review.review_id});
    await _checkThrows("publish refuses without a review cadence",
        _ => wiki.publishPageAsync({org_id: w.org_id, actor_person_id: w.carol, page_id: page.page_id,
            wiki_page_version_id: draft.wiki_page_version_id}));
    const published = await wiki.publishPageAsync({org_id: w.org_id, actor_person_id: w.carol, page_id: page.page_id,
        wiki_page_version_id: draft.wiki_page_version_id, review_cadence_months: 6});
    _check("publish succeeds once owned, cadenced and reviewed", published.version == 1, JSON.stringify(published));

    const read1 = await wiki.pageAsync(w.org_id, w.carol, page.page_id);
    _check("the page reads back as published, v1", read1.page.status == "published" && read1.version == 1, JSON.stringify(read1.page));

    const draft2 = await wiki.saveDraftVersionAsync({org_id: w.org_id, actor_person_id: w.carol, page_id: page.page_id,
        sections: [{heading: "Overview", body: "Updated body."}], reason: "Clarified the rollback step."});
    const read2 = await wiki.pageAsync(w.org_id, w.carol, page.page_id);
    _check("saving a new draft never rewrites the published version — the page shows v1 still, draft v2 is separate",
        read2.version == 1 && draft2.version == 2, JSON.stringify({shown: read2.version, draft: draft2.version}));

    w.publishedPage = page; w.publishedSpace = space; w.draft2 = draft2;
}

async function _testReviewWorkflow(w) {
    const {page, draft} = await _draftPage(w, w.publishedSpace.space_id, w.carol, "Change controls", "change-controls");
    const owner = {org_id: w.org_id, actor_person_id: w.carol, page_id: page.page_id};
    const request = (reviewer_person_id, extra = {}) => wiki.requestReviewAsync({...owner,
        wiki_page_version_id: draft.wiki_page_version_id, reviewer_person_id, ...extra});
    const approve = (actor_person_id, review) => wiki.approveReviewAsync({org_id: w.org_id, actor_person_id, review_id: review.review_id});
    const publish = (extra = {}) => wiki.publishPageAsync({...owner, wiki_page_version_id: draft.wiki_page_version_id,
        review_cadence_months: 6, ...extra});

    await _checkThrows("publication requires an independent review", _ => publish());
    await _checkThrows("non-owners cannot assign reviewers", _ => request(w.alice, {actor_person_id: w.dave}));
    await _checkThrows("owners cannot review their own pages", _ => request(w.carol));
    await _checkThrows("a guest cannot be assigned a review", _ => request(w.guest));
    await _checkThrows("the requested version must belong to this page",
        _ => request(w.alice, {wiki_page_version_id: w.draft2.wiki_page_version_id}));
    const first = await request(w.alice), second = await request(w.erin);
    await _checkThrows("a reviewer cannot be assigned twice", _ => request(w.alice));
    await _checkThrows("only the assigned person can approve a review", _ => approve(w.dave, first));
    await approve(w.alice, first);
    const reviewing = await wiki.pageAsync(w.org_id, w.carol, page.page_id);
    _check("each review has a separate status", reviewing.page.status == "in_review" && reviewing.reviews.length == 2 &&
        reviewing.reviews.some(r => r.review_id == first.review_id && r.status == "approved") &&
        reviewing.reviews.some(r => r.review_id == second.review_id && r.status == "pending"));
    await _checkThrows("one outstanding review blocks publication even with another approval", _ => publish());
    await approve(w.erin, second);
    await _checkThrows("a reviewer cannot publish the owner's page", _ => publish({actor_person_id: w.alice}));
    await publish();
    await _checkThrows("an already published revision cannot be published again", _ => publish());

    const revised = await wiki.saveDraftVersionAsync({...owner, sections: [{heading: "Changes", body: "For review"}]});
    const pending = await request(w.alice, {wiki_page_version_id: revised.wiki_page_version_id});
    const reviewer = await wiki.pageAsync(w.org_id, w.alice, page.page_id);
    _check("a reviewer can compare the current draft with the publication", reviewer.sections[0].body == "Plain body text." &&
        reviewer.draft_sections?.[0].body == "For review" && reviewer.reviews.some(r => r.review_id == pending.review_id));
    const newer = await wiki.saveDraftVersionAsync({...owner, sections: [{heading: "Changes", body: "New text"}]});
    const reset = await wiki.pageAsync(w.org_id, w.carol, page.page_id);
    _check("an edit starts a new draft without carrying old decisions", reset.page.status == "draft" &&
        !reset.reviews.length && reset.published_version_id == draft.wiki_page_version_id);
    await _checkThrows("a superseded review cannot be approved", _ => approve(w.alice, pending));
    await _checkThrows("an outdated revision cannot be submitted for review",
        _ => request(w.dave, {wiki_page_version_id: revised.wiki_page_version_id}));
    await _checkThrows("prior approvals cannot publish the new revision", _ => publish({wiki_page_version_id: newer.wiki_page_version_id}));
    await _publishSimple(w, page.page_id, w.carol, w.dave);
    await _checkThrows("an older approved revision cannot replace the latest publication", _ => publish());
    const final = await wiki.pageAsync(w.org_id, w.carol, page.page_id);
    _check("history distinguishes published revisions from interim drafts", final.version == 3 &&
        final.version_history.length == 3 && final.version_history.some(v => v.version == 3 && v.published) &&
        final.version_history.some(v => v.version == 2 && !v.published) &&
        final.version_history.some(v => v.version == 1 && v.published && v.sections[0].body == "Plain body text."));
}

async function _testSaveAndReload(w) {
    LOG.console("\n draft persistence and conflict handling\n");
    const space_id = w.publishedSpace.space_id;
    const owner = {org_id: w.org_id, actor_person_id: w.carol};
    const {page_id} = await wiki.createPageDraftAsync({...owner, space_id, title: "Recovery", slug: "recovery"});
    const call = (op, extra = {}) => wikiapi.doService({org: w.org_id, id: `carol.${w.stamp}@example.invalid`,
        op, page_id, ...extra});
    const sections = [{heading: "Roadmap", body: "Objectives for 2031"}];
    const first = await call("save_draft", {base_version_id: null, sections,
        linked_page_ids: [w.publishedPage.page_id], embedded_file_refs: ["prior.pdf"]});
    const loaded = await call("page");
    _check("the first draft survives a fresh API read", first.result && loaded.result &&
        loaded.latest_version_id == first.wiki_page_version_id && loaded.sections[0].body == sections[0].body);
    for (const q of ["", "  ", "roadmap", 2031]) {
        const result = await call("search", {space_id, q});
        _check(`browse and search return the saved draft for ${JSON.stringify(q)}`,
            result.result && result.pages.some(page => page.page_id == page_id));
    }
    const stale = await call("save_draft", {base_version_id: null, sections});
    _check("a second initial save cannot overwrite an existing draft", !stale.result && /newer draft/.test(stale.reason));
    await _checkThrows("another writer cannot edit the owner's draft", _ => wiki.saveDraftVersionAsync({
        ...owner, actor_person_id: w.dave, page_id, sections}));

    const saves = await Promise.all(["One", "Two"].map(body => call("save_draft", {
        base_version_id: loaded.latest_version_id, sections: [{heading: "Concurrent", body}]})));
    const reloaded = await call("page");
    _check("only one concurrent edit based on the same save is appended",
        saves.filter(save => save.result).length == 1 && saves.some(save => /newer draft/.test(save.reason)) &&
        reloaded.latest_version_number == 2 && reloaded.latest_version_id == saves.find(save => save.result).wiki_page_version_id);
    _check("a text edit keeps page links and file references", reloaded.linked_page_ids[0] == w.publishedPage.page_id &&
        reloaded.embedded_file_names[0] == "prior.pdf");

    const publishedId = w.publishedPage.page_id;
    const author = await wiki.pageAsync(w.org_id, w.carol, publishedId);
    const reader = await wiki.pageAsync(w.org_id, w.dave, publishedId);
    _check("the owner can recover newer draft sections alongside the published body",
        author.draft_sections?.[0].body == "Updated body." && author.sections[0].body == "Plain body text.");
    _check("the reader receives only the published text", !reader.draft_sections && reader.sections[0].body == "Plain body text.");
    const findsPublished = async (actor_person_id, q, current_only = false) =>
        (await wiki.searchPagesAsync({org_id: w.org_id, actor_person_id, space_id, q, current_only})).pages
            .some(page => page.page_id == publishedId);
    _check("draft edits are searchable only by the owner", await findsPublished(w.carol, "updated body") &&
        !await findsPublished(w.dave, "updated body") && !await findsPublished(w.carol, "updated body", true));
    _check("current search still finds the published text after a draft save",
        await findsPublished(w.dave, "plain body", true));
}

async function _testIndependentDrafts(w) {
    const space_id = w.publishedSpace.space_id, owner = {org_id: w.org_id, actor_person_id: w.carol};
    const first = await _draftPage(w, space_id, w.carol, "First draft", "first-draft");
    const revision = await wiki.saveDraftVersionAsync({...owner, page_id: first.page.page_id,
        base_version_id: first.draft.wiki_page_version_id, sections: [{heading: "First", body: "Revised text"}]});
    const second = await _draftPage(w, space_id, w.carol, "Second draft", "second-draft");
    await wiki.addSpaceMemberAsync({...owner, space_id, person_id: w.dave});
    await _checkThrows("another member cannot reuse the first draft's slug", _ => wiki.createPageDraftAsync({
        org_id: w.org_id, actor_person_id: w.dave, space_id, title: "Replacement", slug: first.page.slug}));

    const original = await wiki.pageAsync(w.org_id, w.carol, first.page.page_id);
    const next = await wiki.pageAsync(w.org_id, w.carol, second.page.page_id);
    _check("each new draft has its own page and version sequence", original.page.page_id != next.page.page_id &&
        next.version == 1 && next.latest_version_id == second.draft.wiki_page_version_id && next.page.owner_person_id == w.carol);
    _check("a second draft and a slug collision leave the original intact", original.page.title == first.page.title &&
        original.page.owner_person_id == w.carol && original.page.status == "draft" && original.sections[0].body == "Revised text");
    const versions = await dblayer.getQueryOrThrow(
        "SELECT wiki_page_version_id FROM wiki_page_version WHERE org_id=? AND page_id=? ORDER BY version", [w.org_id, first.page.page_id]);
    _check("both original versions survive unchanged", versions.length == 2 &&
        versions[0].wiki_page_version_id == first.draft.wiki_page_version_id && versions[1].wiki_page_version_id == revision.wiki_page_version_id);
}

async function _testFreshness(w) {
    LOG.console("\n freshness — reviewed, not edited\n");
    // Backdated rather than slept for — publish and this check can otherwise
    // land in the same wall-clock second, and the comparison needs real
    // separation, not a delay that merely makes it likely.
    await dblayer.runCmdOrThrow("UPDATE wiki_page SET last_reviewed_at=? WHERE org_id=? AND page_id=?",
        [_now() - 3600, w.org_id, w.publishedPage.page_id]);
    const before = (await wiki.pageAsync(w.org_id, w.carol, w.publishedPage.page_id)).page.last_reviewed_at;
    const beforeVersionCount = (await dblayer.getQueryOrThrow(
        "SELECT COUNT(*) AS c FROM wiki_page_version WHERE org_id=? AND page_id=?", [w.org_id, w.publishedPage.page_id]))[0].c;
    await wiki.markStillCorrectAsync({org_id: w.org_id, actor_person_id: w.carol, page_id: w.publishedPage.page_id});
    const after = await wiki.pageAsync(w.org_id, w.carol, w.publishedPage.page_id);
    const afterVersionCount = (await dblayer.getQueryOrThrow(
        "SELECT COUNT(*) AS c FROM wiki_page_version WHERE org_id=? AND page_id=?", [w.org_id, w.publishedPage.page_id]))[0].c;
    _check("marking still correct resets the review clock", after.page.last_reviewed_at > before, `${before} -> ${after.page.last_reviewed_at}`);
    _check("marking still correct creates no new version — the cheapest possible action", afterVersionCount == beforeVersionCount,
        `${beforeVersionCount} -> ${afterVersionCount}`);
    await _checkThrows("only the page owner can mark it still correct",
        _ => wiki.markStillCorrectAsync({org_id: w.org_id, actor_person_id: w.dave, page_id: w.publishedPage.page_id}));
}

async function _testPageReviewNotification(w) {
    LOG.console("\n page_past_review — lazy, read-time, owner-only, deduped\n");
    await dblayer.runCmdOrThrow("UPDATE wiki_page SET last_reviewed_at=? WHERE org_id=? AND page_id=?",
        [_now() - 200*86400, w.org_id, w.publishedPage.page_id]);

    await wiki.pageAsync(w.org_id, w.carol, w.publishedPage.page_id);
    const ownerNotif = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification WHERE org_id=? AND category='page_past_review' AND recipient_person_id=? AND object_ref=?",
        [w.org_id, w.carol, w.publishedPage.page_id]);
    _check("the owner opening an overdue published page raises page_past_review", ownerNotif.length == 1, JSON.stringify(ownerNotif));

    await wiki.pageAsync(w.org_id, w.dave, w.publishedPage.page_id);
    const nonOwnerNotif = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification WHERE org_id=? AND category='page_past_review' AND recipient_person_id=?",
        [w.org_id, w.dave]);
    _check("a non-owner reading the same page never raises it for themselves", nonOwnerNotif.length == 0);

    await wiki.pageAsync(w.org_id, w.carol, w.publishedPage.page_id);
    const secondRead = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification WHERE org_id=? AND category='page_past_review' AND recipient_person_id=? AND object_ref=?",
        [w.org_id, w.carol, w.publishedPage.page_id]);
    _check("reading it again within the dedup window does not raise a duplicate", secondRead.length == 1);
}

async function _testWatchers(w) {
    LOG.console("\n page watchers — completes comment_mention's wiki half\n");

    await wiki.addPageWatcherAsync({org_id: w.org_id, actor_person_id: w.dave, page_id: w.publishedPage.page_id});
    const withWatcher = await wiki.pageAsync(w.org_id, w.dave, w.publishedPage.page_id);
    _check("the actor sees their own watch state", withWatcher.watching === true);
    const asOwner = await wiki.pageAsync(w.org_id, w.carol, w.publishedPage.page_id);
    _check("someone who hasn't watched sees watching false", asOwner.watching === false);

    const published2 = await _publishSimple(w, w.publishedPage.page_id, w.carol, w.alice);
    _check("publishing the real new version succeeds", published2.version == 2, JSON.stringify(published2));

    const watcherNotif = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification WHERE org_id=? AND category='comment_mention' AND recipient_person_id=? AND object_ref=?",
        [w.org_id, w.dave, w.publishedPage.page_id]);
    _check("publishing a real change notifies the watcher", watcherNotif.length == 1, JSON.stringify(watcherNotif));
    const ownerNotif = await dblayer.getQueryOrThrow(
        "SELECT * FROM notification WHERE org_id=? AND category='comment_mention' AND recipient_person_id=?",
        [w.org_id, w.carol]);
    _check("the person who just published is never notified about their own change", ownerNotif.length == 0);

    await wiki.removePageWatcherAsync({org_id: w.org_id, actor_person_id: w.dave, page_id: w.publishedPage.page_id});
    const afterUnwatch = await wiki.pageAsync(w.org_id, w.dave, w.publishedPage.page_id);
    _check("unwatching clears the flag", afterUnwatch.watching === false);
}

async function _testVisibilityCeiling(w) {
    LOG.console("\n visibility — a page cannot exceed its space's ceiling\n");
    const space = await wiki.createSpaceAsync({org_id: w.org_id, actor_person_id: w.carol,
        name: "Client — Northwind", slug: `northwind-${w.stamp}`, default_visibility: "space"});
    const {page, draft} = await _draftPage(w, space.space_id, w.carol, "Northwind guide", "northwind-guide");
    await _checkThrows("a non-member cannot review a space-only draft", _ => wiki.requestReviewAsync({org_id: w.org_id,
        actor_person_id: w.carol, page_id: page.page_id, wiki_page_version_id: draft.wiki_page_version_id, reviewer_person_id: w.alice}));
    await _checkThrows("a page cannot be set more visible than its space's ceiling (space)",
        _ => wiki.changeVisibilityAsync({org_id: w.org_id, actor_person_id: w.carol, page_id: page.page_id, visibility: "org"}));
    const ok = await wiki.changeVisibilityAsync({org_id: w.org_id, actor_person_id: w.carol, page_id: page.page_id, visibility: "private"});
    _check("a page can be set below the ceiling", ok == "changed");

    // raise the space's page above the (about-to-be-lowered) ceiling, then lower the space and confirm the cascade
    await wiki.changeVisibilityAsync({org_id: w.org_id, actor_person_id: w.carol, page_id: page.page_id, visibility: "space"});
    const cascade = await wiki.changeSpaceVisibilityAsync({org_id: w.org_id, actor_person_id: w.carol,
        space_id: space.space_id, default_visibility: "private"});
    _check("lowering a space's ceiling demotes pages set above it, and names which ones",
        cascade.demoted_page_ids.includes(page.page_id), JSON.stringify(cascade.demoted_page_ids));
    const demoted = await wiki.pageAsync(w.org_id, w.carol, page.page_id);
    _check("the demoted page's own visibility now matches the new ceiling", demoted.page.visibility == "private");
}

async function _testPublicScan(w) {
    LOG.console("\n the pre-publish scan\n");
    const space = await wiki.createSpaceAsync({org_id: w.org_id, actor_person_id: w.carol,
        name: "Docs", slug: `docs-${w.stamp}`, default_visibility: "org", public_approver_person_id: w.carol});
    const {page: linkedPage} = await _draftPage(w, space.space_id, w.carol, "Internal reference", "internal-ref");
    await _publishSimple(w, linkedPage.page_id, w.carol, w.dave);

    const {page, draft} = await _draftPage(w, space.space_id, w.carol, "Public candidate", "public-candidate");
    await wiki.saveDraftVersionAsync({org_id: w.org_id, actor_person_id: w.carol, page_id: page.page_id,
        sections: [{heading: "Overview", body: "Clean body."}], linked_page_ids: [linkedPage.page_id], reason: "Add a link."});
    await _publishSimple(w, page.page_id, w.carol, w.dave);
    await _checkThrows("requesting public visibility blocks on a link to a non-public page",
        _ => wiki.requestPublicPublishAsync({org_id: w.org_id, actor_person_id: w.carol, page_id: page.page_id,
            slug: `pub-${w.stamp}-a`, reason: "Share with the client."}));

    const {page: filePage} = await _draftPage(w, space.space_id, w.carol, "Has a file", "has-a-file");
    await wiki.saveDraftVersionAsync({org_id: w.org_id, actor_person_id: w.carol, page_id: filePage.page_id,
        sections: [{heading: "Overview", body: "Clean body."}], embedded_file_refs: ["https://example.invalid/diagram.png"],
        reason: "Add a diagram."});
    await _publishSimple(w, filePage.page_id, w.carol, w.dave);
    await _checkThrows("requesting public visibility blocks on any embedded file reference — no G2 sharing state to check",
        _ => wiki.requestPublicPublishAsync({org_id: w.org_id, actor_person_id: w.carol, page_id: filePage.page_id,
            slug: `pub-${w.stamp}-b`, reason: "Share with the client."}));

    const {page: cleanPage} = await _draftPage(w, space.space_id, w.carol, "Clean page", "clean-page");
    await _publishSimple(w, cleanPage.page_id, w.carol, w.dave);
    const request = await wiki.requestPublicPublishAsync({org_id: w.org_id, actor_person_id: w.carol,
        page_id: cleanPage.page_id, slug: `pub-${w.stamp}-c`, reason: "Share with the client."});
    _check("a page with no non-public links and no file references clears the scan and creates a request",
        request.status == "pending" && JSON.parse(request.scan_result).clear, JSON.stringify(request));

    w.publicSpace = space; w.cleanPageRequest = request; w.cleanPage = cleanPage;
}

async function _publishSimple(w, page_id, actor, reviewer) {
    const draft = (await dblayer.getQueryOrThrow(
        "SELECT * FROM wiki_page_version WHERE org_id=? AND page_id=? ORDER BY version DESC LIMIT 1", [w.org_id, page_id]))[0];
    const review = await wiki.requestReviewAsync({org_id: w.org_id, actor_person_id: actor, page_id,
        wiki_page_version_id: draft.wiki_page_version_id, reviewer_person_id: reviewer});
    await wiki.approveReviewAsync({org_id: w.org_id, actor_person_id: reviewer, review_id: review.review_id});
    return await wiki.publishPageAsync({org_id: w.org_id, actor_person_id: actor, page_id,
        wiki_page_version_id: draft.wiki_page_version_id, review_cadence_months: 6});
}

async function _testPublicApproval(w) {
    LOG.console("\n public approval — capability AND named approver, both\n");
    await _checkThrows("hr with the capability but not this space's named approver is refused",
        _ => wiki.decidePublicRequestAsync({org_id: w.org_id, actor_person_id: w.erin,
            request_id: w.cleanPageRequest.request_id, decision: "approved", step_up_verified: true}));

    // a space whose named approver is an employee — holds no wiki.publish_public at all
    const orphanSpace = await wiki.createSpaceAsync({org_id: w.org_id, actor_person_id: w.carol,
        name: "Orphan-approver space", slug: `orphan-${w.stamp}`, default_visibility: "org",
        public_approver_person_id: w.alice});
    const {page: orphanPage} = await _draftPage(w, orphanSpace.space_id, w.carol, "Orphan page", "orphan-page");
    await _publishSimple(w, orphanPage.page_id, w.carol, w.dave);
    const orphanRequest = await wiki.requestPublicPublishAsync({org_id: w.org_id, actor_person_id: w.carol,
        page_id: orphanPage.page_id, slug: `pub-${w.stamp}-orphan`, reason: "Test."});
    await _checkThrows("the named approver without wiki.publish_public is refused",
        _ => wiki.decidePublicRequestAsync({org_id: w.org_id, actor_person_id: w.alice,
            request_id: orphanRequest.request_id, decision: "approved", step_up_verified: true}));

    const queue = await wiki.pendingPublicRequestsAsync(w.org_id, w.carol);
    _check("the approver's queue lists the pending request with page/space context",
        queue.requests.some(r => r.request_id == w.cleanPageRequest.request_id && r.is_approver),
        JSON.stringify(queue.requests.map(r => r.request_id)));

    const decided = await wiki.decidePublicRequestAsync({org_id: w.org_id, actor_person_id: w.carol,
        request_id: w.cleanPageRequest.request_id, decision: "approved", step_up_verified: true});
    _check("the named approver, holding the capability, approves successfully",
        decided.status == "approved" && decided.public_slug, JSON.stringify(decided));

    const publicRead = await wiki.publicPageBySlugAsync(w.org_id, decided.public_slug);
    _check("the page is readable at its public slug with no session", publicRead && !publicRead.unpublished, JSON.stringify(publicRead?.page?.status));

    await wiki.unpublishPublicAsync({org_id: w.org_id, actor_person_id: w.carol, page_id: w.cleanPage.page_id});
    const afterUnpublish = await wiki.publicPageBySlugAsync(w.org_id, decided.public_slug);
    _check("unpublishing keeps the slug resolving, stated as no longer published, never a 404",
        afterUnpublish && afterUnpublish.unpublished === true, JSON.stringify(afterUnpublish));
}

async function _testShareLinks(w) {
    LOG.console("\n shared links — reversible, expiring\n");
    const link = await wiki.createShareLinkAsync({org_id: w.org_id, actor_person_id: w.carol,
        page_id: w.publishedPage.page_id, recipient_name: "Client contact", expires_in_days: 14});
    const read = await wiki.readViaShareLinkAsync(link.token);
    _check("a live share link reads the page with no session", read.page.page_id == w.publishedPage.page_id);

    await dblayer.runCmdOrThrow("UPDATE wiki_share_link SET expires_at=? WHERE share_link_id=?",
        [_now() - 10, link.share_link_id]);
    await _checkThrows("an expired share link refuses", _ => wiki.readViaShareLinkAsync(link.token));

    const link2 = await wiki.createShareLinkAsync({org_id: w.org_id, actor_person_id: w.carol,
        page_id: w.publishedPage.page_id, recipient_name: "Another contact", expires_in_days: 14});
    await wiki.revokeShareLinkAsync(w.org_id, w.carol, link2.share_link_id);
    await _checkThrows("a revoked share link refuses immediately", _ => wiki.readViaShareLinkAsync(link2.token));
}

async function _testLeavePolicyRendering(w) {
    LOG.console("\n N5 — the leave policy page renders live, never a copy\n");
    await leave.publishPolicyAsync({org_id: w.org_id, actor_person_id: w.carol, effective_from: "2026-01-01",
        step_up_verified: true, policy: {scope: {jurisdiction: "IN"},
            leave_types: [{code: "EL", label: "Earned Leave — v1 label", quantum: {annual_days: 18}, approval_route: ["manager"]}]}});

    const page = await wiki.createPageDraftAsync({org_id: w.org_id, actor_person_id: w.carol,
        space_id: w.publishedSpace.space_id, title: "Leave policy — India", slug: `leave-policy-${w.stamp}`});
    await dblayer.runCmdOrThrow("UPDATE wiki_page SET source_type='leave_policy', source_ref='IN' WHERE page_id=?", [page.page_id]);
    const versionCountBefore = (await dblayer.getQueryOrThrow(
        "SELECT COUNT(*) AS c FROM wiki_page_version WHERE org_id=? AND page_id=?", [w.org_id, page.page_id]))[0].c;

    const read1 = await wiki.pageAsync(w.org_id, w.carol, page.page_id);
    _check("the rendered page reflects the published policy's current label",
        JSON.stringify(read1.sections).includes("v1 label"), JSON.stringify(read1.sections));

    await leave.publishPolicyAsync({org_id: w.org_id, actor_person_id: w.carol, effective_from: "2026-02-01",
        step_up_verified: true, policy: {scope: {jurisdiction: "IN"},
            leave_types: [{code: "EL", label: "Earned Leave — v2 label", quantum: {annual_days: 20}, approval_route: ["manager"]}]}});
    const read2 = await wiki.pageAsync(w.org_id, w.carol, page.page_id);
    _check("re-reading after the policy republishes shows the new label with no wiki edit at all",
        JSON.stringify(read2.sections).includes("v2 label") && !JSON.stringify(read2.sections).includes("v1 label"),
        JSON.stringify(read2.sections));
    const versionCountAfter = (await dblayer.getQueryOrThrow(
        "SELECT COUNT(*) AS c FROM wiki_page_version WHERE org_id=? AND page_id=?", [w.org_id, page.page_id]))[0].c;
    _check("no wiki_page_version was ever written for a source-rendered page",
        versionCountBefore == 0 && versionCountAfter == 0, `${versionCountBefore} -> ${versionCountAfter}`);
}

async function _testCapabilityRefusals(w) {
    LOG.console("\n capability refusals\n");
    // wiki.write is granted to every built-in role in this app, so there is no
    // "cannot write at all" role to test against — guest is the one role with
    // neither wiki.read nor wiki.write.
    await _checkThrows("a guest cannot read the wiki", _ => wiki.pageAsync(w.org_id, w.guest, w.publishedPage.page_id));
    await _checkThrows("a guest cannot create a page",
        _ => wiki.createPageDraftAsync({org_id: w.org_id, actor_person_id: w.guest, space_id: w.publishedSpace.space_id,
            title: "Should fail", slug: "should-fail"}));
    await _checkThrows("an employee cannot read the standing review report",
        _ => wiki.standingReviewReportAsync(w.org_id, w.alice));
    await _checkThrows("an employee cannot read the public-request queue",
        _ => wiki.pendingPublicRequestsAsync(w.org_id, w.alice));
    const report = await wiki.standingReviewReportAsync(w.org_id, w.carol);
    _check("hr can read the standing review report", Number.isInteger(report.public_pages));
}

async function _buildWorld() {
    const stamp = Date.now();
    const org = await spine.createOrgAsync({name: `Wiki test ${stamp}`, home_jurisdiction: "IN"});
    const roleOf = {alice: "employee", carol: "hr", erin: "hr", dave: "admin", guest: "guest"};
    const people = {};
    for (const who of Object.keys(roleOf))
        people[who] = await spine.createPersonAsync({display_name: who, email: `${who}.${stamp}@example.invalid`});
    for (const who of Object.keys(people)) await spine.recordEmploymentAsync({org_id: org.org_id,
        person_id: people[who].person_id, status: "active", jurisdiction: "IN", contract_type: "employee",
        valid_from: "2026-01-01", source: "manual"});

    await permissions.ensureBuiltinRolesAsync(org.org_id);
    const from = {granted_by: "system", valid_from: "2026-01-01"};
    for (const [who, role] of Object.entries(roleOf)) await permissions.assignRoleAsync(org.org_id, people[who].person_id, role, from);

    return {org_id: org.org_id, stamp, ...Object.fromEntries(Object.entries(people).map(([name, person]) => [name, person.person_id]))};
}

async function _cleanup(w) {
    if (!w?.org_id) return;
    for (const table of ["wiki_creation", "wiki_acknowledgement", "wiki_page_watcher", "wiki_page_task_link", "wiki_share_link", "wiki_public_request",
        "wiki_review", "wiki_page_version", "wiki_page_pointer", "wiki_page", "wiki_space_member", "wiki_space",
        "leave_policy_version", "leave_policy_pointer", "audit_event", "notification"])
        await dblayer.runCmdBestEffortAsync(`DELETE FROM ${table} WHERE org_id=?`, [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM role_capability WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM role WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM capability_grant WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM employment WHERE org_id=?", [w.org_id]);
    await dblayer.runCmdBestEffortAsync("DELETE FROM org WHERE org_id=?", [w.org_id]);
    for (const who of ["alice", "carol", "erin", "dave", "guest"])
        if (w[who]) await dblayer.runCmdBestEffortAsync("DELETE FROM person WHERE person_id=?", [w[who]]);
}
