-- E5. Office inventory and reservations are optional. Existing declarations
-- remain valid even if an organisation never configures an office.
CREATE TABLE office_config (
    org_id varchar not null primary key,
    name varchar not null,
    timezone varchar not null,
    release_time varchar,
    FOREIGN KEY (org_id) REFERENCES org(org_id) ON DELETE CASCADE
);

CREATE TABLE office_desk (
    org_id varchar not null,
    desk_id varchar not null,
    label varchar not null,
    facilities varchar not null,
    active integer not null default 1,
    PRIMARY KEY (org_id, desk_id),
    UNIQUE (org_id, label),
    FOREIGN KEY (org_id) REFERENCES office_config(org_id) ON DELETE CASCADE
);

-- A released desk can be taken again while its previous holder still sees
-- the release notice. Neither a person nor an active desk can be double-booked.
CREATE TABLE office_booking (
    org_id varchar not null,
    person_id varchar not null,
    status_date varchar not null,
    desk_id varchar not null,
    status varchar not null CHECK (status IN ('reserved','checked_in','released')),
    updated_at integer not null,
    PRIMARY KEY (org_id, person_id, status_date),
    FOREIGN KEY (org_id, desk_id) REFERENCES office_desk(org_id, desk_id) ON DELETE CASCADE,
    FOREIGN KEY (person_id) REFERENCES person(person_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX idx_office_booking_active ON office_booking(org_id, status_date, desk_id)
    WHERE status <> 'released';
