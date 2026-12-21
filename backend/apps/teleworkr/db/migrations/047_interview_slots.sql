-- Candidate choices are invitations, not reservations. Only acceptance books
-- the panel, after a second availability check on the booking transaction.
ALTER TABLE panel_assignment ADD COLUMN meeting_id varchar;
ALTER TABLE panel_assignment ADD COLUMN meeting_url varchar;
ALTER TABLE panel_assignment ADD COLUMN calendar_sequence integer NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX idx_panel_meeting ON panel_assignment(org_id,meeting_id) WHERE meeting_id IS NOT NULL;

CREATE TABLE interview_slot_offer (
    offer_id varchar NOT NULL PRIMARY KEY,
    org_id varchar NOT NULL REFERENCES org(org_id),
    application_id varchar NOT NULL REFERENCES application(application_id),
    round_id varchar NOT NULL,
    round_title varchar NOT NULL,
    interviewer_person_ids varchar NOT NULL,
    timezone_base varchar NOT NULL,
    slots varchar NOT NULL,
    meeting_url varchar NOT NULL,
    created_by varchar NOT NULL,
    created_at integer NOT NULL,
    status varchar NOT NULL CHECK(status IN ('open','accepted','withdrawn')),
    panel_assignment_id varchar
);
CREATE UNIQUE INDEX idx_open_interview_offer ON interview_slot_offer(org_id,application_id,round_id) WHERE status='open';
CREATE INDEX idx_interview_offers ON interview_slot_offer(org_id,application_id);
