/**
 * Tests for showing the stored login in the edit form and keeping a blank
 * password on save:
 *  - db/credential-fields.js (allow-list + merge)
 *  - routes/accounts.js  GET /:id/login-fields  and  PUT /:id  (merge)
 *
 * Uses a throwaway data + crypto folder and fake logins — never the real DB.
 * Run with:  node tests/test_credential_fields.js
 */

import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mbm-credfields-'))
process.env.MYFINANCE_DATA_DIR = TMP
process.env.MYFINANCE_CRYPTO_DIR = TMP

const { visibleCredentialFields, mergeCredentials } = await import('../server/db/credential-fields.js')
const { openDatabase, getDb } = await import('../server/db/database.js')
const { unlockOrInit, decrypt, encrypt } = await import('../server/crypto/encryption.js')
const express = (await import('express')).default
const accountsRouter = (await import('../server/routes/accounts.js')).default

let passed = 0, failed = 0
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  PASS  ${name}`) }
  catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message}`) }
}

console.log('credential fields')

// --- pure helpers -----------------------------------------------------------
await test('visible fields never include a password or a saved token', () => {
  const out = visibleCredentialFields({
    username: 'u', password: 'secret', id: '000000018', card6Digits: '123456',
    otpLongTermToken: 'tok', somethingNew: 'x',
  })
  assert.deepStrictEqual(out, { username: 'u', id: '000000018', card6Digits: '123456' })
  assert.deepStrictEqual(visibleCredentialFields(null), {})
})

await test('merge: blank field keeps the stored value, filled field replaces it', () => {
  const m = mergeCredentials({ username: 'old', password: 'p1' }, { username: 'new', password: '' })
  assert.deepStrictEqual(m, { username: 'new', password: 'p1' })
})

await test('merge: a changed bank/card type keeps nothing from before', () => {
  const m = mergeCredentials({ username: 'old', password: 'p1' }, { id: '1' }, { sourceChanged: true })
  assert.deepStrictEqual(m, { id: '1' })
})

// --- through the real routes ------------------------------------------------
openDatabase()
unlockOrInit('test-only-password')
const app = express()
app.use(express.json())
app.use('/api/accounts', accountsRouter)
const server = await new Promise(r => { const s = app.listen(0, () => r(s)) })
const base = `http://127.0.0.1:${server.address().port}/api/accounts`
const call = (method, url, body) => fetch(base + url, {
  method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
})
const stored = id => JSON.parse(decrypt(getDb().prepare('SELECT credentials FROM accounts WHERE id=?').get(id).credentials))

let maxId
await test('login-fields returns the username but not the password', async () => {
  const r = await call('POST', '/', { name: 'Max', source: 'max', owner: 'Me',
    credentials: JSON.stringify({ username: 'fake-user', password: 'fake-pass' }) })
  maxId = (await r.json()).id
  const f = await (await call('GET', `/${maxId}/login-fields`)).json()
  assert.deepStrictEqual(f, { username: 'fake-user' })
})

await test('saving with a blank password keeps the stored one', async () => {
  const r = await call('PUT', `/${maxId}`, { name: 'Max', source: 'max', owner: 'Me',
    credentials: JSON.stringify({ username: 'renamed-user' }) })
  assert.strictEqual(r.status, 200)
  assert.deepStrictEqual(stored(maxId), { username: 'renamed-user', password: 'fake-pass' })
})

await test('saving a new password replaces it', async () => {
  await call('PUT', `/${maxId}`, { source: 'max', credentials: JSON.stringify({ username: 'renamed-user', password: 'new-pass' }) })
  assert.deepStrictEqual(stored(maxId), { username: 'renamed-user', password: 'new-pass' })
})

await test('changing the card type drops the old login fields', async () => {
  await call('PUT', `/${maxId}`, { source: 'isracard',
    credentials: JSON.stringify({ id: '000000018', card6Digits: '123456', password: 'p' }) })
  assert.deepStrictEqual(stored(maxId), { id: '000000018', card6Digits: '123456', password: 'p' })
})

await test('a saved OneZero token survives an edit of the e-mail', async () => {
  const db = getDb()
  const id = db.prepare(`INSERT INTO accounts (name,source,owner,credentials) VALUES ('OZ','onezero','Me',?)`)
    .run(encrypt(JSON.stringify({ email: 'a@example.com', password: 'p', otpLongTermToken: 'tok' }))).lastInsertRowid
  await call('PUT', `/${id}`, { source: 'onezero', credentials: JSON.stringify({ email: 'b@example.com' }) })
  assert.deepStrictEqual(stored(id), { email: 'b@example.com', password: 'p', otpLongTermToken: 'tok' })
  const f = await (await call('GET', `/${id}/login-fields`)).json()
  assert.deepStrictEqual(f, { email: 'b@example.com' })
})

await test('login-fields for a missing account is 404', async () => {
  assert.strictEqual((await call('GET', '/9999/login-fields')).status, 404)
})

server.close()
try { getDb().close() } catch {}
fs.rmSync(TMP, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
