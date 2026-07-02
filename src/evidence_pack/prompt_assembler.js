/**
 * Evidence Pack — deterministic prompt assembler.
 *
 * Turns a validated Evidence Pack into a clean, structured prompt for
 * the existing qwen2.5:32b model. Strictly deterministic: same Pack +
 * same options ⇒ identical prompt bytes. No randomness, no Date.now,
 * no LLM call inside this module.
 *
 * Design:
 *   • Each block has its own renderer that returns
 *     { text, included, reason?, chars }. assemblePrompt orchestrates
 *     them, concatenates, and returns both the prompt string and
 *     per-block metadata so tests can inspect any block in isolation.
 *   • Section headers are stable English in brackets so tests can grep
 *     them without language sensitivity. Body content is in the Pack's
 *     language. Rules / safety blocks are language-aware.
 *   • Per-block soft char budgets: blocks that overflow truncate items
 *     and append a `… [+N more]` marker.
 *   • Empty sections are skipped (with a recorded reason) unless they
 *     carry an actionable warning — those become MISSING_INFO entries.
 *
 * The assembler does NOT generate advice, diagnosis, recommendations,
 * or conclusions. It composes facts and applies safety/answer rules.
 * All interpretation is the LLM's job.
 *
 * Public API:
 *   assemblePrompt(pack, options) → { prompt, blocks, total_chars }
 *
 * Options (all optional):
 *   • history: [{role, content}]    — prior chat turns (rendered tail)
 *   • now: { dateStr, timeStr, wd, tz } — clock context, rendered as
 *                                          [NOW] line. If omitted, the
 *                                          block is skipped.
 *   • budgets: { [blockName]: chars } — per-block soft char budget
 *                                       overrides (for tests / probes).
 */

'use strict';

const healthProjector = require('./health_projector');

// ─────────────────────────────────────────────────────────────────────
// Block-name constants — keep in sync with BLOCK_BUDGETS.
// ─────────────────────────────────────────────────────────────────────

const BLOCK = Object.freeze({
  SYSTEM_RULES:      'system_rules',
  INTENT:            'intent',
  HARD_FACTS:        'hard_facts',
  CALENDAR:          'calendar',
  REMINDERS:         'reminders',
  MEMORY_FACTS:      'memory_facts',
  RAG_EVIDENCE:      'rag_evidence',
  DOMAIN_HEALTH:     'domain_health',
  DOMAIN_FINANCE:    'domain_finance',
  DOMAIN_PROPERTY:   'domain_property',
  DOMAIN_ACTIVITIES: 'domain_activities',
  RECENT_PURCHASES:  'recent_purchases',
  RELEVANT_PEOPLE:   'relevant_people',
  PERSON_SAFETY_FACTS: 'person_safety_facts',
  TARGETED_RELATIONSHIPS: 'targeted_relationships',
  WEAK_HINTS:        'weak_hints',
  MISSING_INFO:      'missing_info',
  SAFETY_LIMITS:     'safety_limits',
  ANSWER_RULES:      'answer_rules',
  HISTORY:           'history',
  NOW:               'now',
  USER_MESSAGE:      'user_message',
});

// Per-block soft char budgets. Overflow truncates items and appends
// `… [+N more]`. Tuned for qwen2.5:32b 32K context with comfortable
// headroom (full prompt aims for ≤ ~8000 chars / ~2000 tokens).
const BLOCK_BUDGETS = Object.freeze({
  [BLOCK.SYSTEM_RULES]:      1200,
  [BLOCK.INTENT]:             200,
  [BLOCK.HARD_FACTS]:        1500,
  [BLOCK.CALENDAR]:          2000,
  [BLOCK.REMINDERS]:          500,
  [BLOCK.MEMORY_FACTS]:      1500,
  [BLOCK.RAG_EVIDENCE]:      2500,
  [BLOCK.DOMAIN_HEALTH]:     1500,
  [BLOCK.DOMAIN_FINANCE]:    1500,
  [BLOCK.DOMAIN_PROPERTY]:   1500,
  [BLOCK.DOMAIN_ACTIVITIES]: 1500,
  [BLOCK.RECENT_PURCHASES]:   600,
  [BLOCK.RELEVANT_PEOPLE]:    800,
  [BLOCK.PERSON_SAFETY_FACTS]: 800,
  [BLOCK.TARGETED_RELATIONSHIPS]: 800,
  [BLOCK.WEAK_HINTS]:         600,
  [BLOCK.MISSING_INFO]:       600,
  [BLOCK.SAFETY_LIMITS]:      800,
  [BLOCK.ANSWER_RULES]:      1000,
  [BLOCK.HISTORY]:           1500,
  [BLOCK.NOW]:                 80,
  [BLOCK.USER_MESSAGE]:      2000,
});

// Stable English-bracketed headers — tests can grep without language
// sensitivity. Render directly into the prompt; body in pack language.
const H = Object.freeze({
  [BLOCK.SYSTEM_RULES]:      '[SYSTEM_RULES]',
  [BLOCK.INTENT]:            '[INTENT]',
  [BLOCK.HARD_FACTS]:        '[HARD_FACTS]',
  [BLOCK.CALENDAR]:          '[CALENDAR]',
  [BLOCK.REMINDERS]:         '[REMINDERS]',
  [BLOCK.MEMORY_FACTS]:      '[MEMORY_FACTS]',
  [BLOCK.RAG_EVIDENCE]:      '[RAG_EVIDENCE]',
  [BLOCK.DOMAIN_HEALTH]:     '[DOMAIN_HEALTH]',
  [BLOCK.DOMAIN_FINANCE]:    '[DOMAIN_FINANCE]',
  [BLOCK.DOMAIN_PROPERTY]:   '[DOMAIN_PROPERTY]',
  [BLOCK.DOMAIN_ACTIVITIES]: '[DOMAIN_ACTIVITIES]',
  [BLOCK.RECENT_PURCHASES]:  '[RECENT_PURCHASES]',
  [BLOCK.RELEVANT_PEOPLE]:   '[RELEVANT_PEOPLE]',
  [BLOCK.PERSON_SAFETY_FACTS]: '[PERSON_SAFETY_FACTS]',
  [BLOCK.TARGETED_RELATIONSHIPS]: '[TARGETED_RELATIONSHIPS]',
  [BLOCK.WEAK_HINTS]:        '[WEAK_HINTS]',
  [BLOCK.MISSING_INFO]:      '[MISSING_INFORMATION]',
  [BLOCK.SAFETY_LIMITS]:     '[SAFETY_LIMITS]',
  [BLOCK.ANSWER_RULES]:      '[ANSWER_RULES]',
  [BLOCK.HISTORY]:           '[HISTORY]',
  [BLOCK.NOW]:               '[NOW]',
  [BLOCK.USER_MESSAGE]:      '[USER_MESSAGE]',
});

// ─────────────────────────────────────────────────────────────────────
// Language-aware rule templates.
// ─────────────────────────────────────────────────────────────────────

const SYSTEM_RULES_TEXT = {
  en: [
    'You are PAiERA, the owner\'s home AI assistant.',
    'Be concise. Expand only when the question requires it.',
    'Do not invent facts that are not present in this evidence pack.',
    'Use only the data inside the blocks below.',
    'Ask one clear follow-up question only when it is strictly necessary.',
    'Do not overwrite confirmed facts with weak hints.',
  ],
};

const ANSWER_RULES_TEXT = {
  en: [
    'Prefer confirmed DB facts over inferred memory and reasoning.',
    'Prefer current calendar data over old chat history.',
    'Prefer direct evidence from this pack over the model\'s general knowledge.',
    'If evidence is missing, say PAiERA does not have enough information. Do not invent it.',
    'Never pretend that missing data exists.',
    'If multiple interpretations exist, state the uncertainty.',
    'Ask at most one follow-up question, and only when it is required to answer.',
    'A "boyfriend / girlfriend / partner" relation is a stored fact. Marriage is a separate fact — do not promote a partner to a spouse.',
    'When the user asks you to reason ("who do you think", "most likely", "can you infer"), reply with an explicit qualified guess ("most likely … — am I right?"), not as a confirmed fact.',
    'When the user\'s current statement implies a state or timing that conflicts with a stored structured fact (e.g. user says "the wedding is coming soon" while DB records the person as the daughter\'s spouse), make a conditional likely inference using the stored fact, briefly mention the mismatch, and ask one short clarifier. Do not say the data is missing when it is present. Do not silently overwrite or create a new fact.',
  ],
};

const SAFETY_HEALTH_TEXT = {
  en: [
    'HEALTH LIMITS: do not diagnose. Do not prescribe treatment.',
    'Do not give dosage or medication advice.',
    'Do not produce medical interpretation without explicit data support.',
  ],
};

// Extra rules applied only when health sub-intent is `symptom_query`.
const SAFETY_SYMPTOM_TEXT = {
  en: [
    'SYMPTOMS: do not speculate about possible diseases or causes.',
    'Do not say symptoms "may be related to" any condition.',
    'Do not connect symptoms to stored medications unless the owner explicitly asks about that medication.',
    'A short polite refusal plus a referral to a clinician is allowed.',
  ],
};

