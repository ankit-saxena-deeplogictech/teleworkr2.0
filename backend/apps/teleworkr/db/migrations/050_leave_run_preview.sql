-- A short-lived confirmation ties execution to the exact impact the operator saw.
-- Store only the digest. Employee and balance details remain in the original tables.
CREATE TABLE leave_run_preview (
    preview_id varchar PRIMARY KEY,
    org_id varchar NOT NULL,
    operator_person_id varchar NOT NULL,
    digest varchar NOT NULL,
    expires_at integer NOT NULL
);
CREATE INDEX idx_leave_run_preview_expiry ON leave_run_preview(expires_at);
CREATE INDEX idx_leave_run_period ON leave_run(org_id, kind, period, status);
