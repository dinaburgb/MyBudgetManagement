/**
 * Bank scraping module — wraps the israeli-bank-scrapers library.
 *
 * Flow:
 *   1. Decrypt the account's stored credentials.
 *   2. Map our internal source key to the library's CompanyTypes id.
 *   3. Run the scraper (headless browser) for the right date range.
 *   4. Save the returned transactions with deduplication.
 *
 * Credentials live only in memory during the scrape — never logged, never written.
 */

import { createRequire } from 'node:module'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { decrypt, encrypt } from '../crypto/encryption.js'
import { getDb, backupDatabase, logActivity } from '../db/database.js'
import { saveAccountTransactions } from '../db/save-transactions.js'
import { upsertBalance } from '../db/balances.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
// MYFINANCE_LOGS_DIR lets tests write their diagnostics to a throwaway folder.
const LOGS_DIR = process.env.MYFINANCE_LOGS_DIR || path.join(__dirname, '..', '..', 'logs')

// israeli-bank-scrapers is a CommonJS package — load it via require
const require = createRequire(import.meta.url)
const { createScraper, CompanyTypes } = require('israeli-bank-scrapers')

// --- scrape diagnostics ----------------------------------------------------
// Each scrape appends a line-per-event trace to logs/scrape-<source>.log. When a
// login hangs (the browser sits on the login form forever) this file is the only
// way to tell the difference between "the bank refused us", "the bank asked for a
// captcha" and "the bank never answered at all".
//
// PRIVACY: only the method, URL and status code are written — never request
// bodies, headers or cookies, because the login request carries the password.
// Error messages and page console lines go through redactText() first.
// logs/ is git-ignored; delete these files when you no longer need them.

/** Only trace calls whose HOST belongs to a bank/card we scrape. Matching the
 *  host (not the whole URL) keeps out analytics calls that merely mention the
 *  bank in their query string. */
const DIAG_HOSTS = /(^|\.)(cal-online\.co\.il|isracard\.co\.il|max\.co\.il|bankhapoalim\.co\.il|discountbank\.co\.il|telebank\.co\.il|fibi\.co\.il|mizrahi-tefahot\.co\.il|onezerobank\.com)$/i
/** Static assets add noise and tell us nothing — skip them. */
const DIAG_ASSETS = /\.(js|css|png|jpe?g|svg|woff2?|ttf|ico|gif|map|json)$/i

/** Should this URL go into the trace? (bank call, not a static asset) */
export function shouldTraceUrl(url) {
  let u
  try { u = new URL(url) } catch { return false }
  return DIAG_HOSTS.test(u.hostname) && !DIAG_ASSETS.test(u.pathname)
}

/** URL as written to the log: no query string or fragment — those can carry
 *  personal identifiers (Cal puts the customer's ID number in one). */
export function redactUrl(url) {
  try { const u = new URL(url); return `${u.origin}${u.pathname}`.slice(0, 160) }
  catch { return '(bad url)' }
}

/** Free text (an error message, a page console line) made safe to log.
 *  The scraper library builds its error messages from the failed request, e.g.
 *    "... url: https://…?reqName=ValidateIdData, data: {"id":"<ID number>",…}, extraHeaders: {}, result: …"
 *  so a failed login would otherwise write the ID number / card digits into the
 *  log file, the server console and the error shown on screen. We:
 *    1. cut everything from the first "data:", "extraHeaders:" or "result:" on
 *       (request body, headers and the bank's raw reply),
 *    2. drop query strings from any URL in the text,
 *    3. mask any run of 6+ digits (ID numbers, card numbers, phone numbers). */
export function redactText(text) {
  if (text == null) return text
  let s = String(text)
  const cut = s.search(/[,\s]\s*(data|extraHeaders|result)\s*:/)
  if (cut !== -1) s = s.slice(0, cut) + ' [details removed]'
  s = s.replace(/https?:\/\/[^\s,'"]+/g, (u) => redactUrl(u))
  s = s.replace(/\d{6,}/g, '[number]')
  return s
}

/** Append one line to logs/scrape-<source>.log. Never throws. */
export function appendScrapeLog(source, line) {
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true })
    fs.appendFileSync(path.join(LOGS_DIR, `scrape-${source}.log`),
      `${new Date().toISOString()} ${line}\n`)
  } catch {
    // diagnostics must never break a scrape
  }
}

