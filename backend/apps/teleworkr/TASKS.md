# Task management rollout

Use **Tasks → Projects** to create an optional project and add eligible members. Use the task drawer to link existing work after reviewing who will retain access. Use **People & import → Task handover** to open an owner's unfinished work, then reassign each task in its drawer. The reporter and assignment history stay with the task.

### Finding and moving work

- **Saved views** keeps up to 50 named queries per person and organization. Save the applied filters and sort order. Reopening starts on page one with fresh permissions. Losing access to a project leaves the filter in effect, so it cannot expand into other projects.
- **Board** groups the current page into the same five statuses as List. Use **Move to…** or drag a card. Moving to Blocked opens the reason form. Review active blockers in the drawer before resuming work. Lane counts describe this page only.
- **Files** in the task drawer lists the original name, verified type, size, uploader, time and availability. Review the [private file setup](TASK_FILES.md) before uploading production data.
- **Identity → Account access** lets administrators revoke sessions, suspend an account or restore one after reviewing grants. Follow the [provider setup and verification steps](IDENTITY_REVOCATION.md).
- **New task** uses the [versioned task API](TASK_API_V1.md) for retry-safe creation. Keep the form open to retry an unchanged request after a lost response.

## Access decisions to review before rollout

These are the implemented defaults for TM-004. Product and security approval is still pending. Test each role against an isolated copy of the organization's grants, including expired grants, explicit denies and a second organization.

| Action | Who can do it | Check |
| --- | --- | --- |
| Read a task | Current employee with `task.read` who created it or is assigned to it, or an organization administrator with task access | For a managed project, require current membership unless the reader is an administrator. Reject archived tasks and applicable project denies, including for admins. |
| Browse projects | Current member with task access or administrator | Show counts only for readable tasks. Test two members who own different tasks. |
| Manage projects, members and existing task links | Administrator with an effective organization grant of `capability.grant` and task access | Moving an existing task also requires `task.edit`. An explicit deny overrides the grant. |
| Create, edit or delete | Reader with the corresponding `task.create`, `task.edit` or `task.delete` grant | Require a reason and access to both tasks for a block. Resolve outgoing blocks before deletion. |
| Assign or transfer | Reader with `task.assign` | Assigning to someone else at creation also requires create. Test transfer with create denied. Recipients need current task access and membership in the destination project, including admin recipients. |
| Review open assignments in People | Administrator with `people.import`, `task.read` and `task.assign` | Compare each count with the assignee's filtered unfinished list. Include suspended owners. |
| Read files | Current task reader | A 60-second download authorization also requires the same signed session and a fresh access check. |
| Add or remove files | Task editor | Editors can remove their own uploads. Removing someone else's file also requires `task.delete` and creates an audit record. Holds override removal. |
| Watch, comment and read task time notes | Task reader | Watching or mentioning a person grants no access. Recheck alerts after removing access. Review whether note visibility should be narrower before rollout. |

The current employment record allows active, probation and notice. A lead or HR role alone gives no extra task visibility. Workload keeps its existing administrator and team scopes. Personal commitments still contribute to capacity. Managed task detail and estimates use the reader's task access.

Inactivate a project to stop new work and preserve history. Finish or transfer open assignments before ending a membership. Inactive projects still allow transfers for existing work. Manual time records and private timer labels remain independent of task permissions. Shared timesheet projections keep hours while masking restricted managed links. Independently authored text can still contain a reference.

## Migration rehearsal

1. Stop writers and take a consistent SQLite backup using the backup API or an equivalent snapshot that includes committed WAL changes. Test restore on a separate database. Capture task IDs, public references, labels, time totals and existing links per organization.
2. Start the upgraded app on that copy and let the migration runner apply migrations 062 through 067 in order. These cover task references, projects, revocation records, saved queries, create receipts and attachments. Compare the captured values and run the read-only checks below. The integrity result should be `ok`. Investigate foreign key errors and any missing reservations before enabling writes.
3. Review each potential collision against original ledger and audit evidence. A flagged reference does not establish ownership of a time entry. The migration leaves references and historical hours in place. Never automatically reassign a disputed entry.
4. Review spelling variants and blank labels with each project owner. Create approved projects and memberships explicitly. Linking a task preserves its old label. Matching names alone never create a link or grant access.
5. Rehearse deletion and concurrent creation. Log 20 minutes on the highest task, delete it, then create two replacements. Verify distinct new references, zero inherited minutes and an intact original ledger entry. Repeat after restarting the app.

```sql
PRAGMA integrity_check;
PRAGMA foreign_key_check;
SELECT * FROM task_ref_review ORDER BY org_id, task_ref;
SELECT * FROM task_project_review ORDER BY org_id, candidate;
SELECT t.org_id, t.task_ref, t.task_id
FROM task t LEFT JOIN task_ref_reservation r
  ON r.org_id = t.org_id AND r.task_id = t.task_id
 AND t.task_ref = 'TASK-' || r.number
WHERE r.number IS NULL;
```

Keep old writers offline. They can reuse deleted numbers or bypass managed access. If the rehearsal fails, discard the rehearsal copy. If a live rollout fails, pause writes and retain the latest database and reservations. Reconcile any writes since the backup before a restore. Never truncate reservations to restart numbering.

## Release checks

- Compare Day against Tasks on the same date. Include six recent completions, one open assignment, a watched task, a blocked task and a task in review. Verify the 50 and 5 row pages on a fixed set of 55 tasks.
- Test membership removal across Tasks, Find, Day, Calendar, workload, notifications, shared links and exports. Use an old deep link and check direct API responses.
- Plan a coordinated sign-in refresh. Tokens issued before signed session binding will be refused. Verify suspension and restoration for imported and provider-provisioned users. Test the live upstream session independently from Teleworkr.
- Verify allowed and rejected files, revoked tickets, holds and key recovery. Confirm your malware scanner and storage controls in staging.
- Compare board and drawer history, repeat a saved query after losing membership and retry creation after a lost response. Check the workload report against independent totals at 199, 200 and 201 tasks including split time entries. The automated tests cover these boundaries.
