/**
 * Tests for the scrape diagnostics added to server/scrapers/scraper.js:
 *  - which URLs get traced (bank/captcha calls, not static assets)
 *  - the log file is written and never throws
 *  - the preparePage hook hides navigator.webdriver in a real Chrome
 *
 * The browser test uses the system Chrome (same one the scrapers use), headless,
 * on a local about:blank page — no network, no bank sites, no credentials.
 *
 * Run with:  node tests/test_scrape_diagnostics.js
 */

import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

// Point the diagnostics at a throwaway folder BEFORE importing the module.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'myfinance-diag-'))
process.env.MYFINANCE_LOGS_DIR = TMP

const { shouldTraceUrl, redactUrl, redactText, appendScrapeLog, createPreparePage } = await import('../server/scrapers/scraper.js')

let passed = 0, failed = 0
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  PASS  ${name}`) }
  catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message}`) }
}

console.log('scrape diagnostics')

await test('traces Cal login API calls', () => {
  assert.ok(shouldTraceUrl('https://connect.cal-online.co.il/col-rest/calconnect/authentication/isChaptcha'))
  assert.ok(shouldTraceUrl('https://connect.cal-online.co.il/col-rest/calconnect/authentication/SSO'))
})

await test('traces Cal dashboard and API hosts', () => {
  assert.ok(shouldTraceUrl('https://digital-web.cal-online.co.il/dashboard?sid=x'))
  assert.ok(shouldTraceUrl('https://api.cal-online.co.il/Transactions/api/transactionsDetails/getCardTransactionsDetails'))
})

await test('skips analytics calls that only mention the bank in the query', () => {
  assert.ok(!shouldTraceUrl('https://www.google.com/ccm/collect?dl=https%3A%2F%2Fwww.cal-online.co.il'))
  assert.ok(!shouldTraceUrl('https://www.facebook.com/tr/?domain=www.cal-online.co.il'))
  assert.ok(!shouldTraceUrl('https://evil-cal-online.co.il.example.com/x'))
  assert.ok(!shouldTraceUrl('not a url'))
})

await test('redactUrl drops query string and fragment (may hold an ID number)', () => {
  assert.strictEqual(redactUrl('https://api.cal-online.co.il/ga/v1/uid?id=123456789#x'),
    'https://api.cal-online.co.il/ga/v1/uid')
  assert.strictEqual(redactUrl('nope'), '(bad url)')
})

await test('redactText strips the request body from a library error (Isracard login)', () => {
  // Shape of a real israeli-bank-scrapers error, with made-up values
  const msg = 'fetchPostWithinPage parse error: Unexpected end of JSON input\n' +
    'SyntaxError: Unexpected end of JSON input\n    at JSON.parse (<anonymous>), ' +
    'url: https://digital.isracard.co.il/services/ProxyRequestHandler.ashx?reqName=ValidateIdData, ' +
    'data: {"id":"012345678","cardSuffix":"654321","countryCode":"212"}, extraHeaders: {}, result: {"x":1}'
  const out = redactText(msg)
  assert.ok(!out.includes('012345678'), 'ID number must not survive')
  assert.ok(!out.includes('654321'), 'card digits must not survive')
  assert.ok(!out.includes('cardSuffix'), 'request body must be cut')
  assert.ok(!out.includes('reqName'), 'query string must be dropped')
  assert.ok(out.includes('Unexpected end of JSON input'), 'the useful part stays')
  assert.ok(out.includes('https://digital.isracard.co.il/services/ProxyRequestHandler.ashx'), 'URL path stays')
  assert.ok(out.endsWith('[details removed]'))
})

await test('redactText masks long digit runs and keeps short numbers', () => {
  assert.strictEqual(redactText('user 012345678 got HTTP 500'), 'user [number] got HTTP 500')
  assert.strictEqual(redactText('TIMEOUT after 30 s'), 'TIMEOUT after 30 s')
  assert.strictEqual(redactText('no metadata: here'), 'no metadata: here')
  assert.strictEqual(redactText(undefined), undefined)
})

await test('skips static assets and unrelated hosts', () => {
  assert.ok(!shouldTraceUrl('https://connect.cal-online.co.il/main-W7ZDX4WG.js'))
  assert.ok(!shouldTraceUrl('https://connect.cal-online.co.il/styles-BTCKCOUW.css'))
  assert.ok(!shouldTraceUrl('https://connect.cal-online.co.il/media/ploni-bold-aaa.woff?v=2'))
  assert.ok(!shouldTraceUrl('https://www.google-analytics.com/j/collect?v=1'))
})

await test('appendScrapeLog writes a timestamped line', () => {
  appendScrapeLog('unittest', 'hello')
  const text = fs.readFileSync(path.join(TMP, 'scrape-unittest.log'), 'utf8')
  assert.match(text, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z hello\n$/)
})

await test('appendScrapeLog never throws on a bad folder', () => {
  const saved = process.env.MYFINANCE_LOGS_DIR
  // LOGS_DIR is fixed at import; simulate a failure with an invalid source name
  assert.doesNotThrow(() => appendScrapeLog('bad\0name', 'x'))
  process.env.MYFINANCE_LOGS_DIR = saved
})

// --- real browser check -----------------------------------------------------
const chromeCandidates = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  path.join(os.homedir(), 'AppData/Local/Google/Chrome/Application/chrome.exe'),
]
const chrome = chromeCandidates.find(p => fs.existsSync(p))

if (!chrome) {
  console.log('  SKIP  browser tests (system Chrome not found)')
} else {
  const require = createRequire(import.meta.url)
  const puppeteer = require('puppeteer')

  await test('without the hook, Puppeteer Chrome reports webdriver=true (baseline)', async () => {
    const browser = await puppeteer.launch({ executablePath: chrome, headless: true })
    try {
      const page = await browser.newPage()
      await page.goto('about:blank')
      assert.strictEqual(await page.evaluate(() => navigator.webdriver), true)
    } finally { await browser.close() }
  })

  await test('with the hook + launch flag, webdriver is hidden and console errors are logged', async () => {
    const browser = await puppeteer.launch({
      executablePath: chrome, headless: true,
      args: ['--disable-blink-features=AutomationControlled'],
    })
    try {
      const page = await browser.newPage()
      await createPreparePage('hooktest')(page)
      await page.goto('about:blank')
      assert.notStrictEqual(await page.evaluate(() => navigator.webdriver), true)
      await page.evaluate(() => console.error('diag-probe-123'))
      await new Promise(r => setTimeout(r, 300))
      const text = fs.readFileSync(path.join(TMP, 'scrape-hooktest.log'), 'utf8')
      assert.match(text, /console\.error diag-probe-123/)
    } finally { await browser.close() }
  })
}

fs.rmSync(TMP, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
