-- 063_gratitude_window_dates.sql — Add start/end date bounds to gratitude
-- windows and link submissions to the window under which they were submitted.

ALTER TABLE gratitude_publication_window ADD COLUMN starts_on varchar;
ALTER TABLE gratitude_publication_window ADD COLUMN ends_on varchar;

ALTER TABLE gratitude_submission ADD COLUMN submission_window_id varchar REFERENCES gratitude_publication_window(window_id);
CREATE INDEX IF NOT EXISTS idx_gratitude_sub_window ON gratitude_submission(org_id, submission_window_id);
