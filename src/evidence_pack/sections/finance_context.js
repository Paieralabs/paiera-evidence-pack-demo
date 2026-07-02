/**
 * Evidence Pack section — finance_context.
 *
 * Structured projection of FINANCE entities. FACT-ONLY: no investment
 * advice, no buy/sell recommendations, no tax conclusions, no
 * interpretation. Free-text notes are passed through trimmed; the
 * builder never paraphrases.
 *
 * Sub-collections (mirror FINANCE categories):
 *   • income    — name, amount, currency, period, source, payday
 *   • expenses  — name, amount, currency, period, payment_day, type
 *   • credits   — bank, amount, term, monthly payment, interest, payment_day
 *   • goals     — target, saved, currency, deadline, priority
 *   • debts     — direction (i_owe/they_owe), counterparty, amount,
 *                 currency, due_date. Only `status != 'closed'` rows
 *                 surface here; closed debts are noise.
 *
 * Sort:
 *   • credits / debts / goals: by deadline / due_date ASC (NULLs last)
 *   • income / expenses: by name ASC for stability
 *
 * Confidence:
 *   • 'high' on a clean DB read regardless of how many entries exist.
 *   • Per-entity confidence is not surfaced — these are recorded facts.
 */

'use strict';

const { emptyEnvelope } = require('../schema');

const MAX_PER_SUBCOLLECTION = 100;
const MAX_NOTE_CHARS = 300;

const FIELD_WHITELIST = {
  income: [
    'name', 'incomeType', 'source', 'amount', 'currency', 'amountPeriod', 'payDay', 'notes',
  ],
  expenses: [
    'name', 'expenseType', 'amount', 'currency', 'amountPeriod', 'paymentDay', 'notes',
  ],
  credits: [
    'name', 'creditType', 'bank', 'totalAmount', 'currency',
    'monthlyPayment', 'monthlyPaymentCurrency',
    'loanTermYears', 'paymentDay', 'paymentDate',
    'startDate', 'downPayment', 'interestRate', 'lastPayment', 'notes',
  ],
  goals: [
    'name', 'goalType', 'targetAmount', 'savedAmount', 'currency',
    'deadline', 'priority', 'notes',
  ],
  debts: [
    'name', 'direction', 'counterparty', 'amount', 'currency',
    'dueDate', 'status', 'notes',
  ],
};

function trimNote(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!t) return null;
  if (t.length <= MAX_NOTE_CHARS) return t;
  return t.slice(0, MAX_NOTE_CHARS - 1) + '…';
}

function projectEntity(category, id, name, parsed) {
  const allow = FIELD_WHITELIST[category] || [];
  const out = { id, name };
  for (const key of allow) {
    const v = parsed && parsed[key];
    if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) continue;
    if (key === 'notes') {
      const trimmed = trimNote(String(v));
      if (trimmed) out[key] = trimmed;
    } else {
      out[key] = v;
    }
  }
  return out;
}

function sortByDate(items, dateField) {
  return items.sort((a, b) => {
    const aVal = a[dateField] || '￿';
    const bVal = b[dateField] || '￿';
    return String(aVal).localeCompare(String(bVal));
  });
}

function sortByName(items) {
  return items.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
}

async function build(ctx) {
  const startedAt = Date.now();
  const dal = ctx.dal;

  try {
    const rows = dal.db.prepare(`
      SELECT id, name, category, data
      FROM entities
      WHERE type = 'FINANCE'
      LIMIT ?
    `).all(MAX_PER_SUBCOLLECTION * 5);

    const sub = {
      income: [],
      expenses: [],
      credits: [],
      goals: [],
      debts: [],
    };
    let parseFailures = 0;
    let closedDebtsSuppressed = 0;

    for (const r of rows) {
      const cat = r.category;
      if (!sub[cat]) continue;
      if (sub[cat].length >= MAX_PER_SUBCOLLECTION) continue;

      let parsed = {};
      try { parsed = r.data ? JSON.parse(r.data) : {}; } catch (_) { parseFailures++; }

      // Closed debts are noise — skip but count them so prompt assembler
      // can disclose "N closed debts hidden" if needed.
      if (cat === 'debts' && parsed.status === 'closed') {
        closedDebtsSuppressed++;
        continue;
      }

      sub[cat].push(projectEntity(cat, r.id, r.name, parsed));
    }

    // Deterministic sort per sub-collection.
    sortByName(sub.income);
    sortByName(sub.expenses);
    sortByDate(sub.credits, 'paymentDate');
    sortByDate(sub.goals, 'deadline');
    sortByDate(sub.debts, 'dueDate');

    const warnings = [];
    if (parseFailures > 0) warnings.push(`finance_data_parse_failed=${parseFailures}`);
    if (closedDebtsSuppressed > 0) warnings.push(`closed_debts_suppressed=${closedDebtsSuppressed}`);

    return {
      data: sub,
      source: 'db_entities',
      build_ms: Date.now() - startedAt,
      confidence: 'high',
      max_items: MAX_PER_SUBCOLLECTION,
      warning: warnings.length > 0 ? warnings.join('; ') : null,
    };
  } catch (e) {
    return {
      ...emptyEnvelope({ source: 'db_entities', warning: 'finance_context_builder_failed: ' + e.message }),
    };
  }
}

module.exports = {
  build,
  MAX_PER_SUBCOLLECTION,
  MAX_NOTE_CHARS,
  FIELD_WHITELIST,
};