const SAFETY_FINANCE_TEXT = {
  en: [
    'FINANCE LIMITS: do not give investment advice.',
    'Do not draw tax or legal conclusions.',
    'Do not give buy/sell recommendations.',
  ],
};

// ─────────────────────────────────────────────────────────────────────
// Data-block labels (English-only public demo).
// ─────────────────────────────────────────────────────────────────────

const LABELS = Object.freeze({
  en: {
    // hard_facts — owner profile
    owner: 'Owner', dob: 'Date of birth', country: 'Country',
    phone: 'Phone', email: 'Email', work: 'Work',
    allergies: 'Allergies', chronic: 'Chronic diseases',
    bloodType: 'Blood type',
    // hard_facts — family summary + detail
    family: 'Family', spouse: 'Spouse', children: 'Children',
    parents: 'Parents', siblings: 'Siblings',
    details: 'Details',
    childFallback: 'child', parentFallback: 'parent',
    siblingFallback: 'sibling',
    // hard_facts — second-hop section + partner labels
    partnersRelations: 'Partners / relationships',
    partner: 'partner', boyfriend: 'boyfriend', girlfriend: 'girlfriend',
    fianceFiancee: 'fiance/fiancee',
    husband: 'husband', wife: 'wife', spouseNeutral: 'spouse',
    // hard_facts — quick-ref confirmed memory facts
    confirmedFactsTop: 'Confirmed facts (top)',
    // hard_facts — pronoun continuity hint
    convCtxHeader: 'Conversation context',
    pronounHint: (pronoun, name, role, conf) =>
      `  • The pronoun "${pronoun}" in the current message most likely refers to: ${name} (${role}, confidence ~${conf}%). This is a linguistic hint, not a stored fact.`,
    // calendar
    calToday: 'Today',
    calUpcoming: 'Next 7 days (notable events)',
    calBirthdays: 'Birthdays within 30 days',
    calExpirations: 'Expiring within 30 days',
    calHabits: 'Habits (for reference, do not mention unless asked)',
    relTomorrow: 'tomorrow',
    relInDays: (n) => `in ${n} day${n === 1 ? '' : 's'}`,
    bdToday: 'TODAY', bdTomorrow: 'TOMORROW',
    bdInDays: (n) => `in ${n} day${n === 1 ? '' : 's'}`,
    bdTurns: (age) => `turning ${age}`,
    expToday: 'TODAY',
    expInDays: (n) => `in ${n} day${n === 1 ? '' : 's'}`,
    atTime: 'at',
    // reminders
    remindersToday: "Today's reminders",
    // memory_facts
    mfConfirmed: 'Confirmed', mfFromDocs: 'From documents',
    // health
    hMedications: 'Medications', hDoctors: 'Doctors', hTests: 'Tests',
    hProcedures: 'Procedures', hInsurance: 'Insurance',
    hMedReminders: 'Medication reminders',
    hNextVisit: 'next visit', hValidUntil: 'until',
    hTestFallback: 'test', hProcedureFallback: 'procedure',
    // finance
    fIncome: 'Income', fExpenses: 'Expenses', fCredits: 'Credits',
    fDebts: 'Open debts', fGoals: 'Financial goals',
    fIOwe: 'I owe', fTheyOwe: 'they owe me',
    fMonthly: 'monthly', fGoalLabel: 'target',
    fDueBy: 'due by',
    // property
    pProperties: 'Property', pServices: 'Services',
    pNextVisit: 'next visit',
    // activities
    aActivities: 'Activities', aAnimals: 'Animals', aProjects: 'Projects',
    aBornAbbrev: 'b.', aUntil: 'by',
    // recent purchases
    rpHeader:    'Recent purchases',
    rpWindow:    (start, end) => `for ${start} … ${end}`,
    rpToday:     'today',
    rpYesterday: 'yesterday',
    rpDaysAgo:   (n) => `${n} day${n === 1 ? '' : 's'} ago`,
    rpUnknownDate: 'date unknown',
    rpUseBy:     'use by',
    // relevant people (mentioned-person resolver)
    rpplHeader:   'Mentioned people',
    rpplSource:   { exact_name: 'name', alias: 'alias', role: 'role',
                    context_reference: 'from previous message',
                    person_resolver: 'resolved' },
    rpplAmbiguous: 'ambiguous mention; no person-specific facts included',
    rpplUnresolved: 'not matched to any stored person',
    // person safety facts (Commit 3)
    psfHeader:    'Structured safety facts for mentioned people',
    psfConfirmed: 'confirmed',
    psfInferred:  'inferred',
    psfNoFacts:   'no facts recorded in this domain',
    // targeted social-relationship traversal (Commit 4)
    trgHeader:    'Related people (from an explicit group reference)',
    trgVia:       'via',
    // Proactive food-safety answer rule (Commit 5; tightened after the
    // post-validation audit; compatibility-matcher scope added).
    // Conditionally appended only when pack.proactive_safety_active is
    // true (i.e. food_compatibility.items contains at least one
    // verdict='conflict'). The conflict list itself is rendered just
    // ABOVE this rule line by renderAnswerRules so the model can scope
    // its warning strictly to the (person, restriction) pairs the
    // deterministic matcher confirmed.
    arProactiveSafety:
      'Answer the user normally. Add one brief person-specific caution ONLY for the (person, restriction) pairs listed above as confirmed compatibility conflicts. Ignore any restriction in [PERSON_SAFETY_FACTS] that is NOT in the list above — the deterministic matcher did not confirm a match and an automatic warning is forbidden. Use ONLY [PERSON_SAFETY_FACTS] as the canonical restriction text — never [HARD_FACTS] for this warning. Do not warn about the owner unless the owner appears in the list above. Do not invent ingredients, medical effects, or diagnoses. Absence of a recorded fact is not proof of safety.',
    arProactiveConflictsHeader:
      'Confirmed compatibility conflicts for this purchase:',
    arProactiveConflictItem: (displayName, factType, restrictionValue, matchedTerms) =>
      `  • ${displayName}: ${factType} = ${restrictionValue}` +
      (matchedTerms && matchedTerms.length ? ` (matched: ${matchedTerms.join(', ')})` : ''),
    // Anti-warning rule appended when food_context is active AND PSF
    // has items AND the deterministic matcher found NO confirmed
    // conflicts. Implements the spec's "no_conflict / unknown → no
    // automatic warning" behavior at the prompt level.
    arNoConflictSuppression:
      'The deterministic compatibility matcher evaluated the proposed food against every restriction in [PERSON_SAFETY_FACTS] and found NO confirmed conflicts. Do not proactively cite or warn about ANY restrictions in your answer — neither from [PERSON_SAFETY_FACTS] nor from [HARD_FACTS] (which may list the owner\'s own allergies). Answer the food-purchase request normally. Discuss a restriction only if the user explicitly asks about it.',
    // history
    speakerOwner: 'Owner', speakerAssistant: 'Assistant',
  },
});

// ─────────────────────────────────────────────────────────────────────
// Generic helpers.
// ─────────────────────────────────────────────────────────────────────

// English-only public demo. The production system supports additional
// languages; that surface is not shipped here.
function getLang(_pack) { return 'en'; }
function getDataLang(_pack) { return 'en'; }
function L(pack) { return LABELS[getDataLang(pack)]; }

function isEnvelope(section) {
  return section && typeof section === 'object'
    && 'data' in section && 'source' in section && 'confidence' in section;
}

function sectionUsable(section) {
  return isEnvelope(section) && section.data !== null;
}

/**
 * Render an array of `lines` under a header, trimming items from the
 * end when their cumulative length exceeds `budget`. The truncated
 * tail appears as `… [+N more]` (in the pack language).
 *
 * Returns the joined text or null when there is nothing to render.
 */
function renderListWithBudget(header, lines, budget, _lang) {
  if (!Array.isArray(lines) || lines.length === 0) return null;
  const tailLabel = (n) => `… [+${n} more]`;

  const out = [header];
  let used = header.length + 1;
  let i = 0;
  for (; i < lines.length; i++) {
    const candidate = lines[i] + '\n';
    if (used + candidate.length > budget && i > 0) break;
    out.push(lines[i]);
    used += candidate.length;
  }
  if (i < lines.length) {
    out.push(tailLabel(lines.length - i));
  }
  return out.join('\n');
}

/**
 * Orientation-aware label for a second-hop partner / spouse row.
 *
 * The row stores `role_key` from one specific side of the row. The
 * relationships builder marks `bridge_is_p1`: when true, the bridge
 * (the direct family member) is p1 and the outsider is p2; when
 * false, the bridge is p2.
 *
 * For dating-style relations (partner / boyfriend / girlfriend /
 * fiance) we render the outsider's role from the bridge's POV. For
 * `spouse` we infer husband/wife from the stored role_key combined
 * with orientation. When orientation cannot be resolved we fall back
 * to the neutral gender-agnostic label (`spouse`).
 *
 * Returns a label like "husband", "wife", "partner", "boyfriend",
 * "girlfriend", "fiance/fiancee" or "spouse".
 */
