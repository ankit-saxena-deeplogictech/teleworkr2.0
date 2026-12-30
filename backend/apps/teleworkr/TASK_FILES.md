# Private task files

Open a task in Tasks or Calendar. Choose **Attach file**, select a supported file and wait for the file row and activity entry. **Download** obtains a short-lived authorization, then retrieves the bytes through the same authenticated API. **Remove** requires confirmation and removes the attachment for everyone with access to the task.

## Storage and scanning

| Setting | Behavior |
| --- | --- |
| Development with no scanner | UTF-8 plain text notes with a single `.txt` extension. Reject empty notes, binary control characters, active markup and suspicious file signatures. This path validates text locally without an antivirus verdict. |
| Production | `NODE_ENV=production` or `TELEWORKR_REQUIRE_CLAMD=1` requires the local scanner for every file, including text. Missing, invalid or more than 72-hour-old active definitions block uploads. See [production setup and checks](ops/PRODUCTION.md). |
| With a scanner | Add PDF, PNG, JPG and JPEG. The server checks filename and format signatures, then submits **every** upload, including text, to the configured scanner. Format checks do not parse every field in complex documents. |
| Filename | Up to 128 characters including a single extension. Begin with a letter or number. Use letters, numbers, combining marks, spaces, parentheses, underscores or hyphens in the base name. |
| Size and volume | 2 MiB per file, 20 files per task and 100 MiB of original file bytes per organization. Allow for encoding, backups and database overhead when planning disk capacity. |
| Private storage | Migration 067 adds `task_file` in the backend database. Each filename and its contents are encrypted separately using AES-256-GCM. The ID, task, organization, uploader, size, type, time and verification method are associated with the encrypted record. |

Set `TELEWORKR_CLAMD_SOCKET` to the absolute path of a trusted local ClamAV daemon socket accessible to the backend service account. The equivalent server configuration is `task_files.clamd_socket`. Set the stream size limit to cover the maximum file size, keep definitions current and test the daemon under the backend account. Check the [ClamAV protocol reference](https://docs.clamav.net/manual/Usage/ClamdProtocol.html) and [OWASP file upload guidance](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html) when reviewing the deployment.

The application keeps unverified bytes in memory. ClamAV can use private scratch space during inspection. A scanner rejection, timeout, disconnect or unrecognized response prevents insertion. Only a complete clean result can pass a configured scanner. An outage never falls back to the text-only policy. There is no persistent quarantine directory or public file path. Bad submissions leave no file or task activity.

Use HTTPS, disable framework response debug logging, and exclude request and response bodies from proxy logs. Limit request sizes and rates at the proxy. The service receives JSON with base64 data. Allow up to 3 MiB of uncompressed request body for a 2 MiB file and reject unexpected compression at the edge. Review all workers together so they apply the same scanner policy.

## Key management

Provision `TELEWORKR_TASK_FILE_KEY` as an independent, randomly generated 32-byte secret encoded as 64 hexadecimal characters on all workers. Use the deployment secret store. Multi-host database configurations require this setting. Never commit or log the key.

For a local database with no configured key, the first upload creates a binary key in `backend/apps/teleworkr/db/sqlite/task-files.key` with mode 0600. This file is ignored by Git. Back it up securely apart from the database. For a restore, provision the original key before starting the service. The app refuses to generate a replacement when files already exist. Changing keys without re-encryption makes existing attachments unreadable.

## Access, retention and recovery

- The authenticated POST endpoint `/apps/teleworkr/taskfiles` serves list, upload, authorize, download and remove operations. A download ticket expires after 60 seconds and is bound to the record, person and session. Another session cannot reuse it. The server checks current task access on retrieval and after scanning. An already downloaded copy cannot be recalled.
- File history records the actor, time, action, file ID, type and byte count. It omits content and original filenames. Removing someone else's file requires both edit and delete grants and a separate audit entry.
- Files follow the task lifetime. An authorized deletion removes file rows and task relations in one transaction. A failed write rolls back the operation. There is no detached blob to clean up. A file contributed by another person prevents a shared task being treated as a private draft during erasure.
- **Data governance → Legal holds** accepts `task_file` for an uploader, `task` for the uploader, creator or assignee, or a blank entity for a person-wide hold. Deletion is blocked while a relevant hold remains. Account erasure hides held files and removes other uploads. Releasing the last applicable hold completes deferred file erasure. Database backups remain subject to the deployment's retention controls.
- A personal export includes the subject's own readable files as base64. An authorized third-party export requires both people to retain task access. Protect the resulting JSON as private content.

## Staging checks

1. Run the `taskfiles`, `data`, `disclosure` and `sessionbinding` test selectors against a disposable database. The `taskfiles` selector simulates daemon responses. Run `tests/run-clamd.cjs` for the real daemon with an isolated harmless test signature. The [production checks](ops/PRODUCTION.md) also exercise downloads and session revocation over HTTPS with a real scanner.
2. With the real scanner, upload an approved clean sample of each allowed type. Compare bytes after downloading, then test rejection and a scanner outage with approved test data. Check that neither case creates an attachment or activity.
3. Remove membership, revoke a session and retry previously authorized downloads. Check that a legal hold prevents both removal and task deletion. Release the hold and verify deferred erasure.
4. Restore a database backup with its original key in isolation and verify the recovered files. Check for orphan rows with the following query. Expect an empty result.

```sql
SELECT f.file_id FROM task_file f
LEFT JOIN task t ON t.org_id = f.org_id AND t.task_id = f.task_id
WHERE t.task_id IS NULL;
```
