# Task API v1

The first consumer is Teleworkr's **Tasks → New task** form. A connection can drop after the server saves a task but before the drawer opens. The form retries the same submission once with the same key. A manual resubmission of unchanged fields in that open form keeps the key. A fresh form or page load starts a new submission.

Send JSON to `POST /apps/teleworkr/v1/tasks`. Use the deployment's API key in `x-api-key` or `org_monkshu_apikey` and a current Teleworkr access token in `Authorization: Bearer …`. Both `id` and `org` must match the signed claims. Use the same signed-in person's session for each request. Never put keys, tokens or task content in the URL. There is no service-account override.

## Create one task

```json
{
  "op": "create",
  "id": "owner@example.invalid",
  "org": "example",
  "idempotency_key": "3df735c7-5315-44ea-aa5a-df064dd7f454",
  "task": {
    "title": "Review draft",
    "description": "Check the figures",
    "priority": "high",
    "due_date": "2027-02-09"
  }
}
```

Only `title` is required within `task`. The server trims the title. Optional fields are `description`, `priority` (`low`, `medium`, `high`, `urgent`), `due_date` (calendar date), `project_id` and `assignee_person_id`. Defaults are To do, Normal (`medium`), no deadline, no project and the signed-in owner. Each creation requires `task.read` and `task.create`. Assigning a teammate also requires `task.assign`. The normal task service checks project access, active status, membership and assignee eligibility.

```json
{"result":true,"task":{"task_ref":"TASK-27"},"replayed":false}
```

Choose a fresh random key per intended task. Keys allow 1–128 ASCII letters, digits, underscores or hyphens. For an import, retain the key with the source row until its outcome is known. Retry with the same fields and key after a timeout or transient failure. Use bounded retries and backoff. Never change the key to bypass an unknown outcome.

The receipt belongs to the organization and signed-in person. It stores hashes of the key and normalized creation fields plus the internal task ID. The receipt commits in the task transaction. Replays recheck current permissions and return the original reference with `replayed: true`. They never repeat assignment, notification or history. Edits are preserved. Deleting a task retains its receipt to prevent resurrection.

## List visible task summaries

```json
{
  "op": "list",
  "id": "owner@example.invalid",
  "org": "example",
  "page": 1,
  "page_size": 50,
  "filters": {"view":"assigned","status":"to_do","q":"Review"}
}
```

All filters are optional. Combine `view` (`assigned` or `created`), `project_id`, `status` (`to_do`, `in_progress`, `blocked`, `in_review` or `done`) and `q` (up to 200 characters, reference, title or description). Omitting `view` selects all currently readable tasks. Unknown fields are rejected.

```json
{
  "result": true,
  "page": 1,
  "page_size": 50,
  "total": 1,
  "next_page": null,
  "rows": [
    {"task_ref":"TASK-27","title":"Review draft","status":"to_do","priority":"high","due_date":"2027-02-09","project_id":null}
  ]
}
```

Pages start at 1 and default to 50 rows, with a maximum of 200. Request `next_page` with the same filters until it is null. Creation time and numeric reference order give deterministic paging for a fixed set. An exact reference match comes first. Counts and visibility refresh on every page. Restart the scan after access or dataset changes.

## Handling failures

A transport authorization refusal (HTTP 401 or 403) requires a fresh session or corrected credentials. A successful HTTP response can still carry `result: false`. Inspect `code`, `retryable` and the human-readable `reason`. Only `unavailable` is retryable. Stop on `invalid_request`, `forbidden`, `idempotency_conflict` (a different payload already used that key) or `not_found` (the original task was deleted).

Run the `tasksv1` backend test selector and `node --test frontend/tests/taskcreate.test.mjs` in a disposable test environment. Verify a dropped first response results in one task, one assignment and one event. Existing task clients can keep using the unversioned API. Its create operation does not provide the v1 retry guarantee.
