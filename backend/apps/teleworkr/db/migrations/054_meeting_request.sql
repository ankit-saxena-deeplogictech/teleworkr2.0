-- A retry is specific to the signed-in organizer and workspace. Existing
-- Calendar and interview rows have NULL keys and can still be inserted.
ALTER TABLE meeting ADD COLUMN client_request_id varchar;
CREATE UNIQUE INDEX idx_meeting_request ON meeting(org_id, owner_person_id, client_request_id);