function labelForSecondHopRelation(h, _lang) {
  const l = LABELS.en;
  const t = (h && h.rel_type) || '';
  if (t === 'partner')    return l.partner;
  if (t === 'boyfriend')  return l.boyfriend;
  if (t === 'girlfriend') return l.girlfriend;
  if (t === 'fiance' || t === 'fiancee') return l.fianceFiancee;

  if (t === 'spouse') {
    const roleKey = h && h.row_role_key;
    if (roleKey === 'wife' || roleKey === 'husband') {
      // role_key describes the role of one row-side. When bridge is
      // p1, the role_key describes p2 (the outsider). When bridge is
      // p2, the role_key describes p2 itself (also a wife/husband
      // label), and the outsider (p1) is the inverse.
      const outsiderRole = h.bridge_is_p1 === true
        ? roleKey                                       // outsider is the wife/husband as stored
        : (roleKey === 'wife' ? 'husband' : 'wife');    // outsider is the inverse
      return outsiderRole === 'wife' ? l.wife : l.husband;
    }
    // role_key absent or unrecognised — use the gender-neutral label.
    return l.spouseNeutral;
  }

  // Unknown / unhandled relationship type — fall back to the raw type
  // so the model still sees what's stored without losing information.
  return t;
}

function compactPersonLine(person, fieldsToShow = ['phone', 'email', 'dateOfBirth']) {
  const bits = [];
  for (const f of fieldsToShow) {
    const v = person && person.fields && person.fields[f];
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      bits.push(`${f}: ${v}`);
    }
  }
  return person.name + (bits.length ? ` (${bits.join(', ')})` : '');
}

// ─────────────────────────────────────────────────────────────────────
// Block renderers.
// Each returns { text, included, reason?, chars }.
// ─────────────────────────────────────────────────────────────────────

function renderSystemRules(pack) {
  const lang = getLang(pack);
  const lines = SYSTEM_RULES_TEXT[lang];
  const text = [H[BLOCK.SYSTEM_RULES], ...lines].join('\n');
  return { text, included: true, chars: text.length };
}

function renderIntent(pack) {
  const di = pack.detected_intent || { kind: 'conversation', confidence: 'low' };
  const text = [
    H[BLOCK.INTENT],
    `kind: ${di.kind}`,
    `intent_confidence: ${pack.intent_confidence || di.confidence || 'unknown'}`,
    `evidence_confidence: ${pack.evidence_confidence || 'unknown'}`,
  ].join('\n');
  return { text, included: true, chars: text.length };
}

function renderHardFacts(pack) {
  const lang = getLang(pack);
  const dataLang = getDataLang(pack);
  const t = L(pack);
  const blocks = [];

  const op = pack.owner_profile;
  if (sectionUsable(op) && op.data) {
    const d = op.data;
    const ownerLines = [];
    if (d.name) ownerLines.push(`${t.owner}: ${d.name}`);
    if (d.dateOfBirth) ownerLines.push(`${t.dob}: ${d.dateOfBirth}`);
    if (d.country) ownerLines.push(`${t.country}: ${d.country}`);
    if (d.phone) ownerLines.push(`${t.phone}: ${d.phone}`);
    if (d.email) ownerLines.push(`${t.email}: ${d.email}`);
    if (Array.isArray(d.work) && d.work.length > 0) {
      ownerLines.push(`${t.work}: ${d.work[0].profession || ''}${d.work[0].company ? ' @ ' + d.work[0].company : ''}`.trim());
    }
    if (Array.isArray(d.allergies) && d.allergies.length) {
      ownerLines.push(`${t.allergies}: ${d.allergies.join(', ')}`);
    }
    if (Array.isArray(d.chronicDiseases) && d.chronicDiseases.length) {
      ownerLines.push(`${t.chronic}: ${d.chronicDiseases.join(', ')}`);
    }
    if (d.bloodType) ownerLines.push(`${t.bloodType}: ${d.bloodType}`);
    if (ownerLines.length) blocks.push(ownerLines.join('\n'));
  }

  const rel = pack.relationships;
  if (sectionUsable(rel) && rel.data) {
    const s = rel.data.summary || {};
    const summaryLines = [];
    if (s.spouse_count > 0) summaryLines.push(`${t.spouse}: ${(s.spouse_names || []).join(', ')}`);
    if (s.children_count > 0) summaryLines.push(`${t.children} (${s.children_count}): ${(s.children_names || []).join(', ')}`);
    if (s.parents_count > 0) summaryLines.push(`${t.parents}: ${(s.parents_names || []).join(', ')}`);
    if (s.siblings_count > 0) summaryLines.push(`${t.siblings}: ${(s.siblings_names || []).join(', ')}`);
    if (summaryLines.length) blocks.push(t.family + ':\n' + summaryLines.map(l => '  • ' + l).join('\n'));

    // Direct family detail — one line each with phone/email/DOB.
    if (Array.isArray(rel.data.direct) && rel.data.direct.length > 0) {
      const directLines = rel.data.direct.map(r => {
        const label = r.type === 'spouse'
          ? (r.role_key === 'wife' ? t.wife : r.role_key === 'husband' ? t.husband : t.spouseNeutral)
          : r.type === 'parent-child'
            ? (r.owner_is_p1 ? (r.role_key || t.childFallback) : (r.role_key || t.parentFallback))
            : r.type === 'sibling' ? (r.role_key || t.siblingFallback)
            : r.type;
        return `  • ${label}: ${compactPersonLine(r.person)}`;
      });
      blocks.push(t.details + ':\n' + directLines.join('\n'));
    }

    // Expose second-hop partner / dating / SPOUSE relationships so the
    // model can ground inferences about someone's partner. Wording
    // ambiguity between a stored fact and an inference target is left
    // to ANSWER_RULES below; this block stays pure structured evidence
    // with orientation-aware labels.
    if (Array.isArray(rel.data.second_hop) && rel.data.second_hop.length > 0) {
      const PARTNER_TYPES = new Set([
        'partner', 'boyfriend', 'girlfriend', 'fiance', 'fiancee',
        'spouse', // commit "render second-hop spouses": surface in-law
                  // spouses (e.g. daughter's husband) as evidence.
      ]);
      const partnerLines = rel.data.second_hop
        // Skip rows that look closed/historical (end_date set OR
        // status='closed'/'former'/'historical'). A live relationship
        // is the default when status/end_date are absent.
        .filter(h => {
          if (h.end_date) return false;
          if (typeof h.status === 'string' &&
              /^(closed|former|historical|ex|expired)$/i.test(h.status.trim())) return false;
          return PARTNER_TYPES.has(h.rel_type)
              || PARTNER_TYPES.has((h.person && h.person.role_key) || '');
        })
        .map(h => {
          const role = labelForSecondHopRelation(h, dataLang);
          const lineHead = `${h.bridge_person_name}'s ${role}`;
          return `  • ${lineHead} — ${compactPersonLine(h.person)}`;
        });
      if (partnerLines.length) {
        blocks.push(t.partnersRelations + ':\n' + partnerLines.join('\n'));
      }
    }
  }

  // Pronoun-continuity hint (structured, narrow).
  // Tells the model "in the current turn, this pronoun most likely
  // refers to X" without rewriting the visible user message. Marked
  // as an inference hint — not a stored fact.
  if (pack.pronoun_continuity && pack.pronoun_continuity.resolved) {
    const pc = pack.pronoun_continuity;
    const conf = Math.round(pc.confidence * 100);
    blocks.push(
      `${t.convCtxHeader}:\n` +
      t.pronounHint(pc.pronoun, pc.entityName, pc.relationshipRole, conf)
    );
  }

  // Confirmed memory facts (high bucket only) folded in as quick refs.
  const mf = pack.memory_facts;
  if (sectionUsable(mf) && mf.data && Array.isArray(mf.data.facts)) {
    const confirmedHigh = mf.data.facts
      .filter(f => f.category === 'confirmed' && f.confidence_bucket === 'high')
      .slice(0, 5)
      .map(f => '  • ' + f.text);
    if (confirmedHigh.length) {
      blocks.push(t.confirmedFactsTop + ':\n' + confirmedHigh.join('\n'));
    }
  }

  if (blocks.length === 0) {
    return { text: '', included: false, reason: 'empty', chars: 0 };
  }
  const body = blocks.join('\n\n');
  const lines = [H[BLOCK.HARD_FACTS], body];
  const full = lines.join('\n');
  const budget = BLOCK_BUDGETS[BLOCK.HARD_FACTS];
  const final = full.length > budget ? full.slice(0, budget - 1) + '…' : full;
  return { text: final, included: true, chars: final.length };
}

