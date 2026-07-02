-- Migration 002: Prevent duplicate relationships (same pair + same type)
-- Uses normalized ordering so (A,B) and (B,A) are treated as the same pair
CREATE UNIQUE INDEX IF NOT EXISTS idx_rel_unique_pair_type
  ON relationships(
    MIN(person1_id, person2_id),
    MAX(person1_id, person2_id),
    type
  );