/**
 * preparePage hook (supported by israeli-bank-scrapers): runs on the scraping
 * page before it navigates anywhere.
 *  1. Hides the automation flag from the bank's site.
 *  2. Traces the login network calls into logs/scrape-<source>.log.
 */
export function createPreparePage(source) {
  return async (page) => {
    // Chrome sets navigator.webdriver = true whenever it is driven by Puppeteer.
    // Sites with bot protection (Cal's login is reCAPTCHA-protected) read that
    // flag and can quietly refuse to answer the login request, which looks to us
    // like a login that spins forever. Hide the flag.
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined })
    })

    page.on('response', (res) => {
      const url = res.url()
      if (!shouldTraceUrl(url)) return
      appendScrapeLog(source, `${res.status()} ${res.request().method()} ${redactUrl(url)}`)
    })
    page.on('requestfailed', (req) => {
      const url = req.url()
      if (!shouldTraceUrl(url)) return
      appendScrapeLog(source, `FAILED ${req.failure()?.errorText || '?'} ${req.method()} ${redactUrl(url)}`)
    })
    page.on('console', (msg) => {
      if (msg.type() === 'error') appendScrapeLog(source, `console.error ${redactText(msg.text()).slice(0, 200)}`)
    })
  }
}

/**
 * Locate a Chrome binary to use for scraping.
 *
 * Priority order:
 *   1. System-installed Chrome (trusted by Windows Application Control policies)
 *   2. Puppeteer's downloaded Chrome (may be blocked by AppLocker / WDAC)
 *   3. Microsoft Edge (same engine, on every Windows PC) when there is no Chrome
 *
 * Returning null lets Puppeteer fall back to its own auto-detection.
 */
function resolveChromePath() {
  return findChrome() || findEdge()
}

function findEdge() {
  if (process.platform !== 'win32') return null
  return [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].find(p => fs.existsSync(p)) || null
}

function findChrome() {
  // 1. System Chrome candidates (always preferred — passes Application Control)
  const systemCandidates = process.platform === 'win32' ? [
    path.join('C:\\Program Files\\Google\\Chrome\\Application', 'chrome.exe'),
    path.join('C:\\Program Files (x86)\\Google\\Chrome\\Application', 'chrome.exe'),
    path.join(os.homedir(), 'AppData\\Local\\Google\\Chrome\\Application', 'chrome.exe'),
  ] : process.platform === 'darwin' ? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ] : [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
  ]

  for (const p of systemCandidates) {
    if (fs.existsSync(p)) return p
  }

  // 2. Puppeteer cache (fallback — may be blocked on managed Windows machines)
  const cacheDir = process.env.PUPPETEER_CACHE_DIR || path.join(os.homedir(), '.cache', 'puppeteer')
  const chromeRoot = path.join(cacheDir, 'chrome')
  if (!fs.existsSync(chromeRoot)) return null

  const binName = process.platform === 'win32' ? 'chrome.exe'
    : process.platform === 'darwin' ? 'Google Chrome for Testing'
    : 'chrome'

  const findBinary = (dir, depth = 0) => {
    if (depth > 4) return null
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return null }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isFile() && e.name === binName) return full
      if (e.isDirectory()) {
        const hit = findBinary(full, depth + 1)
        if (hit) return hit
      }
    }
    return null
  }

  let versionDirs
  try {
    versionDirs = fs.readdirSync(chromeRoot, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => e.name)
      .sort()
      .reverse()
  } catch { return null }

  for (const ver of versionDirs) {
    const hit = findBinary(path.join(chromeRoot, ver))
    if (hit) return hit
  }
  return null
}