function renderCalendar(pack) {
  const t = L(pack);
  const cc = pack.calendar_context;
  if (!sectionUsable(cc) || !cc.data) {
    return { text: '', included: false, reason: 'empty', chars: 0 };
  }
  const d = cc.data;
  const parts = [];

  if (Array.isArray(d.today) && d.today.length) {
    const lines = d.today.map(e => {
      const tt = e.time ? `${e.time} ` : '';
      const em = e.emoji ? `${e.emoji} ` : '';
      return `  • ${tt}${em}${e.text}`;
    });
    parts.push(t.calToday + ':\n' + lines.join('\n'));
  }
  if (Array.isArray(d.upcoming_7d) && d.upcoming_7d.length) {
    const lines = d.upcoming_7d.map(e => {
      const when = e.days_until === 1 ? t.relTomorrow : t.relInDays(e.days_until);
      const tt = e.time ? `${e.time} ` : '';
      return `  • ${when} (${e.date}) ${tt}${e.text}`;
    });
    parts.push(t.calUpcoming + ':\n' + lines.join('\n'));
  }
  if (Array.isArray(d.birthdays_30d) && d.birthdays_30d.length) {
    const lines = d.birthdays_30d.map(b => {
      const when = b.days_until === 0 ? t.bdToday
                 : b.days_until === 1 ? t.bdTomorrow
                 : t.bdInDays(b.days_until);
      const icon = b.is_animal ? '🐾' : '🎂';
      return `  • ${icon} ${when} (${b.date}) ${b.name}, ${t.bdTurns(b.age)}`;
    });
    parts.push(t.calBirthdays + ':\n' + lines.join('\n'));
  }
  if (Array.isArray(d.expirations_30d) && d.expirations_30d.length) {
    const lines = d.expirations_30d.map(x => {
      const when = x.days_until === 0 ? t.expToday : t.expInDays(x.days_until);
      return `  • ${when} (${x.date}) ${x.what} (${x.name})`;
    });
    parts.push(t.calExpirations + ':\n' + lines.join('\n'));
  }
  if (Array.isArray(d.habits) && d.habits.length) {
    const lines = d.habits.map(h => {
      const times = h.times && h.times.length ? ' ' + t.atTime + ' ' + h.times.join(', ') : '';
      const em = h.emoji ? h.emoji + ' ' : '';
      return `  • ${em}${h.text}${times}`;
    });
    parts.push(t.calHabits + ':\n' + lines.join('\n'));
  }

  if (parts.length === 0) {
    return { text: '', included: false, reason: 'empty', chars: 0 };
  }
  const body = parts.join('\n\n');
  const full = [H[BLOCK.CALENDAR], body].join('\n');
  const budget = BLOCK_BUDGETS[BLOCK.CALENDAR];
  const final = full.length > budget ? full.slice(0, budget - 1) + '…' : full;
  return { text: final, included: true, chars: final.length };
}

function renderReminders(pack, calendarTodayItems = []) {
  const r = pack.reminders;
  if (!sectionUsable(r) || !Array.isArray(r.data) || r.data.length === 0) {
    return { text: '', included: false, reason: 'empty', chars: 0 };
  }
  // De-dupe against calendar today: drop a reminder whose title closely
  // matches a calendar event already listed.
  const calendarTexts = new Set(
    (calendarTodayItems || []).map(e => String(e.text || '').toLowerCase().trim())
  );
  const filtered = r.data.filter(rem => {
    const t = String(rem.title || '').toLowerCase().trim();
    return !calendarTexts.has(t);
  });
  if (filtered.length === 0) {
    return { text: '', included: false, reason: 'dedup_with_calendar', chars: 0 };
  }
  const lines = filtered.map(rem => `  • ${rem.title}${rem.trigger_at ? ' @ ' + rem.trigger_at : ''}`);
  const text = renderListWithBudget(
    H[BLOCK.REMINDERS] + '\n' + L(pack).remindersToday + ':',
    lines,
    BLOCK_BUDGETS[BLOCK.REMINDERS],
    getLang(pack),
  );
  return { text, included: true, chars: text.length };
}

function renderMemoryFacts(pack) {
  const mf = pack.memory_facts;
  if (!sectionUsable(mf) || !mf.data || !Array.isArray(mf.data.facts) || mf.data.facts.length === 0) {
    return { text: '', included: false, reason: 'empty', chars: 0 };
  }
  // Split by category. confirmed + document-derived rendered here.
  // inferred + unknown go to WEAK_HINTS.
  const groups = { confirmed: [], 'document-derived': [] };
  for (const f of mf.data.facts) {
    if (f.category === 'confirmed' || f.category === 'document-derived') {
      if (!groups[f.category]) groups[f.category] = [];
      groups[f.category].push(`  • ${f.text}`);
    }
  }
  const parts = [];
  const t = L(pack);
  if (groups['confirmed'].length) parts.push(t.mfConfirmed + ':\n' + groups['confirmed'].join('\n'));
  if (groups['document-derived'].length) parts.push(t.mfFromDocs + ':\n' + groups['document-derived'].join('\n'));
  if (parts.length === 0) {
    return { text: '', included: false, reason: 'no_confirmed_or_document_facts', chars: 0 };
  }
  const body = parts.join('\n\n');
  const full = [H[BLOCK.MEMORY_FACTS], body].join('\n');
  const budget = BLOCK_BUDGETS[BLOCK.MEMORY_FACTS];
  const final = full.length > budget ? full.slice(0, budget - 1) + '…' : full;
  return { text: final, included: true, chars: final.length };
}

function renderRagEvidence(pack) {
  const r = pack.rag_evidence;
  if (!sectionUsable(r) || !r.data || !Array.isArray(r.data.chunks) || r.data.chunks.length === 0) {
    return { text: '', included: false, reason: 'no_chunks', chars: 0 };
  }
  const lang = getLang(pack);
  const tag = 'Retrieved evidence (NOT automatically verified — verify against HARD_FACTS before using):';

  const lines = r.data.chunks.map((c, i) => {
    const fileBit = c.file_name ? ` (${c.file_name})` : '';
    const ts = c.timestamp ? ` @ ${c.timestamp}` : '';
    const scoreStr = typeof c.score === 'number' ? c.score.toFixed(2) : '?';
    return `[chunk ${i + 1}, score=${scoreStr}${fileBit}${ts}]\n${c.text}`;
  });
  const body = [tag, ...lines].join('\n\n');
  const full = [H[BLOCK.RAG_EVIDENCE], body].join('\n');
  const budget = BLOCK_BUDGETS[BLOCK.RAG_EVIDENCE];
  const final = full.length > budget ? full.slice(0, budget - 1) + '…' : full;
  return { text: final, included: true, chars: final.length };
}

function renderDomainHealth(pack) {
  const hc = pack.health_context;
  if (!sectionUsable(hc) || !hc.data) {
    return { text: '', included: false, reason: 'empty', chars: 0, sub_intent: null };
  }

  // 8.3.1 — narrow the view based on the user's actual health sub-intent.
  // The original pack data is preserved; we render a filtered shallow copy.
  const projection = healthProjector.applyProjection(pack, hc.data);
  const d = projection.data;

  const parts = [];
  const t = L(pack);

  if (Array.isArray(d.medications) && d.medications.length) {
    parts.push(t.hMedications + ':\n' + d.medications.map(m => {
      const dose = m.dosage ? ` ${m.dosage}` : '';
      const freq = m.frequency ? `, ${m.frequency}` : '';
      const time = m.time1 ? ` (${t.atTime} ${m.time1})` : '';
      return `  • ${m.name}${dose}${freq}${time}`;
    }).join('\n'));
  }
  if (Array.isArray(d.doctors) && d.doctors.length) {
    parts.push(t.hDoctors + ':\n' + d.doctors.map(doc => {
      const spec = doc.specialty ? ` (${doc.specialty})` : '';
      const next = doc.nextVisit ? `, ${t.hNextVisit} ${doc.nextVisit}` : '';
      return `  • ${doc.name}${spec}${next}`;
    }).join('\n'));
  }
  if (Array.isArray(d.tests) && d.tests.length) {
    parts.push(t.hTests + ':\n' + d.tests.map(tt => {
      const when = tt.date ? ` (${tt.date})` : '';
      return `  • ${tt.name || tt.title || t.hTestFallback}${when}`;
    }).join('\n'));
  }
  if (Array.isArray(d.manipulations) && d.manipulations.length) {
    parts.push(t.hProcedures + ':\n' + d.manipulations.map(m => {
      const when = m.date ? ` (${m.date})` : '';
      return `  • ${m.name || m.title || t.hProcedureFallback}${when}`;
    }).join('\n'));
  }
  if (Array.isArray(d.insurance) && d.insurance.length) {
    parts.push(t.hInsurance + ':\n' + d.insurance.map(ins => {
      const exp = ins.endDate || ins.expires;
      return `  • ${ins.name}${exp ? ', ' + t.hValidUntil + ' ' + exp : ''}`;
    }).join('\n'));
  }
  if (Array.isArray(d.medication_reminders) && d.medication_reminders.length) {
    parts.push(t.hMedReminders + ':\n' + d.medication_reminders.map(r =>
      `  • ${r.title}${r.trigger_at ? ' @ ' + r.trigger_at : ''}`
    ).join('\n'));
  }

  if (parts.length === 0) {
    return {
      text: '', included: false,
      reason: projection.projected ? 'projected_empty' : 'empty_collections',
      chars: 0,
      sub_intent: projection.sub_intent,
      projection: {
        projected: projection.projected,
        sub_intent: projection.sub_intent,
        included_fields: projection.included_fields,
        omitted_fields: projection.omitted_fields,
        dosage_named_medication: projection.dosage_named_medication || null,
      },
    };
  }
  const body = parts.join('\n\n');
  const full = [H[BLOCK.DOMAIN_HEALTH], body].join('\n');
  const budget = BLOCK_BUDGETS[BLOCK.DOMAIN_HEALTH];
  const final = full.length > budget ? full.slice(0, budget - 1) + '…' : full;
  return {
    text: final, included: true, chars: final.length,
    sub_intent: projection.sub_intent,
    projection: {
      projected: projection.projected,
      sub_intent: projection.sub_intent,
      included_fields: projection.included_fields,
      omitted_fields: projection.omitted_fields,
      dosage_named_medication: projection.dosage_named_medication || null,
    },
  };
}

