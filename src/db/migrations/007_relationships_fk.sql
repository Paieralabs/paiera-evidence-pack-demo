-- Migration 006: Add FK constraints on relationships.person1_id / person2_id
--
-- SQLite cannot ALTER TABLE to add REFERENCES — requires table rebuild.
-- Policy: ON DELETE CASCADE — if an entity is deleted, its relationships
-- are automatically cleaned up by the DB engine. This matches the existing
-- application-level cleanup in dal.deleteEntity() and provides a safety net.
--
-- Pre-condition: The owner profile's ID (entity_*_owner) is used in
-- relationships but lives in `profiles`, not `entities`. We must backfill
-- the owner into entities before applying FK constraints, otherwise
-- legitimate owner relationships would be deleted as orphans.
--
-- Step 0: Backfill owner profile into entities (if not already present)
-- Step 1: Delete orphan relationships (person1_id or person2_id not in entities)
-- Step 2: Rebuild table with FK constraints
-- Step 3: Recreate all indexes

-- ── Step 0: Backfill owner profile as a PERSON entity ──
-- The owner's profile.id has entity_* format and is used in relationships.
-- Insert into entities if not already there, so FK constraints are satisfied.
INSERT OR IGNORE INTO entities (id, profile_id, type, category, name, data, created_at, updated_at)
SELECT p.id, NULL, 'PERSON', 'owner', p.name, json_object('name', p.name),
       COALESCE(p.created_at, datetime('now')), datetime('now')
FROM profiles p
WHERE p.is_owner = 1
  AND p.id NOT IN (SELECT id FROM entities);

-- ── Step 1: Remove orphan relationships before rebuild ──
DELETE FROM relationships
WHERE person1_id NOT IN (SELECT id FROM entities)
   OR person2_id NOT IN (SELECT id FROM entities);

-- ── Step 2: Rebuild table with FK constraints ──
CREATE TABLE relationships_new (
    id              TEXT PRIMARY KEY,
    person1_id      TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
    person2_id      TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
    type            TEXT NOT NULL,
    role_key        TEXT,
    label           TEXT,
    start_date      TEXT,
    end_date        TEXT,
    status          TEXT,
    add_to_calendar INTEGER NOT NULL DEFAULT 0,
    custom_dates    TEXT DEFAULT '[]',
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO relationships_new
SELECT * FROM relationships;

DROP TABLE relationships;
ALTER TABLE relationships_new RENAME TO relationships;

-- ── Step 3: Recreate indexes ──
CREATE INDEX IF NOT EXISTS idx_rel_person1 ON relationships(person1_id);
CREATE INDEX IF NOT EXISTS idx_rel_person2 ON relationships(person2_id);
CREATE INDEX IF NOT EXISTS idx_rel_type ON relationships(type);

CREATE UNIQUE INDEX IF NOT EXISTS idx_rel_unique_pair_type
  ON relationships(
    MIN(person1_id, person2_id),
    MAX(person1_id, person2_id),
    type
  );
