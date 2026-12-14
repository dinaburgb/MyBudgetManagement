/**
 * Accounts API — manage bank/card credentials.
 * Credentials are always stored encrypted. Passwords are never returned; only
 * the identifying fields are, for the edit form (GET /:id/login-fields).
 */

import { Router } from 'express'
import { getDb } from '../db/database.js'
import { encrypt, decrypt, isUnlocked } from '../crypto/encryption.js'
import { visibleCredentialFields, mergeCredentials } from '../db/credential-fields.js'
import { balancesByAccount } from '../db/balances.js'
import { upcomingChargeByAccount, upcomingChargeTotal } from '../db/card-charges.js'
import { deleteAccount, moveAccount } from '../db/accounts.js'
import { listSubAccounts, listAllSubAccounts, setSubAccountIncluded, setSubAccountLabel } from '../db/subaccounts.js'

const router = Router()

// Middleware: all account routes require the app to be unlocked
router.use((req, res, next) => {
  if (!isUnlocked()) {
    return res.status(401).json({ error: 'App is locked. Enter master password first.' })
  }
  next()
})

/** GET /api/accounts — list all accounts (credentials are NOT returned) */
router.get('/', (req, res) => {
  const db = getDb()
  const accounts = db.prepare(`
    SELECT id, name, source, owner, last_scraped, enabled, include_in_totals, created_at,
           (SELECT COUNT(*) FROM transactions t WHERE t.account_id = accounts.id) AS txn_count,
           (SELECT COUNT(DISTINCT t.account_number) FROM transactions t
              WHERE t.account_id = accounts.id AND t.account_number IS NOT NULL) AS subaccount_count,
           (SELECT COUNT(*) FROM excluded_subaccounts e WHERE e.account_id = accounts.id) AS excluded_count
    FROM accounts ORDER BY sort_order, source, owner
  `).all()
  // Attach the latest known balance per account (null when unknown, e.g. cards)
  // and, for credit cards, the amount of the next charge ("לחיוב הקרוב").
  const balances = balancesByAccount(db)
  const upcoming = upcomingChargeByAccount(db)
  for (const a of accounts) {
    const b = balances.get(a.id)
    a.balance = b ? b.balance : null
    a.balance_date = b ? b.balance_date : null
    // Cards: the next charge, summed over the cards kept in the totals. from/to
    // are the same date unless this login's cards sit on different cycles.
    const u = upcoming.get(a.id)
    a.upcoming_charge      = u ? u.amount : null
    a.upcoming_charge_date = u ? u.from   : null
    a.upcoming_charge_to   = u ? u.to     : null
    a.upcoming_charge_txns = u ? u.txns   : 0
  }
  res.json(accounts)
})

/**
 * GET /api/accounts/upcoming-charge — what every credit card together is about
 * to take out of the bank accounts: each card's own next charge, summed over
 * the cards that count toward totals. Declared before '/:id/...' so the literal
 * path isn't swallowed by a param route.
 */
router.get('/upcoming-charge', (req, res) => {
  res.json(upcomingChargeTotal(getDb()))
})

/** GET /api/accounts/subaccounts — every sub-account number across all logins
 *  (for the transactions filter). Declared before '/:id/subaccounts' so the
 *  literal path isn't swallowed by the :id param route. */
router.get('/subaccounts', (req, res) => {
  res.json(listAllSubAccounts(getDb()))
})

/** GET /api/accounts/:id/subaccounts — the account numbers under one login */
router.get('/:id/subaccounts', (req, res) => {
  res.json(listSubAccounts(getDb(), Number(req.params.id)))
})

/**
 * PUT /api/accounts/:id/subaccounts — update one sub-account.
 * Body: { account_number, include?, label? }. `include` toggles totals inclusion;
 * `label` sets/clears the nickname. Either or both may be sent.
 */
router.put('/:id/subaccounts', (req, res) => {
  const { account_number, include, label } = req.body
  if (!account_number) return res.status(400).json({ error: 'account_number is required' })
  const db = getDb()
  const accId = Number(req.params.id)
  const number = String(account_number)
  if ('include' in req.body) setSubAccountIncluded(db, accId, number, !!include)
  if ('label'   in req.body) setSubAccountLabel(db, accId, number, label)
  res.json({ message: 'Sub-account updated' })
})

/**
 * GET /api/accounts/:id/login-fields — the identifying login fields (username,
 * ID number, card digits, e-mail, phone) for the edit form. Never the password.
 */