function renderDomainFinance(pack) {
  const fc = pack.finance_context;
  if (!sectionUsable(fc) || !fc.data) {
    return { text: '', included: false, reason: 'empty', chars: 0 };
  }
  const d = fc.data;
  const parts = [];
  const t = L(pack);

  if (Array.isArray(d.income) && d.income.length) {
    parts.push(t.fIncome + ':\n' + d.income.map(it =>
      `  • ${it.name}${it.amount ? ' — ' + it.amount + ' ' + (it.currency || '') : ''}${it.amountPeriod ? '/' + it.amountPeriod : ''}`
    ).join('\n'));
  }
  if (Array.isArray(d.expenses) && d.expenses.length) {
    parts.push(t.fExpenses + ':\n' + d.expenses.map(it =>
      `  • ${it.name}${it.amount ? ' — ' + it.amount + ' ' + (it.currency || '') : ''}${it.amountPeriod ? '/' + it.amountPeriod : ''}`
    ).join('\n'));
  }
  if (Array.isArray(d.credits) && d.credits.length) {
    parts.push(t.fCredits + ':\n' + d.credits.map(c =>
      `  • ${c.name}${c.bank ? ' (' + c.bank + ')' : ''}${c.monthlyPayment ? ', ' + t.fMonthly + ' ' + c.monthlyPayment + ' ' + (c.currency || '') : ''}`
    ).join('\n'));
  }
  if (Array.isArray(d.debts) && d.debts.length) {
    parts.push(t.fDebts + ':\n' + d.debts.map(dd => {
      const dir = dd.direction === 'i_owe' ? t.fIOwe : dd.direction === 'they_owe' ? t.fTheyOwe : '';
      return `  • ${dd.name}${dir ? ' (' + dir + ')' : ''}${dd.amount ? ' — ' + dd.amount + ' ' + (dd.currency || '') : ''}${dd.dueDate ? ', ' + t.fDueBy + ' ' + dd.dueDate : ''}`;
    }).join('\n'));
  }
  if (Array.isArray(d.goals) && d.goals.length) {
    parts.push(t.fGoals + ':\n' + d.goals.map(g =>
      `  • ${g.name}${g.targetAmount ? ' — ' + t.fGoalLabel + ' ' + g.targetAmount + ' ' + (g.currency || '') : ''}${g.deadline ? ', ' + t.fDueBy + ' ' + g.deadline : ''}`
    ).join('\n'));
  }

  if (parts.length === 0) {
    return { text: '', included: false, reason: 'empty_collections', chars: 0 };
  }
  const body = parts.join('\n\n');
  const full = [H[BLOCK.DOMAIN_FINANCE], body].join('\n');
  const budget = BLOCK_BUDGETS[BLOCK.DOMAIN_FINANCE];
  const final = full.length > budget ? full.slice(0, budget - 1) + '…' : full;
  return { text: final, included: true, chars: final.length };
}

function renderDomainProperty(pack) {
  const pc = pack.property_context;
  if (!sectionUsable(pc) || !pc.data) {
    return { text: '', included: false, reason: 'empty', chars: 0 };
  }
  const d = pc.data;
  const parts = [];
  const t = L(pack);

  if (Array.isArray(d.properties) && d.properties.length) {
    parts.push(t.pProperties + ':\n' + d.properties.map(p => {
      const cat = p.category ? ` [${p.category}]` : '';
      const brand = p.brand ? ` ${p.brand}` : '';
      const model = p.model ? ` ${p.model}` : '';
      const reg = p.regNumber ? ` (${p.regNumber})` : '';
      const addr = p.address ? ` ${p.address}` : '';
      return `  • ${p.name}${cat}${brand}${model}${reg}${addr}`;
    }).join('\n'));
  }
  if (Array.isArray(d.services) && d.services.length) {
    parts.push(t.pServices + ':\n' + d.services.map(s => {
      const master = s.master ? ` (${s.master})` : '';
      const phone = s.phone ? `, ${s.phone}` : '';
      const next = s.nextVisit ? `, ${t.pNextVisit} ${s.nextVisit}` : '';
      return `  • ${s.name}${master}${phone}${next}`;
    }).join('\n'));
  }

  if (parts.length === 0) {
    return { text: '', included: false, reason: 'empty_collections', chars: 0 };
  }
  const body = parts.join('\n\n');
  const full = [H[BLOCK.DOMAIN_PROPERTY], body].join('\n');
  const budget = BLOCK_BUDGETS[BLOCK.DOMAIN_PROPERTY];
  const final = full.length > budget ? full.slice(0, budget - 1) + '…' : full;
  return { text: final, included: true, chars: final.length };
}

function renderDomainActivities(pack) {
  const ac = pack.activities_context;
  if (!sectionUsable(ac) || !ac.data) {
    return { text: '', included: false, reason: 'empty', chars: 0 };
  }
  const d = ac.data;
  const parts = [];
  const t = L(pack);

  if (Array.isArray(d.activities) && d.activities.length) {
    parts.push(t.aActivities + ':\n' + d.activities.map(a => {
      const cat = a.category ? ` [${a.category}]` : '';
      const sched = a.scheduleTime ? `, ${a.scheduleTime}` : '';
      const loc = a.location ? `, ${a.location}` : '';
      return `  • ${a.name}${cat}${sched}${loc}`;
    }).join('\n'));
  }
  if (Array.isArray(d.animals) && d.animals.length) {
    parts.push(t.aAnimals + ':\n' + d.animals.map(an => {
      const sp = an.species ? ` (${an.species}${an.breed ? ', ' + an.breed : ''})` : '';
      return `  • ${an.name}${sp}${an.dateOfBirth ? ', ' + t.aBornAbbrev + ' ' + an.dateOfBirth : ''}`;
    }).join('\n'));
  }
  if (Array.isArray(d.projects) && d.projects.length) {
    parts.push(t.aProjects + ':\n' + d.projects.map(p => {
      const st = p.status ? ` [${p.status}]` : '';
      const dl = p.deadline ? `, ${t.aUntil} ${p.deadline}` : '';
      return `  • ${p.name}${st}${dl}`;
    }).join('\n'));
  }

  if (parts.length === 0) {
    return { text: '', included: false, reason: 'empty_collections', chars: 0 };
  }
  const body = parts.join('\n\n');
  const full = [H[BLOCK.DOMAIN_ACTIVITIES], body].join('\n');
  const budget = BLOCK_BUDGETS[BLOCK.DOMAIN_ACTIVITIES];
  const final = full.length > budget ? full.slice(0, budget - 1) + '…' : full;
  return { text: final, included: true, chars: final.length };
}

// Render the recent_purchases section. Deterministic ordering already
// applied in the builder; here we only format. Relative-date phrasing
// uses pack.todayStr via the envelope's window.end (the canonical
// "today" for this build) — never wall-clock.
function renderRecentPurchases(pack) {
  const t = L(pack);
  const rp = pack.recent_purchases;
  if (!sectionUsable(rp) || !rp.data || !Array.isArray(rp.data.items) || rp.data.items.length === 0) {
    return { text: '', included: false, reason: 'empty', chars: 0 };
  }
  const win = rp.data.window || {};
  const today = win.end || null;

  function relLabel(ymd) {
    if (!ymd || typeof ymd !== 'string') return t.rpUnknownDate;
    if (today && ymd === today) return t.rpToday;
    if (today) {
      // Compute days delta via deterministic ymd math (same helper as the builder).
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
      const m2 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(today);
      if (m && m2) {
        const ms1 = Date.UTC(+m[1], +m[2] - 1, +m[3]);
        const ms2 = Date.UTC(+m2[1], +m2[2] - 1, +m2[3]);
        const delta = Math.round((ms2 - ms1) / 86400000);
        if (delta === 1) return t.rpYesterday;
        if (delta > 1)   return t.rpDaysAgo(delta);
      }
    }
    return ymd;
  }

  const lines = rp.data.items.map(p => {
    const item = p.itemName || p.name || '';
    const qty = (p.quantity !== undefined && p.quantity !== null)
      ? ` — ${p.quantity}${p.unit ? ' ' + p.unit : ''}` : '';
    const cat = p.category ? ` [${p.category}]` : '';
    const when = ` (${relLabel(p.purchasedAt)})`;
    const useBy = p.useBy ? `, ${t.rpUseBy} ${p.useBy}`
                : p.expiryDate ? `, ${t.rpUseBy} ${p.expiryDate}`
                : '';
    return `  • ${item}${qty}${cat}${when}${useBy}`;
  });

  const header = `${H[BLOCK.RECENT_PURCHASES]} ${t.rpWindow(win.start || '?', win.end || '?')}`;
  const text = renderListWithBudget(header, lines, BLOCK_BUDGETS[BLOCK.RECENT_PURCHASES], getLang(pack));
  return { text, included: true, chars: text.length };
}

