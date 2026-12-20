/**
 * Tests for account balances ("balance on update day").
 * In-memory DB. Run with:  node tests/test_balances.js
 */

import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert'
import { SCHEMA_SQL } from '../server/db/schema.js'
import { upsertBalance, balancesByAccount, netBalance, balanceHistory, clearCardBalances } from '../server/db/balances.js'

let passed = 0, failed = 0
function test(name, fn) {
  try { fn(); passed++; console.log(`  PASS  ${name}`) }
  catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message}`) }
}

function freshDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA_SQL)
  db.prepare(`INSERT INTO accounts (id,name,source,owner,credentials,include_in_totals) VALUES (1,'Bank','discount','Me','x',1)`).run()
  db.prepare(`INSERT INTO accounts (id,name,source,owner,credentials,include_in_totals) VALUES (2,'Cal','cal','Me','x',1)`).run()
  db.prepare(`INSERT INTO accounts (id,name,source,owner,credentials,include_in_totals) VALUES (3,'Fibi','fibi','Me','x',1)`).run()
  db.prepare(`INSERT INTO accounts (id,name,source,owner,credentials,include_in_totals) VALUES (4,'Max','max','Me','x',1)`).run()
  return db
}

console.log('\nBalance tests:')

test('upsert stores a balance and replaces it on conflict', () => {
  const db = freshDb()
  upsertBalance(db, 1, '123', 1000, '2026-06-01T00:00:00Z')
  upsertBalance(db, 1, '123', 1500, '2026-06-10T00:00:00Z')  // same account/number → update
  const row = db.prepare(`SELECT balance, balance_date FROM account_balances WHERE account_id=1 AND account_number='123'`).get()
  assert.strictEqual(row.balance, 1500)
  assert.strictEqual(row.balance_date, '2026-06-10T00:00:00Z')
  const count = db.prepare(`SELECT COUNT(*) c FROM account_balances`).get().c
  assert.strictEqual(count, 1)
})

test('balancesByAccount sums account numbers and ignores nulls', () => {
  const db = freshDb()
  upsertBalance(db, 1, 'A', 1000, '2026-06-10T00:00:00Z')
  upsertBalance(db, 1, 'B', 500,  '2026-06-11T00:00:00Z')
  upsertBalance(db, 2, 'C', null, '2026-06-10T00:00:00Z')  // a card → no balance
  const map = balancesByAccount(db)
  assert.strictEqual(map.get(1).balance, 1500)
  assert.strictEqual(map.get(1).balance_date, '2026-06-11T00:00:00Z')  // latest date
  assert.strictEqual(map.get(2).balance, null)  // only-null account reports null, not 0
})

test('balancesByAccount counts only the account numbers kept in the totals', () => {
  const db = freshDb()
  upsertBalance(db, 1, 'A', 1000, '2026-06-10T00:00:00Z')
  upsertBalance(db, 1, 'B', 500,  '2026-06-11T00:00:00Z')
  upsertBalance(db, 1, 'C', 300,  '2026-06-12T00:00:00Z')
  db.prepare(`INSERT INTO excluded_subaccounts (account_id, account_number) VALUES (1,'B'), (1,'C')`).run()
  const map = balancesByAccount(db)
  assert.strictEqual(map.get(1).balance, 1000)                         // only 'A' counts
  assert.strictEqual(map.get(1).balance_date, '2026-06-10T00:00:00Z')  // and only its date
})

test('a login whose account numbers are all excluded reports no balance', () => {
  const db = freshDb()
  upsertBalance(db, 1, 'A', 1000, '2026-06-10T00:00:00Z')
  db.prepare(`INSERT INTO excluded_subaccounts (account_id, account_number) VALUES (1,'A')`).run()
  assert.strictEqual(balancesByAccount(db).has(1), false)
})

test('netBalance over selected accounts', () => {
  const db = freshDb()
  upsertBalance(db, 1, 'A', 1000, 'd')
  upsertBalance(db, 3, 'F', 200,  'd')
  assert.strictEqual(netBalance(db, [1]), 1000)       // only account 1
  assert.strictEqual(netBalance(db, [1, 3]), 1200)    // both
  assert.strictEqual(netBalance(db), 1200)            // all (no ids)
})

test('a credit card balance (Max used credit line) is stored as null and left out of the totals', () => {
  const db = freshDb()
  upsertBalance(db, 1, 'A', 18709, '2026-12-20T10:00:00')
  upsertBalance(db, 4, '8927', -10937.52, '2026-12-20T10:00:00')   // what Max 6.13 reports
  upsertBalance(db, 2, 'C', 500, '2026-12-20T10:00:00')            // any card source, not only Max
  const row = db.prepare(`SELECT balance FROM account_balances WHERE account_id=4`).get()
  assert.strictEqual(row.balance, null)                           // row kept, balance empty
  assert.strictEqual(netBalance(db), 18709)
  assert.strictEqual(netBalance(db, [1, 2, 4]), 18709)
  assert.strictEqual(balancesByAccount(db).get(4).balance, null)  // no "יתרה" next to the card
  assert.strictEqual(balanceHistory(db, [2, 4]).length, 0)       // and no history
})

test('clearCardBalances empties card balances stored by an earlier sync, banks untouched', () => {
  const db = freshDb()
  upsertBalance(db, 1, 'A', 1000, '2026-12-20T10:00:00')
  // Simulate rows written before upsertBalance ignored cards
  db.prepare(`INSERT INTO account_balances (account_id, account_number, balance, balance_date) VALUES (4,'8927',-10937.52,'d')`).run()
  db.prepare(`INSERT INTO account_balance_history (account_id, account_number, day, balance, balance_date) VALUES (4,'8927','2026-12-20',-10937.52,'d')`).run()
  assert.strictEqual(netBalance(db), 1000 - 10937.52)
  assert.strictEqual(clearCardBalances(db), 2)
  assert.strictEqual(netBalance(db), 1000)
  assert.strictEqual(balanceHistory(db, [4]).length, 0)
  assert.strictEqual(balanceHistory(db, [1]).length, 1)
  assert.strictEqual(clearCardBalances(db), 0)                    // idempotent
})

test('every sync appends to the per-day balance history; same day overwrites; cards leave none', () => {
  const db = freshDb()
  upsertBalance(db, 1, 'A', 1000, '2026-06-01T08:00:00')
  upsertBalance(db, 1, 'A', 1200, '2026-06-01T20:00:00')   // second sync the same day → replaces
  upsertBalance(db, 1, 'A', 900,  '2026-06-15T08:00:00')
  upsertBalance(db, 2, 'C', null, '2026-06-15T08:00:00')   // card → no history row
  const hist = balanceHistory(db)
  assert.deepStrictEqual(hist.map(h => [h.day, h.balance]), [['2026-06-01', 1200], ['2026-06-15', 900]])
  assert.strictEqual(db.prepare(`SELECT COUNT(*) c FROM account_balance_history`).get().c, 2)
  // The latest-balance table keeps its shape: still one row per account number.
  assert.strictEqual(balancesByAccount(db).get(1).balance, 900)
  // Account filter
  assert.strictEqual(balanceHistory(db, [2]).length, 0)
  assert.strictEqual(balanceHistory(db, [1]).length, 2)
})

console.log(`\n${passed} passed, ${failed} failed\n`)
process.exit(failed > 0 ? 1 : 0)
