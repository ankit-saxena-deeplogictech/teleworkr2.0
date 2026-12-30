-- 062_digital_gratitude.sql — Digital Gratitude submissions and publication windows.

CREATE TABLE gratitude_publication_window (
    window_id varchar PRIMARY KEY NOT NULL,
    org_id varchar NOT NULL REFERENCES org(org_id),
    title varchar,
    status varchar NOT NULL CHECK(status IN ('open','closed')),
    opened_at integer NOT NULL,
    opened_by varchar NOT NULL,
    closed_at integer,
    closed_by varchar,
    notes varchar
);
CREATE UNIQUE INDEX idx_gratitude_open_window ON gratitude_publication_window(org_id) WHERE status='open';
CREATE INDEX idx_gratitude_window_org ON gratitude_publication_window(org_id, opened_at DESC);

-- Option B anonymity: sender_person_id is retained in the DB for audit/rules only
-- and never returned on public board or HR review APIs when is_anonymous=1.
CREATE TABLE gratitude_submission (
    submission_id varchar PRIMARY KEY NOT NULL,
    org_id varchar NOT NULL REFERENCES org(org_id),
    recipient_person_id varchar NOT NULL REFERENCES person(person_id),
    sender_person_id varchar NOT NULL REFERENCES person(person_id),
    is_anonymous integer NOT NULL DEFAULT 0 CHECK(is_anonymous IN (0,1)),
    description varchar NOT NULL,
    status varchar NOT NULL CHECK(status IN ('submitted','approved','rejected','held','published')),
    submitted_at integer NOT NULL,
    reviewed_at integer,
    reviewed_by varchar,
    review_note varchar,
    published_at integer,
    published_by varchar,
    publication_window_id varchar REFERENCES gratitude_publication_window(window_id)
);
CREATE INDEX idx_gratitude_public ON gratitude_submission(org_id, status, published_at DESC);
CREATE INDEX idx_gratitude_queue ON gratitude_submission(org_id, status, submitted_at DESC);

-- Existing organisations keep their original role bundles.
INSERT OR IGNORE INTO role_capability
    (role_capability_id, org_id, role_id, capability, scope_type, effect, created_at)
SELECT lower(hex(randomblob(16))), org_id, role_id, 'gratitude.manage', 'org', 'allow', strftime('%s','now')
FROM role WHERE is_builtin=1 AND name IN ('hr','admin');

-- assignRoleAsync materialises grants at assignment time. Copy active built-in
-- hr and admin org grant periods without backdating or reviving overrides.
INSERT INTO capability_grant
    (grant_id, org_id, person_id, capability, scope_type, effect, granted_by, valid_from, valid_to, source_role)
SELECT lower(hex(randomblob(16))), g.org_id, g.person_id, 'gratitude.manage', 'org', 'allow', 'system',
       MAX(g.valid_from, date('now')), g.valid_to, g.source_role
FROM capability_grant g
JOIN role r ON r.org_id=g.org_id AND r.name=g.source_role AND r.is_builtin=1
JOIN role_capability rc ON rc.role_id=r.role_id AND rc.capability='gratitude.manage'
    AND rc.scope_type='org' AND rc.effect='allow'
WHERE ((g.source_role='hr' AND g.capability='survey.publish')
       OR (g.source_role='admin' AND g.capability='capability.grant'))
    AND g.scope_type='org'
    AND g.effect='allow' AND g.revoked_at IS NULL AND (g.valid_to IS NULL OR g.valid_to > date('now'))
    AND NOT EXISTS (
        SELECT 1 FROM capability_grant prior
        WHERE prior.org_id=g.org_id AND prior.person_id=g.person_id
          AND prior.capability='gratitude.manage' AND prior.scope_type='org'
          AND (prior.source_role=g.source_role
               OR (prior.effect='allow' AND prior.revoked_at IS NOT NULL)
               OR (prior.effect='deny' AND prior.revoked_at IS NULL AND (prior.valid_to IS NULL OR prior.valid_to > date('now'))))
    )
GROUP BY g.org_id, g.person_id, g.source_role, MAX(g.valid_from, date('now')), g.valid_to;