router.get('/:id/login-fields', (req, res) => {
  const row = getDb().prepare(`SELECT credentials FROM accounts WHERE id = ?`).get(req.params.id)
  if (!row) return res.status(404).json({ error: 'Account not found' })
  let creds = {}
  try { creds = JSON.parse(decrypt(row.credentials)) } catch { /* show nothing */ }
  res.set('Cache-Control', 'no-store')
  res.json(visibleCredentialFields(creds))
})

/** POST /api/accounts — add a new account with encrypted credentials */
router.post('/', (req, res) => {
  const { name, source, owner, credentials } = req.body

  if (!name || !source || !credentials) {
    return res.status(400).json({ error: 'name, source, and credentials are required' })
  }

  // Validate credentials is valid JSON before encrypting
  try { JSON.parse(credentials) } catch {
    return res.status(400).json({ error: 'credentials must be valid JSON' })
  }

  const encrypted = encrypt(credentials)
  const db = getDb()
  // New accounts go to the bottom of the manual order.
  const nextOrder = (db.prepare(`SELECT MAX(sort_order) AS m FROM accounts`).get().m || 0) + 1
  const result = db.prepare(`
    INSERT INTO accounts (name, source, owner, credentials, sort_order)
    VALUES (?, ?, ?, ?, ?)
  `).run(name, source, owner || 'Me', encrypted, nextOrder)

  res.json({ id: result.lastInsertRowid, message: 'Account saved' })
})

/** PUT /api/accounts/:id/move — reorder one step { direction: 'up' | 'down' } */
router.put('/:id/move', (req, res) => {
  const direction = req.body?.direction === 'up' ? 'up' : 'down'
  const moved = moveAccount(getDb(), Number(req.params.id), direction)
  res.json({ message: moved ? 'Account moved' : 'Already at edge', moved })
})

/** PUT /api/accounts/:id — update an account */
router.put('/:id', (req, res) => {
  const { name, source, owner, credentials, enabled } = req.body
  const db = getDb()
  const existing = db.prepare(`SELECT id, source, credentials FROM accounts WHERE id = ?`).get(req.params.id)
  if (!existing) return res.status(404).json({ error: 'Account not found' })

  // Build update query dynamically — only update provided fields
  const updates = []
  const values  = []

  if (name      !== undefined) { updates.push('name = ?');    values.push(name) }
  if (source    !== undefined) { updates.push('source = ?');  values.push(source) }
  if (owner     !== undefined) { updates.push('owner = ?');   values.push(owner) }
  if (enabled   !== undefined) { updates.push('enabled = ?'); values.push(enabled ? 1 : 0) }
  if (req.body.include_in_totals !== undefined) {
    updates.push('include_in_totals = ?'); values.push(req.body.include_in_totals ? 1 : 0)
  }
  if (credentials !== undefined) {
    let incoming
    try { incoming = JSON.parse(credentials) } catch {
      return res.status(400).json({ error: 'credentials must be valid JSON' })
    }
    // Empty fields keep the stored value (the form leaves the password blank
    // unless the user wants to change it).
    let stored = {}
    try { stored = JSON.parse(decrypt(existing.credentials)) } catch { /* unreadable → replace */ }
    const sourceChanged = source !== undefined && source !== existing.source
    const merged = mergeCredentials(stored, incoming, { sourceChanged })
    updates.push('credentials = ?')
    values.push(encrypt(JSON.stringify(merged)))
  }

  updates.push("updated_at = datetime('now')")
  values.push(req.params.id)

  db.prepare(`UPDATE accounts SET ${updates.join(', ')} WHERE id = ?`).run(...values)
  res.json({ message: 'Account updated' })
})

/**
 * DELETE /api/accounts/:id — remove an account.
 * By default keeps the account's transactions (they stay as history).
 * With ?withData=1 it also deletes the account's transactions and balances,
 * so nothing from this account appears anywhere ("clean account").
 */
router.delete('/:id', (req, res) => {
  const db = getDb()
  const withData = req.query.withData === '1' || req.query.withData === 'true'
  try {
    const { deletedTransactions } = deleteAccount(db, req.params.id, withData)
    res.json({ message: withData ? 'Account cleaned' : 'Account deleted', deletedTransactions })
  } catch {
    res.status(500).json({ error: 'Could not delete account' })
  }
})

// NOTE: No endpoint returns a password or token. GET /:id/login-fields returns
// only the identifying fields (allow-list in db/credential-fields.js) so the edit
// form can show which login is stored. The scraper decrypts everything else in
// memory on the server side (see scrapers/scraper.js).

export default router