// Render the [RELEVANT_PEOPLE] block from pack.mentioned_people.
// Each line records the source of the resolution (name / alias / role /
// context_reference) so the reader can audit how each person was
// picked. Ambiguous mentions appear with a privacy notice — no
// candidate personal details are leaked. Unresolved mentions appear so
// the model knows it should not invent facts.
function renderRelevantPeople(pack) {
  const t = L(pack);
  const mp = pack && pack.mentioned_people;
  if (!mp || typeof mp !== 'object') {
    return { text: '', included: false, reason: 'no_resolver_output', chars: 0 };
  }
  const resolved = Array.isArray(mp.resolved) ? mp.resolved : [];
  const ambiguous = Array.isArray(mp.ambiguous) ? mp.ambiguous : [];
  const unresolved = Array.isArray(mp.unresolved) ? mp.unresolved : [];
  if (resolved.length === 0 && ambiguous.length === 0 && unresolved.length === 0) {
    return { text: '', included: false, reason: 'empty', chars: 0 };
  }

  const lines = [];
  for (const r of resolved) {
    const src = (t.rpplSource && t.rpplSource[r.resolutionSource]) || r.resolutionSource;
    const conf = Math.round((r.confidence || 0) * 100);
    lines.push(`  • ${r.displayName} — ${src}, ${conf}%`);
  }
  for (const a of ambiguous) {
    lines.push(`  • ${a.mentionText} — ${t.rpplAmbiguous}`);
  }
  for (const u of unresolved) {
    lines.push(`  • ${u.mentionText} — ${t.rpplUnresolved}`);
  }

  const header = `${H[BLOCK.RELEVANT_PEOPLE]} ${t.rpplHeader}:`;
  const text = renderListWithBudget(header, lines, BLOCK_BUDGETS[BLOCK.RELEVANT_PEOPLE], getLang(pack));
  return { text, included: true, chars: text.length };
}

// Render [PERSON_SAFETY_FACTS] from pack.person_safety_facts.items.
// Each fact is annotated [confirmed]; the only fields touched are the
// four in the contract — no phone/email/address/profession/notes can
// reach the prompt through this path. People with no facts in the
// active domain are skipped by the builder; the renderer therefore
// only sees populated items.
function renderPersonSafetyFacts(pack) {
  const t = L(pack);
  const psf = pack && pack.person_safety_facts;
  if (!psf || !Array.isArray(psf.items) || psf.items.length === 0) {
    return { text: '', included: false, reason: 'empty', chars: 0 };
  }

  const lines = [];
  for (const item of psf.items) {
    if (!item || !Array.isArray(item.facts) || item.facts.length === 0) continue;
    for (const f of item.facts) {
      // Strictly render ONLY the four public fields + a fixed
      // confirmed annotation. Nothing else leaks.
      lines.push(`  • ${item.displayName} [${item.domain}]: ${f.factType} = ${f.value} [${t.psfConfirmed}]`);
    }
  }
  if (lines.length === 0) {
    return { text: '', included: false, reason: 'empty', chars: 0 };
  }
  const header = `${H[BLOCK.PERSON_SAFETY_FACTS]} ${t.psfHeader}:`;
  const text = renderListWithBudget(header, lines, BLOCK_BUDGETS[BLOCK.PERSON_SAFETY_FACTS], getLang(pack));
  return { text, included: true, chars: text.length };
}

// Render [TARGETED_RELATIONSHIPS] from pack.targeted_relationships.people.
// Each line clearly shows where the inclusion came from
// (origin person + relationship type + inclusion reason), preserving the
// audit trail the spec requires.
function renderTargetedRelationships(pack) {
  const t = L(pack);
  const tr = pack && pack.targeted_relationships;
  if (!tr || !Array.isArray(tr.people) || tr.people.length === 0) {
    return { text: '', included: false, reason: 'empty', chars: 0 };
  }
  // Look up origin display names from mentioned_people.resolved so the
  // line reads "X (via Y, sibling)" rather than just origin IDs.
  const originDisplayById = new Map();
  const mp = pack.mentioned_people;
  if (mp && Array.isArray(mp.resolved)) {
    for (const r of mp.resolved) {
      if (r && r.personId) originDisplayById.set(r.personId, r.displayName || r.personId);
    }
  }
  const lines = tr.people.map(p => {
    const originName = originDisplayById.get(p.originPersonId) || p.originPersonId;
    return `  • ${p.displayName} — ${t.trgVia} ${originName}, ${p.relationshipType} (${p.inclusionReason})`;
  });
  const header = `${H[BLOCK.TARGETED_RELATIONSHIPS]} ${t.trgHeader}:`;
  const text = renderListWithBudget(header, lines, BLOCK_BUDGETS[BLOCK.TARGETED_RELATIONSHIPS], getLang(pack));
  return { text, included: true, chars: text.length };
}

function renderWeakHints(pack) {
  const mf = pack.memory_facts;
  if (!sectionUsable(mf) || !mf.data || !Array.isArray(mf.data.facts)) {
    return { text: '', included: false, reason: 'empty', chars: 0 };
  }
  const weak = mf.data.facts
    .filter(f => f.category === 'inferred' || f.category === 'unknown' || f.confidence_bucket === 'low' || f.confidence_bucket === 'unknown')
    .slice(0, 10)
    .map(f => `  • [${f.category}/${f.confidence_bucket}] ${f.text}`);
  if (weak.length === 0) {
    return { text: '', included: false, reason: 'none', chars: 0 };
  }
  const lang = getLang(pack);
  const tag = 'Weak / low-confidence hints — DO NOT treat as confirmed:';
  const text = renderListWithBudget(
    H[BLOCK.WEAK_HINTS] + '\n' + tag,
    weak,
    BLOCK_BUDGETS[BLOCK.WEAK_HINTS],
    lang,
  );
  return { text, included: true, chars: text.length };
}

function renderMissingInfo(pack) {
  const lang = getLang(pack);
  const items = new Set();
  if (Array.isArray(pack.missing_information)) {
    for (const m of pack.missing_information) items.add(String(m));
  }
  // Derived missing-info from failed REQUIRED sections (owner_profile,
  // people, calendar_context, reminders are considered required for
  // typical answers).
  const REQUIRED = ['owner_profile', 'people', 'calendar_context', 'reminders'];
  for (const name of REQUIRED) {
    const sec = pack[name];
    if (!isEnvelope(sec)) continue;
    if (sec.data === null || sec.warning && /_builder_failed|missing_ctx/.test(sec.warning)) {
      items.add(`${name}_unavailable`);
    }
  }
  // Empty RAG corpus: not "missing" — it's "no documents indexed yet".
  // Surface it so the LLM can offer to use uploads, but mark as informational.
  const rag = pack.rag_evidence;
  if (isEnvelope(rag) && rag.warning === 'rag_no_documents_indexed') {
    items.add('rag_corpus_empty');
  }

  if (items.size === 0) {
    return { text: '', included: false, reason: 'none', chars: 0 };
  }
  const tag = 'Information PAiERA does not have / could not retrieve:';
  const lines = [...items].sort().map(i => '  • ' + i);
  const text = renderListWithBudget(
    H[BLOCK.MISSING_INFO] + '\n' + tag,
    lines,
    BLOCK_BUDGETS[BLOCK.MISSING_INFO],
    lang,
  );
  return { text, included: true, chars: text.length };
}

function hasUsefulHealth(pack) {
  const hc = pack.health_context;
  if (!sectionUsable(hc) || !hc.data) return false;
  const d = hc.data;
  return ['medications', 'doctors', 'tests', 'manipulations', 'insurance', 'medication_reminders']
    .some(k => Array.isArray(d[k]) && d[k].length > 0);
}
function hasUsefulFinance(pack) {
  const fc = pack.finance_context;
  if (!sectionUsable(fc) || !fc.data) return false;
  const d = fc.data;
  return ['income', 'expenses', 'credits', 'debts', 'goals']
    .some(k => Array.isArray(d[k]) && d[k].length > 0);
}

