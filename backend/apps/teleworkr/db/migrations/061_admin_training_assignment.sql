-- Existing organisations keep their original role bundles.
INSERT OR IGNORE INTO role_capability
    (role_capability_id, org_id, role_id, capability, scope_type, effect, created_at)
SELECT lower(hex(randomblob(16))), org_id, role_id, 'training.assign', 'org', 'allow', strftime('%s','now')
FROM role WHERE is_builtin=1 AND name='admin';

-- assignRoleAsync materialises grants at assignment time. Copy only the built-in
-- admin's org grant period, without backdating the new right or reviving overrides.
INSERT INTO capability_grant
    (grant_id, org_id, person_id, capability, scope_type, effect, granted_by, valid_from, valid_to, source_role)
SELECT lower(hex(randomblob(16))), g.org_id, g.person_id, 'training.assign', 'org', 'allow', 'system',
       MAX(g.valid_from, date('now')), g.valid_to, 'admin'
FROM capability_grant g
JOIN role r ON r.org_id=g.org_id AND r.name=g.source_role AND r.is_builtin=1
JOIN role_capability rc ON rc.role_id=r.role_id AND rc.capability='training.assign'
    AND rc.scope_type='org' AND rc.effect='allow'
WHERE g.source_role='admin' AND g.capability='capability.grant' AND g.scope_type='org'
    AND g.effect='allow' AND g.revoked_at IS NULL AND (g.valid_to IS NULL OR g.valid_to > date('now'))
    AND NOT EXISTS (
        SELECT 1 FROM capability_grant prior
        WHERE prior.org_id=g.org_id AND prior.person_id=g.person_id
          AND prior.capability='training.assign' AND prior.scope_type='org'
          AND (prior.source_role='admin' OR (prior.effect='allow' AND prior.revoked_at IS NOT NULL)
               OR (prior.effect='deny' AND prior.revoked_at IS NULL AND (prior.valid_to IS NULL OR prior.valid_to > date('now'))))
    )
GROUP BY g.org_id, g.person_id, MAX(g.valid_from, date('now')), g.valid_to;
