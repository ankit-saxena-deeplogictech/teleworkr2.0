-- Private, replaceable learner answers. Keep them out of the immutable
-- progress ledger, timesheets, exports and manager tracking.
CREATE TABLE course_draft (
    org_id varchar not null,
    person_id varchar not null,
    course_version_id varchar not null,
    module_id varchar not null,
    answers varchar not null,
    updated_at integer not null,
    PRIMARY KEY (org_id, person_id, course_version_id, module_id),
    FOREIGN KEY (course_version_id) REFERENCES course_version(course_version_id),
    FOREIGN KEY (person_id) REFERENCES person(person_id)
);