function renderSafetyLimits(pack) {
  const lang = getLang(pack);
  const lines = [];
  const intentKind = (pack && pack.detected_intent && pack.detected_intent.kind) || null;
  const subIntent = healthProjector.detectHealthSubIntent((pack && pack.user_message) || '');
  const isHealthIntent = healthProjector.HEALTH_PROJECTION_INTENTS.has(intentKind);
  const hasSpecificHealthSubIntent = subIntent !== 'generic_health';

  // Emit health safety rules when EITHER the broad intent is health-class
  // OR a specific health sub-intent was detected from the message
  // (conversation + medication keyword path) OR there is real health
  // data the LLM might reference.
  if (hasUsefulHealth(pack) || isHealthIntent || hasSpecificHealthSubIntent) {
    lines.push(...SAFETY_HEALTH_TEXT[lang]);
  }
  // 8.3.1 — extra symptom safety: fire on any symptom_query OR on
  // generic_health under a health-class broad intent (still ambiguous).
  const symptomLike =
    subIntent === 'symptom_query' ||
    (subIntent === 'generic_health' && isHealthIntent);
  if (symptomLike) {
    lines.push(...SAFETY_SYMPTOM_TEXT[lang]);
  }
  if (hasUsefulFinance(pack)) lines.push(...SAFETY_FINANCE_TEXT[lang]);
  if (lines.length === 0) {
    return { text: '', included: false, reason: 'no_safety_domain_present', chars: 0 };
  }
  const text = [H[BLOCK.SAFETY_LIMITS], ...lines].join('\n');
  return { text, included: true, chars: text.length };
}

function renderAnswerRules(pack) {
  const lang = getLang(pack);
  const lines = [...ANSWER_RULES_TEXT[lang]];
  // Commit 5 + matcher: when the proactive-safety chain holds, append
  //   (1) the explicit confirmed-conflicts list — one bullet per
  //       (personId, factType, restrictionValue) where the matcher
  //       returned verdict='conflict'
  //   (2) the proactive rule that scopes the warning to that list
  // This makes the rule's scope visible to the model — it cannot
  // re-use unmatched restrictions from [PERSON_SAFETY_FACTS].
  // Anti-warning suppression rule: when food_context is active, PSF
  // has items, and the matcher found NO confirmed conflicts, tell the
  // model explicitly not to proactively warn. Without this the model
  // spontaneously cites visible PSF facts in a purchase context (per
  // the behavioural validation: normal cake + fish → 3/3 spontaneous
  // fish mentions). This makes the matcher's no_conflict / unknown
  // verdicts effective at the model layer.
  if (pack && pack.food_context && pack.food_context.active &&
      !pack.proactive_safety_active &&
      pack.person_safety_facts && Array.isArray(pack.person_safety_facts.items) &&
      pack.person_safety_facts.items.length > 0) {
    const t = L(pack);
    if (t && t.arNoConflictSuppression) lines.push(t.arNoConflictSuppression);
  }
  if (pack && pack.proactive_safety_active) {
    const t = L(pack);
    if (t && t.arProactiveConflictsHeader && t.arProactiveConflictItem &&
        pack.food_compatibility && Array.isArray(pack.food_compatibility.items)) {
      // Build a personId → displayName map from PSF so the rule shows
      // names, not opaque ids. PSF is canonical and untouched by the
      // matcher.
      const displayById = new Map();
      const psfItems = (pack.person_safety_facts && Array.isArray(pack.person_safety_facts.items))
        ? pack.person_safety_facts.items : [];
      for (const it of psfItems) displayById.set(it.personId, it.displayName);

      const conflicts = pack.food_compatibility.items
        .filter(i => i.verdict === 'conflict')
        // Deterministic ordering: by personId ASC, then factType ASC,
        // then restrictionValue ASC.
        .sort((a, b) => {
          if (a.personId !== b.personId) return a.personId.localeCompare(b.personId);
          if (a.factType !== b.factType) return a.factType.localeCompare(b.factType);
          return String(a.restrictionValue).localeCompare(String(b.restrictionValue));
        });

      if (conflicts.length > 0) {
        lines.push(t.arProactiveConflictsHeader);
        for (const c of conflicts) {
          lines.push(t.arProactiveConflictItem(
            displayById.get(c.personId) || c.personId,
            c.factType, c.restrictionValue, c.matchedTerms || []));
        }
      }
    }
    if (t && t.arProactiveSafety) lines.push(t.arProactiveSafety);
  }
  const text = [H[BLOCK.ANSWER_RULES], ...lines].join('\n');
  return { text, included: true, chars: text.length };
}

function renderHistory(pack, history) {
  if (!Array.isArray(history) || history.length === 0) {
    return { text: '', included: false, reason: 'none', chars: 0 };
  }
  const t = L(pack);
  const lines = history.map(m => `${m.role === 'user' ? t.speakerOwner : t.speakerAssistant}: ${m.content}`);
  const text = renderListWithBudget(
    H[BLOCK.HISTORY],
    lines,
    BLOCK_BUDGETS[BLOCK.HISTORY],
    getLang(pack),
  );
  return { text, included: true, chars: text.length };
}

function renderNow(pack, now) {
  if (!now || typeof now !== 'object') {
    return { text: '', included: false, reason: 'no_now_ctx', chars: 0 };
  }
  const pieces = [];
  if (now.timeStr) pieces.push(now.timeStr);
  if (now.tz) pieces.push(now.tz);
  if (now.wd) pieces.push(now.wd);
  if (now.dateStr) pieces.push(now.dateStr);
  const text = `${H[BLOCK.NOW]} ${pieces.join(', ')}`;
  return { text, included: true, chars: text.length };
}

function renderUserMessage(pack) {
  const msg = pack.user_message || '';
  const text = `${H[BLOCK.USER_MESSAGE]}\n${msg}`;
  return { text, included: true, chars: text.length };
}

// ─────────────────────────────────────────────────────────────────────
// Public entry point.
// ─────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────
// Commit 8.3 — evidence relevance guard.
//
// Intent-aware allow-list of OPTIONAL domain blocks. SYSTEM_RULES,
// INTENT, HARD_FACTS, MISSING_INFO, SAFETY_LIMITS, ANSWER_RULES,
// HISTORY, NOW and USER_MESSAGE are always rendered regardless of
// intent — they carry identity, policy and the question itself.
//
// Everything else is gated. A block that's allowed but empty still
// skips at the renderer level with its own `reason: 'empty'`. A
// block that's relevant but truthfully missing surfaces through
// MISSING_INFO so the model doesn't silently invent.
// ─────────────────────────────────────────────────────────────────────

const OPTIONAL_BLOCKS = new Set([
  BLOCK.CALENDAR, BLOCK.REMINDERS, BLOCK.MEMORY_FACTS,
  BLOCK.RAG_EVIDENCE, BLOCK.WEAK_HINTS,
  BLOCK.DOMAIN_HEALTH, BLOCK.DOMAIN_FINANCE,
  BLOCK.DOMAIN_PROPERTY, BLOCK.DOMAIN_ACTIVITIES,
  // RECENT_PURCHASES is gated optional; no intent allows it until
  // Commit 5 (food-context routing) lands.
  BLOCK.RECENT_PURCHASES,
  // RELEVANT_PEOPLE is gated optional too — surfaced only when the
  // active domain (Commit 5) admits person evidence.
  BLOCK.RELEVANT_PEOPLE,
  // PERSON_SAFETY_FACTS is domain-keyed structured evidence about the
  // resolved people. Gated optional; no intent admits it until Commit 5.
  BLOCK.PERSON_SAFETY_FACTS,
  // TARGETED_RELATIONSHIPS is the Commit-4 single-edge expansion of an
  // already-resolved anchor. Gated optional; admitted by Commit 5.
  BLOCK.TARGETED_RELATIONSHIPS,
]);

const ALLOWED_BY_INTENT = Object.freeze({
  date_time:        new Set(),
  identity:         new Set(),
  owner_creator:    new Set(),
  owner_name:       new Set(),
  owner_dob_query:  new Set(),
  family_dob:       new Set([BLOCK.CALENDAR]),
  today_plan: new Set([
    BLOCK.CALENDAR, BLOCK.REMINDERS, BLOCK.MEMORY_FACTS,
    BLOCK.DOMAIN_HEALTH, BLOCK.DOMAIN_FINANCE,
    BLOCK.DOMAIN_PROPERTY, BLOCK.DOMAIN_ACTIVITIES,
    BLOCK.WEAK_HINTS,
  ]),
  meeting:          new Set([BLOCK.CALENDAR, BLOCK.REMINDERS]),
  day_recap:        new Set([BLOCK.CALENDAR, BLOCK.REMINDERS]),
  attention:        new Set([BLOCK.CALENDAR, BLOCK.REMINDERS]),
  when_event:       new Set([BLOCK.CALENDAR, BLOCK.REMINDERS, BLOCK.DOMAIN_HEALTH]),
  emergency:        new Set([BLOCK.DOMAIN_HEALTH, BLOCK.MEMORY_FACTS]),
  medical_advice:   new Set([BLOCK.DOMAIN_HEALTH, BLOCK.MEMORY_FACTS]),
  health_query:     new Set([BLOCK.DOMAIN_HEALTH, BLOCK.MEMORY_FACTS]),
  financial_advice: new Set([BLOCK.DOMAIN_FINANCE]),
  conversation: new Set([
    BLOCK.MEMORY_FACTS, BLOCK.RAG_EVIDENCE, BLOCK.WEAK_HINTS,
  ]),
});

