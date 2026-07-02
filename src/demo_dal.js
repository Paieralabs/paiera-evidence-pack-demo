/**
 * Thin synthetic DAL for the public Evidence Pack demo.
 *
 * Opens an in-memory better-sqlite3 database, runs a small subset of
 * the production migrations, and exposes only the surface the Evidence
 * Pack subsystem actually reads:
 *
 *   dal.db                       — the sqlite handle (used with prepare())
 *   dal.getOriginalOwnerProfile()  — { id, name, is_owner, is_active, ... }
 *
 * Plus small helpers for the demo seed:
 *
 *   dal.createOwnerProfile(name)
 *   dal.addEntity(entity)        — PERSON entities are global (profile_id=null);
 *                                  other types are attached to the given profile.
 *   dal.addRelationship({ id, person1_id, person2_id, type, role_key })
 *   dal.setOwnerBios(profileId, { firstName, allergies, ... })
 *
 * The database is created fresh in memory on every process start. It
 * is never persisted to disk. Production data is never touched.
 */

'use strict';

const path = require('path');
const fs   = require('fs');
const Database = require('better-sqlite3');

const MIGRATIONS_DIR = path.join(__dirname, 'db', 'migrations');

function _listMigrations() {
  return fs.readdirSync(MIGRATIONS_DIR)
    .filter(f => f.endsWith('.sql'))
    .sort();
}

function _runMigrations(db) {
  for (const file of _listMigrations()) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    db.exec(sql);
  }
}

function createDemoDal() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _runMigrations(db);

  const insertProfile = db.prepare(
    `INSERT INTO profiles (id, name, is_owner, is_active)
     VALUES (@id, @name, @is_owner, @is_active)`);
  const upsertBios = db.prepare(
    `INSERT INTO owner_bios (profile_id, data)
     VALUES (?, ?)
     ON CONFLICT(profile_id) DO UPDATE SET data = excluded.data`);
  const insertEntity = db.prepare(
    `INSERT INTO entities (id, profile_id, type, category, name, data)
     VALUES (@id, @profile_id, @type, @category, @name, @data)`);
  const insertRelationship = db.prepare(
    `INSERT INTO relationships
       (id, person1_id, person2_id, type, role_key, label, add_to_calendar)
     VALUES (@id, @person1_id, @person2_id, @type, @role_key, @label, 0)`);
  const selectOwner = db.prepare(
    `SELECT id, name, is_owner, is_active, created_at, updated_at
     FROM profiles WHERE is_owner = 1 ORDER BY created_at ASC LIMIT 1`);

  return {
    db,

    // ── read surface used by the Evidence Pack ────────────────────
    getOriginalOwnerProfile() {
      return selectOwner.get() || null;
    },

    // ── seed helpers (demo-only; production has its own DAL API) ──
    createOwnerProfile(name) {
      // Stable id for a deterministic demo. In production the DAL
      // assigns a random id; for public reproducibility we derive the
      // id from the owner's name so two identical runs produce the
      // same profile record.
      const id = 'profile_' + String(name).toLowerCase().replace(/[^a-z0-9]/g, '');
      insertProfile.run({ id, name, is_owner: 1, is_active: 1 });
      // Also insert the owner as a PERSON entity so relationships that
      // reference the owner's id satisfy the FK added by migration 007.
      // The production DAL does the same backfill.
      insertEntity.run({
        id,
        profile_id: null,
        type: 'PERSON',
        category: 'owner',
        name,
        data: JSON.stringify({ name }),
      });
      return { id, name, is_owner: 1, is_active: 1 };
    },

    setOwnerBios(profileId, data) {
      upsertBios.run(profileId, JSON.stringify(data));
    },

    addEntity(entity, profileId) {
      const id = entity.id || 'entity_' + Math.random().toString(36).slice(2, 10);
      const isPerson = entity.type === 'PERSON';
      const effectiveProfileId = isPerson ? null : (profileId || null);
      const dataObj = { ...entity };
      delete dataObj.id;
      delete dataObj.profile_id;
      delete dataObj.type;
      delete dataObj.category;
      delete dataObj.name;
      insertEntity.run({
        id,
        profile_id: effectiveProfileId,
        type: entity.type,
        category: entity.category || 'other',
        name: entity.name || null,
        data: JSON.stringify(dataObj),
      });
      return { id, ...entity };
    },

    addRelationship(rel) {
      insertRelationship.run({
        id:          rel.id,
        person1_id:  rel.person1_id,
        person2_id:  rel.person2_id,
        type:        rel.type,
        role_key:    rel.role_key || null,
        label:       rel.label || null,
      });
    },

    close() {
      db.close();
    },
  };
}

module.exports = { createDemoDal };
