# Task management rollout

Use **Tasks → Projects** to create an optional project and add eligible members. Use the task drawer to link existing work after reviewing who will retain access. Use **People & import → Task handover** to open an owner's unfinished work, then reassign each task in its drawer. The reporter and assignment history stay with the task.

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
| Watch, comment and read task time notes | Task reader | Watching or mentioning a person grants no access. Recheck alerts after removing access. Review whether note visibility should be narrower before rollout. |

The current employment record allows active, probation and notice. A lead or HR role alone gives no extra task visibility. Workload keeps its existing administrator and team scopes. Personal commitments still contribute to capacity. Managed task detail and estimates use the reader's task access.

Inactivate a project to stop new work and preserve history. Finish or transfer open assignments before ending a membership. Inactive projects still allow transfers for existing work. Manual time records and private timer labels remain independent of task permissions. Shared timesheet projections keep hours while masking restricted managed links. Independently authored text can still contain a reference.

## Migration rehearsal

1. Stop writers and take a consistent SQLite backup using the backup API or an equivalent snapshot that includes committed WAL changes. Test restore on a separate database. Capture task IDs, public references, labels, time totals and existing links per organization.
2. Start the upgraded app on that copy and let the migration runner apply `062_task_references.sql` and `063_task_projects.sql`. Compare the captured values and run the read-only checks below. The integrity result should be `ok`. Investigate foreign key errors and any missing reservations before enabling writes.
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
- Confirm the authoritative employment source with the identity owner. Exercise suspension and restoration for both imports and provider assertions. Retry a previously issued session and verify revocation at the provider and app. Check grants before restoring access. The local task checks do not revoke provider sessions.
- Private file uploads remain disabled pending storage, scanning, quarantine, retention, export and deletion rules. Optional boards, saved views and a public integration contract remain separate decisions.
