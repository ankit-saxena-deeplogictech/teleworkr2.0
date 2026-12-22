-- Optional local weekday and time limits, independent of free-text notes.
ALTER TABLE candidate ADD COLUMN availability_hours varchar;