/**
 * Map our internal source keys to the library's company identifiers.
 * (The library uses different names than our UI keys.)
 */
const SOURCE_TO_COMPANY = {
  hapoalim: CompanyTypes.hapoalim,
  discount: CompanyTypes.discount,
  fibi:     CompanyTypes.beinleumi,
  mizrahi:  CompanyTypes.mizrahi,
  onezero:  CompanyTypes.oneZero,
  isracard: CompanyTypes.isracard,
  cal:      CompanyTypes.visaCal,
  max:      CompanyTypes.max,
}

/**
 * Decide the start date for scraping.
 * First run (account never scraped): go back 6 months.
 * Subsequent runs: go back 45 days (with overlap; dedup handles the rest).
 */
function getStartDate(account) {
  const now = new Date()
  const monthsBack = account.last_scraped ? 0 : 6
  const daysBack   = account.last_scraped ? 45 : 0
  const d = new Date(now)
  d.setMonth(d.getMonth() - monthsBack)
  d.setDate(d.getDate() - daysBack)
  return d
}

/**
 * Scrape a single account and save its transactions.
 *
 * @param {object} account - account row (id, name, source, owner, credentials, last_scraped)
 * @returns {object} result { success, accounts, stats, errorType, errorMessage }
 */
export async function scrapeAccount(account) {
  const companyId = SOURCE_TO_COMPANY[account.source]
  if (!companyId) {
    return { success: false, errorType: 'CONFIG', errorMessage: `Unknown source: ${account.source}` }
  }

  // Decrypt credentials (in memory only)
  let credentials
  try {
    credentials = JSON.parse(decrypt(account.credentials))
  } catch {
    return { success: false, errorType: 'DECRYPT', errorMessage: 'Could not decrypt credentials' }
  }

  const startDate = getStartDate(account)
  logActivity('scrape_started', account.source, `account ${account.id}`)

  // Point Puppeteer at the Chrome we downloaded, when we can find it. Falls back
  // to Puppeteer's own auto-detection if the cache lookup comes up empty.
  const chromePath = resolveChromePath()
  if (chromePath) {
    console.log(`[scrape] using Chrome at ${chromePath}`)
  } else {
    console.warn('[scrape] Chrome not found in the Puppeteer cache — relying on auto-detection. '
      + 'If scraping fails with "Could not find Chrome", install Google Chrome.')
  }

  const options = {
    companyId,
    startDate,
    combineInstallments: false,
    // Use the explicitly-resolved Chrome when available (see resolveChromePath).
    ...(chromePath ? { executablePath: chromePath } : {}),
    // Show the real browser window by default. Israeli bank sites (esp. Discount)
    // often behave differently or block headless browsers, returning UNKNOWN_ERROR.
    // Set SHOW_BROWSER=false in the environment to run headless once it's stable.
    showBrowser: process.env.SHOW_BROWSER !== 'false',
    verbose: true,            // extra library logging to the server console
    // Generous timeout: some banks (e.g. Hapoalim) require an SMS/OTP code that the
    // user types manually in the visible browser — give them time before aborting.
    timeout: 360000,          // 6 minutes per scrape
    defaultTimeout: 90000,
    // On failure, save a screenshot of the page so we can see what went wrong
    // (wrong page, OTP prompt, error message, etc.).
    // PRIVACY: this image is of the live bank page and may show the username/account
    // on screen. It is written ONLY to the git-ignored logs/ folder. Do not commit
    // logs/, and clear these screenshots when you no longer need them for debugging.
    storeFailureScreenShotPath: path.join(LOGS_DIR, `scrape-failure-${account.source}.png`),
    // Don't advertise browser automation to the bank's site (bot protection
    // looks for it), and trace the login network calls to logs/ — see
    // createPreparePage above. Both are harmless when everything works.
    args: ['--disable-blink-features=AutomationControlled'],
    preparePage: createPreparePage(account.source),
  }

  appendScrapeLog(account.source, `=== scrape started: account ${account.id}, Chrome ${chromePath || '(auto)'} ===`)

  let result
  try {
    const scraper = createScraper(options)
    result = await scraper.scrape(credentials)
  } catch (err) {
    // Log the technical error for debugging — redacted, the library's messages
    // can include the login request body (ID number, card digits)
    const safeMessage = redactText(err.message)
    console.error(`[scrape] ${account.source} exception:`, safeMessage)
    appendScrapeLog(account.source, `=== EXCEPTION: ${safeMessage} ===`)
    logActivity('scrape_error', account.source, 'exception during scrape')
    return { success: false, errorType: 'EXCEPTION', errorMessage: safeMessage }
  } finally {
    // Best-effort: clear the decrypted credentials reference
    credentials = null
  }

  if (!result.success) {
    // Redact once here so the console, the log file and the on-screen error
    // (routes/scrape.js shows errorMessage for unknown error types) are all safe.
    result = { ...result, errorMessage: redactText(result.errorMessage) }
    console.error(`[scrape] ${account.source} failed:`, result.errorType, '-', result.errorMessage)
    appendScrapeLog(account.source, `=== FAILED: ${result.errorType} - ${result.errorMessage} ===`)
    logActivity('scrape_error', account.source, result.errorType || 'unknown')
    return result
  }

  appendScrapeLog(account.source, `=== login OK, ${(result.accounts || []).length} account(s) returned ===`)

  // Back up the DB before writing any imported data
  backupDatabase()

  // Save every account returned. One bank/card login can return several
  // accounts or cards — we save them all and report a per-account breakdown.
  const stats = { inserted: 0, updated: 0, skipped: 0, removedPending: 0 }
  const breakdown = []
  const nowISO = new Date().toISOString()
  const db = getDb()
  for (const scrapedAccount of result.accounts || []) {
    const s = saveAccountTransactions(account, scrapedAccount)
    stats.inserted += s.inserted
    stats.updated  += s.updated
    stats.skipped  += s.skipped
    stats.removedPending += s.removedPending || 0
    // Store the balance "as of update day" for this account/card. Banks provide a
    // real balance; for credit cards upsertBalance always stores null (Max reports
    // its used credit line, which is not account money).
    upsertBalance(db, account.id, scrapedAccount.accountNumber,
      scrapedAccount.balance ?? null, nowISO)
    breakdown.push({
      accountNumber: scrapedAccount.accountNumber,
      total: (scrapedAccount.txns || []).length,
      balance: scrapedAccount.balance ?? null,
      ...s,
    })
  }
  stats.accountsCount = breakdown.length
  stats.breakdown = breakdown

  // Mark this account as successfully scraped now. Store local computer time
  // (not UTC) so the "last synced" label matches the clock on this machine.
  getDb().prepare(
    `UPDATE accounts SET last_scraped = datetime('now','localtime'), updated_at = datetime('now','localtime') WHERE id = ?`
  ).run(account.id)

  logActivity('scrape_success', account.source,
    `inserted ${stats.inserted}, updated ${stats.updated}, skipped ${stats.skipped}, removedPending ${stats.removedPending}`)

  return { success: true, accounts: result.accounts, stats }
}

