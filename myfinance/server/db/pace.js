/**
 * Month-to-date pace — "are we spending more than usual by this day of the month?"
 *
 * Compares this month's expenses up to a cutoff day with the same days of the
 * previous months, and projects where the month will end.
 *
 *   - The yardstick is the MEDIAN of the last (up to) 12 months: one holiday
 *     month drags an average up, it barely moves a median.
 *   - "Normal" is a range (the middle half of the months, p25–p75), so a few
 *     hundred shekels either way is not reported as a deviation.
 *   - The cutoff is the last full day covered by a sync — the day before the
 *     latest one — not today: days nobody synced would look like savings.
 *   - The first month in the database is left out: the first sync reaches six
 *     months back from the day it ran, so that month starts in the middle.
 *
 * What counts matches the Insights page and the MCP tools: included accounts
 * only, no transfers or excluded categories, negative amounts in non-income
 * categories, attributed by transaction date.
 */

import { notExcludedSql } from './subaccounts.js'
import { median, quantile, addMonths } from './insights.js'
import { todayYmd } from './card-charges.js'

const MAX_MONTHS = 12
const MIN_MONTHS = 3
const DRIVER_MIN = 100       // ignore category gaps smaller than this (₪)
const DRIVERS_PER_SIDE = 3

/** 'YYYY-MM-DD' one day earlier. */
function previousDay(ymd) {
  const [y, m, d] = ymd.split('-').map(Number)
  return todayYmd(new Date(y, m - 1, d - 1))
}

/**
 * @returns {object} { status, ... } where status is
 *   'no-sync'     no included account was ever synced
 *   'stale'       the last full synced day is before this month (or it's the 1st)
 *   'no-history'  fewer than 3 full months to compare with
 *   'below' | 'normal' | 'above'   the comparison itself
 */
export function monthToDatePace(db, { now = new Date() } = {}) {
  const today = todayYmd(now)
  const month = today.slice(0, 7)

  const accounts = db.prepare(`
    SELECT name, substr(last_scraped, 1, 10) AS synced
    FROM accounts WHERE include_in_totals = 1 AND enabled = 1
  `).all()
  const lastSync = accounts.map(a => a.synced).filter(Boolean).sort().at(-1) || null
  if (!lastSync) return { status: 'no-sync', month }

  // Accounts that missed the latest sync: their recent spending isn't in yet.
  const behind = accounts.filter(a => !a.synced || a.synced < lastSync)
    .map(a => ({ name: a.name, synced: a.synced }))

  const cutoff = previousDay(lastSync < today ? lastSync : today)
  if (cutoff.slice(0, 7) !== month) return { status: 'stale', month, lastSync, behind }
  const day = Number(cutoff.slice(8, 10))

  const rows = db.prepare(`
    SELECT substr(t.date, 1, 7) AS month, t.category,
           SUM(CASE WHEN CAST(substr(t.date, 9, 2) AS INTEGER) <= ? THEN -t.amount ELSE 0 END) AS toDate,
           SUM(-t.amount) AS full
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    WHERE a.include_in_totals = 1
      AND ${notExcludedSql('t.account_id', 't.account_number')}
      AND t.is_transfer = 0
      AND t.amount < 0
      AND t.category NOT IN (SELECT name FROM categories WHERE is_excluded = 1 OR is_income = 1)
      AND substr(t.date, 1, 7) <= ?
    GROUP BY 1, 2
  `).all(day, month)

  const firstMonth = rows.map(r => r.month).sort()[0]
  const totals = new Map()       // month → { toDate, full }
  const byCategory = new Map()   // category → Map(month → toDate)
  for (const r of rows) {
    const t = totals.get(r.month) || { toDate: 0, full: 0 }
    t.toDate += r.toDate; t.full += r.full
    totals.set(r.month, t)
    if (!byCategory.has(r.category)) byCategory.set(r.category, new Map())
    byCategory.get(r.category).set(r.month, r.toDate)
  }

  const months = Array.from({ length: MAX_MONTHS }, (_, i) => addMonths(month, i - MAX_MONTHS))
    .filter(m => totals.has(m) && m !== firstMonth)
  const actual = totals.get(month)?.toDate || 0
  const base = { month, day, cutoff, lastSync, behind, actual, monthsCount: months.length }
  if (months.length < MIN_MONTHS) return { status: 'no-history', ...base }

  const past = months.map(m => totals.get(m))
  const toDate = past.map(p => p.toDate)
  const rest = past.map(p => p.full - p.toDate)
  const typical = median(toDate)
  const low = quantile(toDate, 0.25)
  const high = quantile(toDate, 0.75)

  // Which categories explain the gap: each one against its own median by this day.
  const gaps = [...byCategory].map(([category, perMonth]) => {
    const spent = perMonth.get(month) || 0
    const usual = median(months.map(m => perMonth.get(m) || 0))
    return { category, actual: spent, typical: usual, diff: spent - usual }
  }).filter(g => Math.abs(g.diff) >= DRIVER_MIN)

  return {
    status: actual > high ? 'above' : actual < low ? 'below' : 'normal',
    ...base,
    typical, low, high,
    diff: actual - typical,
    diffPct: typical > 0 ? (actual - typical) / typical : null,
    forecast: {
      total: actual + median(rest),
      low: actual + quantile(rest, 0.25),
      high: actual + quantile(rest, 0.75),
      typicalMonth: median(past.map(p => p.full)),
    },
    drivers: {
      more: gaps.filter(g => g.diff > 0).sort((a, b) => b.diff - a.diff).slice(0, DRIVERS_PER_SIDE),
      less: gaps.filter(g => g.diff < 0).sort((a, b) => a.diff - b.diff).slice(0, DRIVERS_PER_SIDE),
    },
  }
}
