-- ============================================================
-- PAiERA Labs SQLite Schema v1.0
-- Migration: 001_initial
-- ============================================================

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

-- ============================================================
-- PROFILES
-- ============================================================
CREATE TABLE IF NOT EXISTS profiles (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    is_owner    INTEGER NOT NULL DEFAULT 0,
    is_active   INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_profiles_active ON profiles(is_active) WHERE is_active = 1;

-- ============================================================
-- APP_CONFIG
-- ============================================================
CREATE TABLE IF NOT EXISTS app_config (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL,
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ============================================================
-- OWNER_BIOS (one per profile, 90+ fields as JSON)
-- ============================================================
CREATE TABLE IF NOT EXISTS owner_bios (
    profile_id  TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
    data        TEXT NOT NULL DEFAULT '{}',
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ============================================================
-- ENTITIES (hybrid: indexed columns + JSON data blob)
-- profile_id = NULL for PERSON (global/shared)
-- profile_id = 'xxx' for HEALTH, FINANCE, etc. (per-profile)
-- ============================================================
CREATE TABLE IF NOT EXISTS entities (
    id          TEXT PRIMARY KEY,
    profile_id  TEXT REFERENCES profiles(id) ON DELETE CASCADE,
    type        TEXT NOT NULL,
    category    TEXT NOT NULL DEFAULT 'other',
    name        TEXT,
    data        TEXT NOT NULL DEFAULT '{}',
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_entities_profile ON entities(profile_id);
CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(profile_id, type);
CREATE INDEX IF NOT EXISTS idx_entities_type_cat ON entities(profile_id, type, category);
CREATE INDEX IF NOT EXISTS idx_entities_name ON entities(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_entities_global_person ON entities(type) WHERE profile_id IS NULL;

-- ============================================================
-- ENTITY_TYPE_DEFS (reference data)
-- ============================================================
CREATE TABLE IF NOT EXISTS entity_type_defs (
    type            TEXT NOT NULL,
    category        TEXT NOT NULL,
    name            TEXT NOT NULL,
    icon            TEXT,
    sort_order      INTEGER NOT NULL DEFAULT 0,
    fields_schema   TEXT,
    PRIMARY KEY (type, category)
);

-- ============================================================
-- RELATIONSHIPS (global, not per-profile)
-- ============================================================
CREATE TABLE IF NOT EXISTS relationships (
    id              TEXT PRIMARY KEY,
    person1_id      TEXT NOT NULL,
    person2_id      TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_rel_person1 ON relationships(person1_id);
CREATE INDEX IF NOT EXISTS idx_rel_person2 ON relationships(person2_id);
CREATE INDEX IF NOT EXISTS idx_rel_type ON relationships(type);

-- ============================================================
-- CALENDAR_EVENTS (per-profile)
-- ============================================================
CREATE TABLE IF NOT EXISTS calendar_events (
    id          TEXT PRIMARY KEY,
    profile_id  TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    date        TEXT NOT NULL,
    text        TEXT NOT NULL DEFAULT '',
    time        TEXT,
    type        TEXT,
    emoji       TEXT,
    entity_id   TEXT,
    source      TEXT DEFAULT 'manual',
    data        TEXT DEFAULT '{}',
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_cal_profile_date ON calendar_events(profile_id, date);
CREATE INDEX IF NOT EXISTS idx_cal_entity ON calendar_events(entity_id);

-- ============================================================
-- CALENDAR_RECURRING (per-profile)
-- ============================================================
CREATE TABLE IF NOT EXISTS calendar_recurring (
    id              TEXT PRIMARY KEY,
    profile_id      TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    text            TEXT NOT NULL,
    day             INTEGER,
    weekday         INTEGER,
    month           INTEGER,
    recurrence_type TEXT NOT NULL DEFAULT 'monthly',
    emoji           TEXT,
    entity_id       TEXT,
    data            TEXT DEFAULT '{}',
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_recur_profile ON calendar_recurring(profile_id);

-- ============================================================
-- FACTS (per-profile)
-- ============================================================
CREATE TABLE IF NOT EXISTS facts (
    id          TEXT PRIMARY KEY,
    profile_id  TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    type        TEXT NOT NULL DEFAULT 'general',
    category    TEXT DEFAULT 'uncategorized',
    entity      TEXT DEFAULT 'active_owner',
    text        TEXT NOT NULL,
    value       TEXT,
    confidence  REAL NOT NULL DEFAULT 1.0,
    source      TEXT DEFAULT 'conversation',
    tags        TEXT DEFAULT '[]',
    timestamp   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_facts_profile ON facts(profile_id);
CREATE INDEX IF NOT EXISTS idx_facts_entity ON facts(profile_id, entity);
CREATE INDEX IF NOT EXISTS idx_facts_category ON facts(profile_id, category);

-- ============================================================
-- TIMELINE_EVENTS (per-profile)
-- ============================================================
CREATE TABLE IF NOT EXISTS timeline_events (
    id          TEXT PRIMARY KEY,
    profile_id  TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    event_date  TEXT NOT NULL,
    type        TEXT NOT NULL DEFAULT 'general',
    title       TEXT NOT NULL,
    description TEXT,
    importance  TEXT NOT NULL DEFAULT 'normal',
    timestamp   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_timeline_profile ON timeline_events(profile_id);
CREATE INDEX IF NOT EXISTS idx_timeline_date ON timeline_events(profile_id, event_date);

-- ============================================================
-- EMOTIONS (per-profile)
-- ============================================================
CREATE TABLE IF NOT EXISTS emotions (
    id          TEXT PRIMARY KEY,
    profile_id  TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    emotion     TEXT NOT NULL DEFAULT 'neutral',
    intensity   REAL DEFAULT 5,
    trigger_text TEXT,
    notes       TEXT,
    context     TEXT,
    tags        TEXT DEFAULT '[]',
    timestamp   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_emotions_profile ON emotions(profile_id);
CREATE INDEX IF NOT EXISTS idx_emotions_ts ON emotions(profile_id, timestamp);

-- ============================================================
-- MOOD_PATTERNS (per-profile)
-- ============================================================
CREATE TABLE IF NOT EXISTS mood_patterns (
    profile_id  TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
    current_mood TEXT DEFAULT 'neutral',
    data        TEXT DEFAULT '{}',
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ============================================================
-- CHAT_SESSIONS (per-profile)
-- ============================================================
CREATE TABLE IF NOT EXISTS chat_sessions (
    id          TEXT PRIMARY KEY,
    profile_id  TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    title       TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_profile ON chat_sessions(profile_id);

-- ============================================================
-- CHAT_MESSAGES (per-session)
-- ============================================================
CREATE TABLE IF NOT EXISTS chat_messages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id  TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
    role        TEXT NOT NULL,
    content     TEXT NOT NULL,
    metadata    TEXT DEFAULT '{}',
    timestamp   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id);

-- ============================================================
-- REMINDERS (per-profile)
-- ============================================================
CREATE TABLE IF NOT EXISTS reminders (
    id          TEXT PRIMARY KEY,
    profile_id  TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    title       TEXT NOT NULL,
    trigger_at  TEXT NOT NULL,
    priority    TEXT NOT NULL DEFAULT 'normal',
    completed   INTEGER NOT NULL DEFAULT 0,
    completed_at TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_reminders_profile ON reminders(profile_id);
CREATE INDEX IF NOT EXISTS idx_reminders_active ON reminders(profile_id, completed, trigger_at);

-- ============================================================
-- SUGGESTIONS (per-profile)
-- ============================================================
CREATE TABLE IF NOT EXISTS suggestions (
    id          TEXT PRIMARY KEY,
    profile_id  TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    text        TEXT NOT NULL,
    type        TEXT,
    status      TEXT DEFAULT 'pending',
    data        TEXT DEFAULT '{}',
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_suggestions_profile ON suggestions(profile_id);

-- ============================================================
-- MILESTONES (per-profile)
-- ============================================================
CREATE TABLE IF NOT EXISTS milestones (
    id          TEXT PRIMARY KEY,
    profile_id  TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    title       TEXT NOT NULL,
    date        TEXT,
    description TEXT,
    importance  TEXT DEFAULT 'normal',
    data        TEXT DEFAULT '{}',
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_milestones_profile ON milestones(profile_id);

-- ============================================================
-- SCHEMA_MIGRATIONS (track applied migrations)
-- ============================================================
CREATE TABLE IF NOT EXISTS schema_migrations (
    version     INTEGER PRIMARY KEY,
    name        TEXT NOT NULL,
    applied_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