// --- OneZero OTP linking ---------------------------------------------------
// OneZero logs in with a one-time SMS code. The first time, we trigger an SMS,
// the user types the code, and the library hands back a long-term token
// (`otpLongTermToken`) which we store so future scrapes skip the SMS entirely.
//
// The OTP context lives on the scraper instance between triggering the SMS and
// verifying the code, so we keep that one instance in memory across the two
// calls. The flow is plain HTTP (no browser), so this is cheap.

const onezeroOtpSessions = new Map()           // accountId -> { scraper, createdAt }
const OTP_SESSION_TTL_MS = 5 * 60 * 1000

// OneZero sits behind Cloudflare, which blocks Node's TLS fingerprint and returns
// an HTML challenge page instead of JSON — the library then fails parsing it with
// "Unexpected token '<'". Translate that into a clear message instead of leaking
// the parser error to the user.
function friendlyOneZeroError(msg) {
  if (/<!DOCTYPE|Unexpected token '<'|not valid JSON/i.test(msg || '')) {
    return 'OneZero חסום כרגע על ידי Cloudflare ולא ניתן להתחבר אוטומטית מהמחשב. נסה שוב מאוחר יותר, או הזן את התנועות ידנית.'
  }
  return msg
}

function pruneOtpSessions() {
  const now = Date.now()
  for (const [id, s] of onezeroOtpSessions) {
    if (now - s.createdAt > OTP_SESSION_TTL_MS) onezeroOtpSessions.delete(id)
  }
}

