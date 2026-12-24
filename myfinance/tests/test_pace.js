/**
 * Tests for the month-to-date pace card (db/pace.js). In-memory DB, fake data.
 *
 * Run with:  node tests/test_pace.js
 */

import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert'
import { SCHEMA_SQL } from '../server/db/schema.js'
import { saveAccountTransactions } from '../server/db/save-transactions.js'
import { seedCategories } from '../server/db/categories.js'
import { monthToDatePace } from '../server/db/pace.js'

let passed = 0, failed = 0
function test(name, fn) {
  try { fn(); passed++; console.log(`  PASS  ${name}`) }
  catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.stack.split('\n').slice(0, 3).join('\n        ')}`) }
}

const NOW = new Date(2026, 8, 13)      // 13 Sep 2026
const account = { id: 1, name: 'Card', source: 'max', owner: 'Me' }

function freshDb(lastSync = '2026-09-13 09:00:00') {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA_SQL)
  db.prepare(`INSERT INTO accounts (id, name, source, owner, credentials, include_in_totals, last_scraped) VALUES (1,'Card','max','Me','x',1,?)`).run(lastSync)
  seedCategories(db)
  db.prepare(`INSERT OR IGNORE INTO categories (name, is_income) VALUES ('הכנסות', 1)`).run()
  return db
}
function txn(date, amount, category = 'מזון', description = 'חנות') {
  const iso = `${date}T00:00:00.000Z`
  return { type: 'normal', date: iso, processedDate: iso, originalAmount: amount, originalCurrency: 'ILS',
           chargedAmount: amount, chargedCurrency: 'ILS', description, status: 'completed', category }
}
const save = (db, txns) => saveAccountTransactions(account, { accountNumber: '1', txns }, db)

/** March is the partial first month; Apr–Aug spend 1000..5000 by day 5 and 700 on day 20. */
function history(db) {
  save(db, [txn('2026-03-20', -9999)])
  ;['04', '05', '06', '07', '08'].forEach((m, i) =>
    save(db, [txn(`2026-${m}-05`, -1000 * (i + 1)), txn(`2026-${m}-20`, -700, 'רכב')]))
}

console.log('\nMonth-to-date pace tests:')

test('compares with the median and range of the same days; first month is skipped', () => {
  const db = freshDb(); history(db)
  save(db, [txn('2026-09-04', -3500)])
  const r = monthToDatePace(db, { now: NOW })
  assert.strictEqual(r.cutoff, '2026-09-12')
  assert.strictEqual(r.monthsCount, 5)
  assert.deepStrictEqual([r.typical, r.low, r.high, r.diff], [3000, 2000, 4000, 500])
  assert.strictEqual(r.status, 'normal')
  assert.strictEqual(r.forecast.total, 4200)          // 3500 + the usual 700 later on
  assert.strictEqual(r.forecast.typicalMonth, 3700)
})

test('above and below the normal range', () => {
  for (const [spent, status] of [[4500, 'above'], [1500, 'below'], [4000, 'normal'], [2000, 'normal']]) {
    const db = freshDb(); history(db)
    save(db, [txn('2026-09-04', -spent)])
    assert.strictEqual(monthToDatePace(db, { now: NOW }).status, status)
  }
})

test('charges after the cutoff day do not count as spent so far', () => {
  const db = freshDb('2026-09-10 08:00:00'); history(db)
  save(db, [txn('2026-09-09', -100), txn('2026-09-10', -50), txn('2026-09-25', -800)])
  const r = monthToDatePace(db, { now: NOW })
  assert.strictEqual(r.cutoff, '2026-09-09')
  assert.strictEqual(r.actual, 100)
})

test('drivers: categories against their own median, small gaps dropped', () => {
  const db = freshDb(); history(db)
  save(db, [txn('2026-09-04', -1000), txn('2026-09-04', -600, 'בריאות'), txn('2026-09-04', -40, 'בידור')])
  const { drivers } = monthToDatePace(db, { now: NOW })
  assert.deepStrictEqual(drivers.more.map(g => [g.category, g.diff]), [['בריאות', 600]])
  assert.deepStrictEqual(drivers.less.map(g => [g.category, g.diff]), [['מזון', -2000]])
})

test('income, transfers and excluded accounts are ignored', () => {
  const db = freshDb(); history(db)
  db.exec(`INSERT INTO accounts (id, name, source, owner, credentials, include_in_totals, last_scraped) VALUES (2,'Other','fibi','X','x',0,'2026-09-13')`)
  save(db, [txn('2026-09-04', -100), txn('2026-09-04', 9000, 'הכנסות'), txn('2026-09-05', -5000, 'מזון', 'העברה פנימית')])
  db.exec(`UPDATE transactions SET is_transfer = 1 WHERE description = 'העברה פנימית'`)
  saveAccountTransactions({ id: 2, name: 'Other', source: 'fibi', owner: 'X' }, { accountNumber: '2', txns: [txn('2026-09-04', -7000)] }, db)
  assert.strictEqual(monthToDatePace(db, { now: NOW }).actual, 100)
})

test('no comparison without a full synced day this month, history, or any sync', () => {
  const old = freshDb('2026-08-30 08:00:00'); history(old)
  assert.strictEqual(monthToDatePace(old, { now: NOW }).status, 'stale')
  const first = freshDb('2026-09-01 08:00:00'); history(first)
  assert.strictEqual(monthToDatePace(first, { now: new Date(2026, 8, 1) }).status, 'stale')
  const short = freshDb(); save(short, [txn('2026-07-20', -1), txn('2026-08-05', -1)])
  assert.strictEqual(monthToDatePace(short, { now: NOW }).status, 'no-history')
  assert.strictEqual(monthToDatePace(freshDb(null), { now: NOW }).status, 'no-sync')
})

test('names included accounts that missed the latest sync', () => {
  const db = freshDb(); history(db)
  db.exec(`INSERT INTO accounts (id, name, source, owner, credentials, include_in_totals, last_scraped) VALUES (2,'Late','cal','X','x',1,'2026-09-01 10:00:00')`)
  assert.deepStrictEqual(monthToDatePace(db, { now: NOW }).behind.map(a => a.name), ['Late'])
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