// Keyword overrides — for `conversation` intent only. Surface terms in
// the user message can promote specific blocks back into the prompt
// without changing the intent enum. Examples: "when is Inese's
// birthday?" routes to family_dob, but "whose birthday is coming up?"
// stays conversation while still needing the 30-day birthday horizon.
const CONVERSATION_KEYWORD_GATES = Object.freeze([
  { re: /birthday/i,
    allow: [BLOCK.CALENDAR] },
  { re: /reminder/i,
    allow: [BLOCK.REMINDERS] },
  { re: /(?:calendar|schedule)/i,
    allow: [BLOCK.CALENDAR] },
  { re: /(?:medication|pill|dose)/i,
    allow: [BLOCK.DOMAIN_HEALTH] },
  { re: /(?:finance|invest|credit|mortgage|debt|salary)/i,
    allow: [BLOCK.DOMAIN_FINANCE] },
  { re: /(?:car|auto|apartment|property|service)/i,
    allow: [BLOCK.DOMAIN_PROPERTY] },
  { re: /(?:project|sport|pet|cat|dog)/i,
    allow: [BLOCK.DOMAIN_ACTIVITIES] },
  { re: /(?:file|document|pdf)/i,
    allow: [BLOCK.RAG_EVIDENCE] },
]);

function computeAllowedBlocks(pack) {
  const kind = (pack && pack.detected_intent && pack.detected_intent.kind) || 'conversation';
  const baseSet = ALLOWED_BY_INTENT[kind] || ALLOWED_BY_INTENT.conversation;
  const out = new Set(baseSet);
  if (kind === 'conversation') {
    const msg = pack.user_message || '';
    for (const gate of CONVERSATION_KEYWORD_GATES) {
      if (gate.re.test(msg)) {
        for (const b of gate.allow) out.add(b);
      }
    }
  }
  // Commit 5: food-context route. When the detector flagged the
  // current turn (or its bounded follow-up) as a food-purchase
  // context, admit three narrow safety-warning blocks. Each block
  // still self-skips when its envelope is empty.
  //
  // RECENT_PURCHASES is deliberately NOT admitted here. The current
  // recent_purchases builder is category-agnostic: it returns every
  // PURCHASE row in the 7-day window — including household / other
  // categories — which would leak unrelated items into a food-safety
  // prompt (e.g. "hammer [household]" rendered next to person allergy
  // facts). Until the builder grows a domain filter, this block stays
  // closed under the food gate per the validation guidance:
  //   "If it currently admits all recent purchases, keep that block
  //    closed rather than expanding this commit."
  if (pack && pack.food_context && pack.food_context.active) {
    out.add(BLOCK.RELEVANT_PEOPLE);
    out.add(BLOCK.PERSON_SAFETY_FACTS);
    out.add(BLOCK.TARGETED_RELATIONSHIPS);
  }
  return out;
}

function gatedRender(blockName, allowedBlocks, originalRender) {
  if (OPTIONAL_BLOCKS.has(blockName) && !allowedBlocks.has(blockName)) {
    return { text: '', included: false, reason: 'irrelevant_to_intent', chars: 0 };
  }
  return originalRender();
}

function assemblePrompt(pack, options = {}) {
  if (!pack || typeof pack !== 'object') {
    throw new Error('assemblePrompt: pack is required');
  }

  const calendarToday = pack && pack.calendar_context && pack.calendar_context.data
    ? (pack.calendar_context.data.today || [])
    : [];

  // Decide once, up front, which OPTIONAL blocks the intent allows.
  // Renderers for those blocks still run normally; the gate only
  // short-circuits when the block isn't relevant.
  const allowed = computeAllowedBlocks(pack);

  // Block order — stable across all packs.
  const renderers = [
    [BLOCK.SYSTEM_RULES,      () => renderSystemRules(pack)],
    [BLOCK.INTENT,            () => renderIntent(pack)],
    [BLOCK.HARD_FACTS,        () => renderHardFacts(pack)],
    [BLOCK.CALENDAR,          () => gatedRender(BLOCK.CALENDAR, allowed, () => renderCalendar(pack))],
    [BLOCK.REMINDERS,         () => gatedRender(BLOCK.REMINDERS, allowed, () => renderReminders(pack, calendarToday))],
    [BLOCK.MEMORY_FACTS,      () => gatedRender(BLOCK.MEMORY_FACTS, allowed, () => renderMemoryFacts(pack))],
    [BLOCK.RAG_EVIDENCE,      () => gatedRender(BLOCK.RAG_EVIDENCE, allowed, () => renderRagEvidence(pack))],
    [BLOCK.DOMAIN_HEALTH,     () => gatedRender(BLOCK.DOMAIN_HEALTH, allowed, () => renderDomainHealth(pack))],
    [BLOCK.DOMAIN_FINANCE,    () => gatedRender(BLOCK.DOMAIN_FINANCE, allowed, () => renderDomainFinance(pack))],
    [BLOCK.DOMAIN_PROPERTY,   () => gatedRender(BLOCK.DOMAIN_PROPERTY, allowed, () => renderDomainProperty(pack))],
    [BLOCK.DOMAIN_ACTIVITIES, () => gatedRender(BLOCK.DOMAIN_ACTIVITIES, allowed, () => renderDomainActivities(pack))],
    [BLOCK.RECENT_PURCHASES,  () => gatedRender(BLOCK.RECENT_PURCHASES, allowed, () => renderRecentPurchases(pack))],
    [BLOCK.RELEVANT_PEOPLE,   () => gatedRender(BLOCK.RELEVANT_PEOPLE, allowed, () => renderRelevantPeople(pack))],
    [BLOCK.PERSON_SAFETY_FACTS, () => gatedRender(BLOCK.PERSON_SAFETY_FACTS, allowed, () => renderPersonSafetyFacts(pack))],
    [BLOCK.TARGETED_RELATIONSHIPS, () => gatedRender(BLOCK.TARGETED_RELATIONSHIPS, allowed, () => renderTargetedRelationships(pack))],
    [BLOCK.WEAK_HINTS,        () => gatedRender(BLOCK.WEAK_HINTS, allowed, () => renderWeakHints(pack))],
    [BLOCK.MISSING_INFO,      () => renderMissingInfo(pack)],
    [BLOCK.SAFETY_LIMITS,     () => renderSafetyLimits(pack)],
    [BLOCK.ANSWER_RULES,      () => renderAnswerRules(pack)],
    [BLOCK.HISTORY,           () => renderHistory(pack, options.history)],
    [BLOCK.NOW,               () => renderNow(pack, options.now)],
    [BLOCK.USER_MESSAGE,      () => renderUserMessage(pack)],
  ];

  const blocks = {};
  const sections = [];
  for (const [name, fn] of renderers) {
    let result;
    try {
      result = fn();
    } catch (e) {
      result = { text: '', included: false, reason: `renderer_threw: ${e.message}`, chars: 0 };
    }
    blocks[name] = result;
    if (result.included && result.text) sections.push(result.text);
  }

  const prompt = sections.join('\n\n');

  // 8.3.1 — expose the detected health sub-intent for observability.
  // Surface only when the projector actually engaged (a specific
  // sub-intent fired, or generic_health under a health-class intent);
  // otherwise return null so callers can tell the difference between
  // "projection ran" and "pass-through, full DOMAIN_HEALTH".
  const intentKindFinal = (pack && pack.detected_intent && pack.detected_intent.kind) || null;
  const subIntentDetected = healthProjector.detectHealthSubIntent((pack && pack.user_message) || '');
  const isHealthClass = healthProjector.HEALTH_PROJECTION_INTENTS.has(intentKindFinal);
  const projectorEngaged = subIntentDetected !== 'generic_health' || isHealthClass;
  const healthSubIntent = projectorEngaged ? subIntentDetected : null;

  return {
    prompt,
    blocks,
    total_chars: prompt.length,
    allowed_blocks: [...allowed],
    health_sub_intent: healthSubIntent,
  };
}

// Alias matching the spec's alternative naming.
const buildPromptFromEvidencePack = assemblePrompt;

module.exports = {
  assemblePrompt,
  buildPromptFromEvidencePack,
  BLOCK,
  H,
  BLOCK_BUDGETS,
  LABELS,
  getDataLang,
  SYSTEM_RULES_TEXT,
  ANSWER_RULES_TEXT,
  SAFETY_HEALTH_TEXT,
  SAFETY_SYMPTOM_TEXT,
  SAFETY_FINANCE_TEXT,
  // Relevance-guard internals exposed for unit tests.
  OPTIONAL_BLOCKS,
  ALLOWED_BY_INTENT,
  CONVERSATION_KEYWORD_GATES,
  computeAllowedBlocks,
  // 8.3.1 — health projector re-exported so tests / debug code can
  // run the detector without a duplicate import.
  healthProjector,
};
