/**
 * Fictional seed for the public Evidence Pack demo.
 *
 * Everyone here is fabricated. No real personal data. No copy of any
 * production record. Runs against an in-memory SQLite database only.
 *
 * People:
 *   Alice — owner, shellfish allergy
 *   Bob   — Alice's spouse, no restrictions
 *   Clara — Alice + Bob's child, peanut allergy
 */

'use strict';

const { createDemoDal } = require('../src/demo_dal');

function seed() {
  const dal = createDemoDal();

  const alice = dal.createOwnerProfile('Alice');
  dal.setOwnerBios(alice.id, {
    firstName: 'Alice',
    allergies: ['shellfish'],
  });

  const bob = dal.addEntity({
    id: 'p_bob', type: 'PERSON', category: 'family',
    name: 'Bob', gender: 'male',
  });
  const clara = dal.addEntity({
    id: 'p_clara', type: 'PERSON', category: 'family',
    name: 'Clara', gender: 'female',
    allergies: ['peanut'],
  });

  dal.addRelationship({
    id: 'r_alice_bob',   person1_id: alice.id, person2_id: bob.id,
    type: 'spouse',      role_key: 'spouse',
  });
  dal.addRelationship({
    id: 'r_alice_clara', person1_id: alice.id, person2_id: clara.id,
    type: 'parent-child', role_key: 'daughter',
  });
  dal.addRelationship({
    id: 'r_bob_clara',   person1_id: bob.id,   person2_id: clara.id,
    type: 'parent-child', role_key: 'daughter',
  });

  return { dal, alice, bob, clara };
}

module.exports = { seed };
