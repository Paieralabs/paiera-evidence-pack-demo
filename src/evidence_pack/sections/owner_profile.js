/**
 * Evidence Pack section — owner_profile.
 *
 * Wraps the owner profile + owner_bios JSON into a structured envelope.
 * Replaces the legacy "about the owner", "work and income" and
 * "education" blocks from buildBio() — those three all live in the
 * same DB row (owner_bios.data).
 *
 * Fail-safe: any DB error returns an envelope with data=null + warning.
 * Never throws.
 */

'use strict';

const { emptyEnvelope } = require('../schema');

const KNOWN_PROFILE_FIELDS = [
  'firstName', 'lastName', 'dateOfBirth', 'gender', 'country', 'city',
  'phone', 'email', 'language', 'familyStatus',
  'height', 'weight', 'weightGoal',
  'bloodType', 'allergies', 'chronicDiseases', 'badHabits', 'smoking',
  'smokingGoal', 'vision', 'hearing', 'pressure',
  'profession', 'interests', 'emergencyContact',
];

const KNOWN_LIST_FIELDS = ['workList', 'educationList', 'documentsList'];

async function build(ctx) {
  const startedAt = Date.now();
  const dal = ctx.dal;

  try {
    const profile = dal.getOriginalOwnerProfile?.()
      || dal.db.prepare("SELECT * FROM profiles WHERE is_owner=1").get();

    if (!profile) {
      return {
        ...emptyEnvelope({ source: 'db_owner_bios', warning: 'no_owner_profile' }),
        confidence: 'unknown',
      };
    }

    const bioRow = dal.db.prepare("SELECT data FROM owner_bios WHERE profile_id=?").get(profile.id);
    let bio = {};
    if (bioRow && bioRow.data) {
      try {
        bio = JSON.parse(bioRow.data) || {};
      } catch (e) {
        return {
          data: { profile: { id: profile.id, name: profile.name } },
          source: 'db_owner_bios',
          freshness_ms: 0,
          confidence: 'low',
          max_items: null,
          warning: 'owner_bios_json_parse_failed: ' + e.message,
        };
      }
    }

    // Project bio JSON into a stable, known-fields-only structure. Anything
    // unknown is dropped so the Pack contract doesn't drift when schemas
    // change downstream.
    const profileFields = {};
    for (const key of KNOWN_PROFILE_FIELDS) {
      if (bio[key] !== undefined && bio[key] !== null && bio[key] !== '') {
        profileFields[key] = bio[key];
      }
    }

    const work = Array.isArray(bio.workList) ? bio.workList : [];
    const education = Array.isArray(bio.educationList) ? bio.educationList : [];
    const documents = Array.isArray(bio.documentsList) ? bio.documentsList : [];

    return {
      data: {
        id: profile.id,
        name: profile.name || bio.firstName || null,
        ...profileFields,
        work,
        education,
        documents,
      },
      source: 'db_owner_bios',
      build_ms: Date.now() - startedAt,
      confidence: 'high',
      max_items: null,
      warning: null,
    };
  } catch (e) {
    return {
      ...emptyEnvelope({ source: 'db_owner_bios', warning: 'owner_profile_builder_failed: ' + e.message }),
    };
  }
}

module.exports = { build, KNOWN_PROFILE_FIELDS, KNOWN_LIST_FIELDS };
