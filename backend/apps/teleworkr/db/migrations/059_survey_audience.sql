-- Anonymous runs have no invitation rows. Retain only the audience size at
-- publication. Older runs have no reliable denominator and remain NULL.
ALTER TABLE survey_version ADD COLUMN audience_count integer;
