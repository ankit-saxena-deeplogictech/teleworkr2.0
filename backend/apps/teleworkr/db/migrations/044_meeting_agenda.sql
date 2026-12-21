-- Existing Calendar events may have no agenda.
ALTER TABLE meeting ADD COLUMN agenda TEXT;