/**
 * Step 1: trigger a OneZero SMS code to the account's stored phone number.
 * Keeps the scraper instance (holding the OTP context) for the verify step.
 * @returns {Promise<{success:boolean, errorMessage?:string}>}
 */
export async function oneZeroStartOtp(account) {
  if (account.source !== 'onezero') return { success: false, errorMessage: 'Not a OneZero account' }
  let credentials
  try { credentials = JSON.parse(decrypt(account.credentials)) }
  catch { return { success: false, errorMessage: 'Could not decrypt credentials' } }

  const phoneNumber = String(credentials.phoneNumber || '').trim()
  credentials = null
  if (!phoneNumber) {
    return { success: false, errorMessage: 'מספר טלפון חסר — ערוך את החשבון והוסף טלפון בפורמט בינלאומי (לדוגמה +97250...)' }
  }
  if (!phoneNumber.startsWith('+')) {
    return { success: false, errorMessage: 'מספר הטלפון חייב להתחיל ב-+ וקידומת מדינה (לדוגמה +97250...)' }
  }

  pruneOtpSessions()
  try {
    const scraper = createScraper({ companyId: CompanyTypes.oneZero, startDate: new Date(), showBrowser: false, verbose: false })
    const r = await scraper.triggerTwoFactorAuth(phoneNumber)
    if (!r || r.success === false) {
      return { success: false, errorMessage: friendlyOneZeroError(r?.errorMessage) || 'שליחת קוד ה-SMS נכשלה' }
    }
    onezeroOtpSessions.set(account.id, { scraper, createdAt: Date.now() })
    return { success: true }
  } catch (err) {
    console.error('[onezero] triggerTwoFactorAuth failed:', err.message)
    return { success: false, errorMessage: friendlyOneZeroError(err.message) }
  }
}

/**
 * Step 2: verify the SMS code, obtain the long-term token, and store it in the
 * account's credentials so future scrapes need no OTP.
 * @returns {Promise<{success:boolean, errorMessage?:string}>}
 */
export async function oneZeroVerifyOtp(account, otpCode) {
  const session = onezeroOtpSessions.get(account.id)
  if (!session) return { success: false, errorMessage: 'תוקף הבקשה פג — התחל מחדש את החיבור ב-SMS' }
  const code = String(otpCode || '').trim()
  if (!code) return { success: false, errorMessage: 'הזן את קוד ה-SMS' }

  try {
    const r = await session.scraper.getLongTermTwoFactorToken(code)
    if (!r || r.success === false || !r.longTermTwoFactorAuthToken) {
      return { success: false, errorMessage: friendlyOneZeroError(r?.errorMessage) || 'קוד שגוי או שפג תוקפו' }
    }
    // Merge the long-term token into the stored credentials (re-encrypt).
    let credentials = JSON.parse(decrypt(account.credentials))
    credentials.otpLongTermToken = r.longTermTwoFactorAuthToken
    getDb().prepare(`UPDATE accounts SET credentials = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(encrypt(JSON.stringify(credentials)), account.id)
    credentials = null
    onezeroOtpSessions.delete(account.id)
    logActivity('onezero_linked', account.source, `account ${account.id}`)
    return { success: true }
  } catch (err) {
    console.error('[onezero] getLongTermTwoFactorToken failed:', err.message)
    return { success: false, errorMessage: friendlyOneZeroError(err.message) }
  }
}
