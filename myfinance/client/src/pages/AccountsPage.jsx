import { useState, useEffect } from 'react'
import { Plus, Trash2, Edit2, CheckCircle, XCircle, Building2, RefreshCw, ChevronDown, ChevronLeft, ArrowUp, ArrowDown, Eye, EyeOff, CreditCard } from 'lucide-react'
import axios from 'axios'
import { ils } from '../colors.js'

const SOURCES = [
  'hapoalim', 'discount', 'fibi', 'mizrahi', 'onezero',
  'isracard', 'cal', 'max'
]

const SOURCE_LABELS = {
  hapoalim: 'בנק הפועלים',
  discount: 'בנק דיסקונט',
  fibi:     'הבינלאומי (FIBI)',
  mizrahi:  'מזרחי טפחות',
  onezero:  'וואן זירו',
  isracard: 'ישראכרט',
  cal:      'ויזה כאל',
  max:      'מקס',
}

// Which fields each source needs
const CREDENTIAL_FIELDS = {
  hapoalim:  [{ key: 'userCode',  label: 'קוד משתמש' }, { key: 'password', label: 'סיסמה', secret: true }],
  discount:  [{ key: 'id',        label: 'תעודת זהות' }, { key: 'password', label: 'סיסמה', secret: true }, { key: 'num', label: 'קוד משתמש' }],
  fibi:      [{ key: 'username',  label: 'שם משתמש'  }, { key: 'password', label: 'סיסמה', secret: true }],
  mizrahi:   [{ key: 'username',  label: 'שם משתמש'  }, { key: 'password', label: 'סיסמה', secret: true }],
  onezero:   [{ key: 'email',     label: 'אימייל'    }, { key: 'password', label: 'סיסמה', secret: true }, { key: 'phoneNumber', label: 'טלפון (בינלאומי, +972...)', placeholder: '+97250...' }],
  isracard:  [{ key: 'id',        label: 'תעודת זהות' }, { key: 'card6Digits', label: '6 ספרות בכרטיס' }, { key: 'password', label: 'סיסמה', secret: true }],
  cal:       [{ key: 'username',  label: 'שם משתמש'  }, { key: 'password', label: 'סיסמה', secret: true }],
  max:       [{ key: 'username',  label: 'שם משתמש'  }, { key: 'password', label: 'סיסמה', secret: true }],
}

const PRESET_OWNERS = ['Me', 'Partner', 'Joint']

// Credit-card sources show one "account number" per card, so we word the
// sub-account breakdown as cards rather than accounts.
const CARD_SOURCES = new Set(['cal', 'isracard', 'max'])
const isCard = source => CARD_SOURCES.has(source)

// Upcoming card charge. Cards report no balance, so what matters for them is
// how much the issuer is about to debit, and when. 'YYYY-MM-DD' -> 'DD/MM'.
const fmtDay = ymd => {
  const [, m, d] = String(ymd || '').split('-')
  return d && m ? `${d}/${m}` : ''
}
const fmtFullDay = ymd => {
  const [y, m, d] = String(ymd || '').split('-')
  return d && m && y ? `${d}/${m}/${y}` : ''
}
// The server sends a positive amount when money leaves the account; a negative
// one means refunds on that date outweigh the charges.
const chargeLabel = amount => (amount < 0 ? 'לזכות' : 'לחיוב')
// One date, or a range, for the cards' combined charge: "09/11" / "09/11–14/11".
const rangeLabel = (from, to) =>
  (from === to ? fmtDay(from) : `${fmtDay(from)}–${fmtDay(to)}`)
const chargeTitle = (ymd, txns) =>
  `סכום לחיוב הקרוב, בתאריך ${fmtFullDay(ymd)} — סכום ${txns} התנועות שנרשמו למועד זה (כולל תשלומים וזיכויים). ` +
  `הסכום עשוי לגדול עד מועד החיוב ומתעדכן בכל סינכרון.`
// A login's figure adds up the next charge of each of its cards, which may fall
// on different dates — then it is a range, not one date.
const loginChargeTitle = (from, to, txns) =>
  (from === to
    ? `סכום לחיוב הקרוב, בתאריך ${fmtFullDay(from)}`
    : `סכום החיובים הקרובים של כל הכרטיסים בהתחברות, בין ${fmtFullDay(from)} ל-${fmtFullDay(to)}`) +
  ` — סכום ${txns} התנועות שנרשמו למועדים אלה (כולל תשלומים וזיכויים). ` +
  `נספרים רק כרטיסים שמסומנים כנכללים בחישובים. הסכום עשוי לגדול עד מועד החיוב ומתעדכן בכל סינכרון.`
// Shown on a figure that belongs to a login the user took out of the totals:
// the number is still there, but greyed out and marked as informational.
const OUT_OF_TOTALS_TITLE = 'ההתחברות כולה לא נכללת בחישובים — הסכום מוצג לידיעה בלבד ואינו נספר בשום סיכום.'

function AccountForm({ initial, onSave, onCancel }) {
  const [name,   setName]   = useState(initial?.name   || '')
  const [source, setSource] = useState(initial?.source || 'hapoalim')
  // Owner can be a preset (Me/Partner/Joint) or a custom name via "Other".
  const initialOwner = initial?.owner || 'Me'
  const initialIsPreset = PRESET_OWNERS.includes(initialOwner)
  const [ownerSelect, setOwnerSelect] = useState(initialIsPreset ? initialOwner : 'Other')
  const [customOwner, setCustomOwner] = useState(initialIsPreset ? '' : initialOwner)
  // The effective owner value that gets saved
  const owner = ownerSelect === 'Other' ? customOwner.trim() : ownerSelect
  const [creds,  setCreds]  = useState({})
  const [showSecret, setShowSecret] = useState({})   // field key -> reveal password
  const [saving, setSaving] = useState(false)
  const [error,  setError]  = useState('')

  const fields = CREDENTIAL_FIELDS[source] || []
  // Editing the same bank/card type: the stored password stays unless retyped.
  const keepsStoredSecrets = !!initial?.id && source === initial.source

  // Show the stored username / ID / card digits (never the password).
  useEffect(() => {
    if (!initial?.id) return
    let alive = true
    axios.get(`/api/accounts/${initial.id}/login-fields`)
      .then(r => { if (alive) setCreds(prev => ({ ...r.data, ...prev })) })
      .catch(() => {})
    return () => { alive = false }
  }, [initial?.id])

  async function handleSubmit(e) {
    e.preventDefault()
    setError('')

    if (ownerSelect === 'Other' && !customOwner.trim()) {
      setError('נא להזין שם בעלים')
      return
    }

    for (const f of fields) {
      if (f.secret && keepsStoredSecrets) continue   // blank = keep stored
      if (!creds[f.key]) {
        setError(`נא למלא: ${f.label}`)
        return
      }
    }

    setSaving(true)
    try {
      const payload = {
        name: name || SOURCE_LABELS[source],
        source,
        owner,
        credentials: JSON.stringify(creds),
      }
      if (initial?.id) {
        await axios.put(`/api/accounts/${initial.id}`, payload)
      } else {
        await axios.post('/api/accounts', payload)
      }
      onSave()
    } catch (err) {
      setError(err.response?.data?.error || 'שמירת החשבון נכשלה')
    } finally {
      setSaving(false)
    }
  }

  return (
    // autoComplete="off" on the form + "new-password" on secret fields: Chrome
    // ignores plain "off" on login-looking fields and would refill the user's
    // saved bank username/password over what they type.
    <form onSubmit={handleSubmit} autoComplete="off" className="space-y-4">
      <div>
        <h3 className="font-semibold text-white text-lg">
          {initial ? 'עריכת חשבון' : 'הוספת חשבון חדש'}
        </h3>
        {/* Name the account being edited loudly — saving into the wrong
            account is easy to do and hard to notice. */}
        {initial && (
          <div className="mt-2 bg-blue-500/10 border border-blue-500/30 rounded-lg px-3 py-2">
            <div className="text-white font-medium">{initial.name}</div>
            <div className="text-sm text-gray-400">{SOURCE_LABELS[initial.source]} · {initial.owner}</div>
          </div>
        )}
      </div>

      {/* Source */}
      <div>
        <label className="block text-sm text-gray-400 mb-1">בנק / כרטיס</label>
        <select
          value={source}
          onChange={e => { setSource(e.target.value); setCreds({}) }}
          className="w-full bg-gray-700 text-white rounded-lg px-3 py-2 outline-none focus:ring-2 focus:ring-blue-500"
        >
          {SOURCES.map(s => (
            <option key={s} value={s}>{SOURCE_LABELS[s]}</option>
          ))}
        </select>
      </div>

      {/* Display name */}
      <div>
        <label className="block text-sm text-gray-400 mb-1">שם תצוגה (לא חובה)</label>
        <input
          type="text"
          value={name}
          onChange={e => setName(e.target.value)}
          placeholder={SOURCE_LABELS[source]}
          className="w-full bg-gray-700 text-white rounded-lg px-3 py-2 outline-none focus:ring-2 focus:ring-blue-500 placeholder-gray-500"
        />
      </div>

      {/* Owner */}
      <div>
        <label className="block text-sm text-gray-400 mb-1">בעלים</label>
        <select
          value={ownerSelect}
          onChange={e => setOwnerSelect(e.target.value)}
          className="w-full bg-gray-700 text-white rounded-lg px-3 py-2 outline-none focus:ring-2 focus:ring-blue-500"
        >
          <option value="Me">אני</option>
          <option value="Partner">שותף/ה</option>
          <option value="Joint">משותף</option>
          <option value="Other">אחר…</option>
        </select>
        {ownerSelect === 'Other' && (
          <input
            type="text"
            value={customOwner}
            onChange={e => setCustomOwner(e.target.value)}
            placeholder="הזן שם בעלים"
            className="w-full mt-2 bg-gray-700 text-white rounded-lg px-3 py-2 outline-none focus:ring-2 focus:ring-blue-500 placeholder-gray-500"
          />
        )}
      </div>

      {/* Credential fields */}
      <div className="space-y-3">
        <p className="text-sm text-gray-400 font-medium">פרטי התחברות</p>
        {fields.map(f => (
          <div key={f.key}>
            <label className="block text-sm text-gray-400 mb-1">{f.label}</label>
            <div className="relative">
              <input
                type={f.secret && !showSecret[f.key] ? 'password' : 'text'}
                value={creds[f.key] || ''}
                onChange={e => setCreds(prev => ({ ...prev, [f.key]: e.target.value }))}
                placeholder={f.secret && keepsStoredSecrets ? 'שמורה — השאר ריק כדי לא לשנות' : (f.placeholder || '')}
                className={`w-full bg-gray-700 text-white rounded-lg px-3 py-2 outline-none focus:ring-2 focus:ring-blue-500 placeholder-gray-500 ${f.secret ? 'pl-10' : ''}`}
                name={`acct-${f.key}`}
                autoComplete={f.secret ? 'new-password' : 'off'}
                data-lpignore="true"
                data-1p-ignore="true"
                data-bwignore="true"
              />
              {f.secret && (
                <button
                  type="button"
                  onClick={() => setShowSecret(s => ({ ...s, [f.key]: !s[f.key] }))}
                  title={showSecret[f.key] ? 'הסתר' : 'הצג'}
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-white"
                >
                  {showSecret[f.key] ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              )}
            </div>
          </div>
        ))}
      </div>

      {error && <p className="text-red-400 text-sm">{error}</p>}

      <div className="flex gap-3 pt-2">
        <button
          type="submit"
          disabled={saving}
          className="flex-1 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-medium py-2 rounded-lg transition-colors"
        >
          {saving ? 'שומר...' : 'שמירה'}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="flex-1 bg-gray-700 hover:bg-gray-600 text-white font-medium py-2 rounded-lg transition-colors"
        >
          ביטול
        </button>
      </div>
    </form>
  )
}

/** Slide-in panel on the left edge (the page is RTL, so the list stays in view
 *  on the right). Closes on Escape or a click on the dimmed backdrop. */
function SidePanel({ onClose, children }) {
  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true">
      <div className="absolute inset-0 bg-black/50" onClick={onClose} />
      <div className="absolute inset-y-0 left-0 w-full max-w-md bg-gray-800 shadow-2xl border-r border-gray-700 overflow-y-auto p-5">
        <button
          type="button"
          onClick={onClose}
          title="סגור"
          className="absolute top-4 left-4 text-gray-400 hover:text-white transition-colors"
        >
          <XCircle className="w-5 h-5" />
        </button>
        {children}
      </div>
    </div>
  )
}

export default function AccountsPage() {
  const [accounts, setAccounts] = useState([])
  const [loading,  setLoading]  = useState(true)
  const [showForm, setShowForm] = useState(false)
  const [editing,  setEditing]  = useState(null)
  // Sum of every included card's next charge (null until loaded / on failure).
  const [chargeTotal, setChargeTotal] = useState(null)

  async function load() {
    try {
      const [res, total] = await Promise.all([
        axios.get('/api/accounts'),
        axios.get('/api/accounts/upcoming-charge').catch(() => null),
      ])
      setAccounts(res.data)
      setChargeTotal(total ? total.data : null)
    } catch {
      // will show empty state
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [])

  // Which account is awaiting a delete/clean confirmation
  const [confirmId, setConfirmId] = useState(null)

  // Remove an account. withData=true also deletes its transactions & balances
  // ("clean account"), so nothing from it appears anywhere.
  async function removeAccount(id, withData) {
    await axios.delete(`/api/accounts/${id}`, { params: withData ? { withData: 1 } : {} })
    setConfirmId(null)
    load()
  }

  function handleSaved() {
    setShowForm(false)
    setEditing(null)
    load()
  }

  // Which account is currently syncing, and the last result message
  const [syncingId, setSyncingId] = useState(null)
  const [syncMsg, setSyncMsg]     = useState(null)

  // Bulk selection / sync
  const [selectedIds, setSelectedIds] = useState(() => new Set())
  const [bulk, setBulk] = useState(null)   // { current, total, name } while running, or summary

  const allSelected = accounts.length > 0 && selectedIds.size === accounts.length
  function toggleSelect(id) {
    setSelectedIds(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })
  }
  function toggleSelectAll() {
    setSelectedIds(allSelected ? new Set() : new Set(accounts.map(a => a.id)))
  }

  // Sync every selected account, one after another (each may open a browser / OTP).
  async function syncSelected() {
    const ids = accounts.filter(a => selectedIds.has(a.id)).map(a => a.id)
    if (ids.length === 0) return
    const totals = { inserted: 0, updated: 0, skipped: 0, failed: 0 }
    for (let i = 0; i < ids.length; i++) {
      const acc = accounts.find(a => a.id === ids[i])
      setBulk({ current: i + 1, total: ids.length, name: acc?.name })
      try {
        const res = await axios.post(`/api/scrape/account/${ids[i]}`)
        const s = res.data.stats || {}
        totals.inserted += s.inserted || 0
        totals.updated  += s.updated  || 0
        totals.skipped  += s.skipped  || 0
      } catch {
        totals.failed += 1
      }
    }
    setBulk({ done: true, ...totals, count: ids.length })
    load()
  }

  // Sub-accounts (account numbers under one login) — expand & toggle inclusion.
  const [subOpen, setSubOpen] = useState(() => new Set())
  const [subData, setSubData] = useState({})   // account_id -> [{ account_number, included, ... }]

  async function loadSubs(id) {
    try {
      const res = await axios.get(`/api/accounts/${id}/subaccounts`)
      setSubData(prev => ({ ...prev, [id]: res.data }))
    } catch { /* leave undefined */ }
  }
  async function toggleSubOpen(id) {
    setSubOpen(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })
    if (!subData[id]) await loadSubs(id)
  }
  async function toggleSubInclude(accId, number, include) {
    setSubData(prev => ({
      ...prev,
      [accId]: prev[accId].map(s => s.account_number === number ? { ...s, included: include } : s),
    }))
    try {
      await axios.put(`/api/accounts/${accId}/subaccounts`, { account_number: number, include })
    } catch {
      loadSubs(accId)
    }
    load()  // refresh login-level balance / excluded badge
  }

  // Sub-account nickname: type updates locally, save on blur (no totals impact).
  function setSubLabelLocal(accId, number, label) {
    setSubData(prev => ({
      ...prev,
      [accId]: prev[accId].map(s => s.account_number === number ? { ...s, label } : s),
    }))
  }
  async function saveSubLabel(accId, number, label) {
    try {
      await axios.put(`/api/accounts/${accId}/subaccounts`, { account_number: number, label })
    } catch {
      loadSubs(accId)
    }
  }

  // Reorder an account one step up/down. Optimistically swap locally, then persist.
  async function moveAccount(id, direction) {
    setAccounts(prev => {
      const i = prev.findIndex(a => a.id === id)
      const j = direction === 'up' ? i - 1 : i + 1
      if (i < 0 || j < 0 || j >= prev.length) return prev
      const next = [...prev]
      ;[next[i], next[j]] = [next[j], next[i]]
      return next
    })
    try {
      await axios.put(`/api/accounts/${id}/move`, { direction })
    } catch {
      load()  // re-sync on failure
    }
  }

  // Toggle whether this account is included in totals/summaries
  async function toggleInTotals(acc) {
    const next = acc.include_in_totals ? 0 : 1
    setAccounts(prev => prev.map(a => a.id === acc.id ? { ...a, include_in_totals: next } : a))
    try {
      await axios.put(`/api/accounts/${acc.id}`, { include_in_totals: next })
    } catch {
      load()
    }
  }

  // OneZero SMS linking: { accountId, stage: 'sending'|'sent'|'verifying'|'linked', code, error }
  const [otp, setOtp] = useState(null)

  async function startOtp(acc) {
    setOtp({ accountId: acc.id, stage: 'sending', code: '', error: '' })
    try {
      await axios.post('/api/scrape/onezero/start', { accountId: acc.id })
      setOtp({ accountId: acc.id, stage: 'sent', code: '', error: '' })
    } catch (err) {
      setOtp({ accountId: acc.id, stage: 'error', code: '', error: err.response?.data?.error || 'שליחת ה-SMS נכשלה' })
    }
  }
  async function verifyOtp() {
    if (!otp?.code?.trim()) { setOtp(o => ({ ...o, error: 'הזן את הקוד שקיבלת ב-SMS' })); return }
    setOtp(o => ({ ...o, stage: 'verifying', error: '' }))
    try {
      await axios.post('/api/scrape/onezero/verify', { accountId: otp.accountId, code: otp.code })
      setOtp(o => ({ ...o, stage: 'linked', error: '' }))
    } catch (err) {
      setOtp(o => ({ ...o, stage: 'sent', error: err.response?.data?.error || 'אימות הקוד נכשל' }))
    }
  }

  async function handleSync(acc) {
    setSyncingId(acc.id)
    setSyncMsg(null)
    try {
      const res = await axios.post(`/api/scrape/account/${acc.id}`)
      const s = res.data.stats || {}
      setSyncMsg({
        id: acc.id, ok: true,
        text: `הסתיים — ${s.inserted} חדשות, ${s.updated} עודכנו, ${s.skipped} ללא שינוי`,
        accountsCount: s.accountsCount,
        breakdown: s.breakdown || [],
      })
      load()
    } catch (err) {
      setSyncMsg({
        id: acc.id, ok: false,
        text: err.response?.data?.error || 'הסנכרון נכשל',
      })
    } finally {
      setSyncingId(null)
    }
  }

  if (loading) return <div className="text-gray-400">טוען חשבונות...</div>

  return (
    <div className="max-w-2xl">
      <div className="flex items-center justify-between mb-6">
        <h2 className="text-xl font-bold text-white">חשבונות וכרטיסים</h2>
        <button
          onClick={() => { setShowForm(true); setEditing(null) }}
          className="flex items-center gap-2 bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-lg text-sm font-medium transition-colors"
        >
          <Plus className="w-4 h-4" />
          הוספת חשבון
        </button>
      </div>

      {/* Add / edit form — opens as a side panel. key: a fresh form for every
          account. Without it React reused the form's state when you clicked
          "edit" on a second account, so the first account's name/type/login
          were saved into the second one (2026-12-14 incident). */}
      {(showForm || editing) && (
        <SidePanel onClose={() => { setShowForm(false); setEditing(null) }}>
          <AccountForm
            key={editing ? `edit-${editing.id}` : 'new'}
            initial={editing}
            onSave={handleSaved}
            onCancel={() => { setShowForm(false); setEditing(null) }}
          />
        </SidePanel>
      )}

      {/* Account list */}
      {accounts.length === 0 ? (
        <div className="text-center py-16 text-gray-500">
          <Building2 className="w-12 h-12 mx-auto mb-3 opacity-30" />
          <p>אין עדיין חשבונות. לחץ על "הוספת חשבון" כדי להתחיל.</p>
        </div>
      ) : (
       <>
        {/* Total of the cards' upcoming charges — only the cards that count
            toward totals, so it matches what the rest of the app sums. */}
        {chargeTotal && chargeTotal.cards > 0 && (
          <div
            className="flex flex-wrap items-center gap-x-4 gap-y-1 mb-3 bg-gray-900 rounded-xl px-4 py-3 border border-amber-400/20"
            title={`סכום החיוב הקרוב של כל כרטיס, עבור הכרטיסים שנכללים בחישובים בלבד. ` +
                   `הסכום מתעדכן בכל סינכרון ועשוי לגדול עד מועד החיוב.`}
          >
            <span className="flex items-center gap-2 text-sm text-gray-300">
              <CreditCard className="w-4 h-4 text-amber-300" />
              {chargeTotal.amount < 0 ? 'סך הזיכוי הקרוב בכרטיסים' : 'סך החיוב הקרוב בכרטיסים'}
            </span>
            <span className="font-mono text-lg font-semibold text-amber-300">
              {ils(Math.abs(chargeTotal.amount))}
            </span>
            <span className="text-xs text-gray-500">
              {chargeTotal.cards} כרטיסים · {rangeLabel(chargeTotal.from, chargeTotal.to)} · {chargeTotal.txns} תנועות
            </span>
            {chargeTotal.skipped.cards > 0 && (
              <span className="text-xs text-amber-500/80">
                לא נכללו {chargeTotal.skipped.cards} כרטיסים ({ils(Math.abs(chargeTotal.skipped.amount))}) שהוצאו מהחישובים
              </span>
            )}
          </div>
        )}

        {/* Bulk toolbar: select all + update selected */}
        <div className="flex flex-wrap items-center gap-3 mb-3 bg-gray-900 rounded-xl px-4 py-3">
          <label className="flex items-center gap-2 text-sm text-gray-300 cursor-pointer select-none">
            <input type="checkbox" checked={allSelected} onChange={toggleSelectAll} className="w-4 h-4 accent-blue-600" />
            בחר הכל
          </label>
          <button
            onClick={syncSelected}
            disabled={selectedIds.size === 0 || (bulk && !bulk.done)}
            className="flex items-center gap-1.5 bg-green-600 hover:bg-green-700 disabled:opacity-40 text-white px-3 py-1.5 rounded-lg text-sm font-medium transition-colors"
          >
            <RefreshCw className={`w-4 h-4 ${bulk && !bulk.done ? 'animate-spin' : ''}`} />
            עדכן נבחרים ({selectedIds.size})
          </button>
          {bulk && !bulk.done && (
            <span className="text-sm text-gray-400">מסנכרן {bulk.current}/{bulk.total}: {bulk.name}…</span>
          )}
          {bulk && bulk.done && (
            <span className="text-sm text-green-400">
              הסתיים — {bulk.count} חשבונות, {bulk.inserted} חדשות
              {bulk.failed > 0 && <span className="text-red-400"> ({bulk.failed} נכשלו)</span>}
            </span>
          )}
        </div>

        <div className="space-y-3">
          {accounts.map((acc, idx) => (
            <div
              key={acc.id}
              className={`bg-gray-900 rounded-xl p-4 ${editing?.id === acc.id ? 'ring-2 ring-blue-500' : ''}`}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-start gap-3">
                  {/* Up/down reorder controls */}
                  <div className="flex flex-col -my-1">
                    <button
                      onClick={() => moveAccount(acc.id, 'up')}
                      disabled={idx === 0}
                      title="הזז למעלה"
                      className="text-gray-500 hover:text-white disabled:opacity-20 disabled:hover:text-gray-500 transition-colors"
                    >
                      <ArrowUp className="w-4 h-4" />
                    </button>
                    <button
                      onClick={() => moveAccount(acc.id, 'down')}
                      disabled={idx === accounts.length - 1}
                      title="הזז למטה"
                      className="text-gray-500 hover:text-white disabled:opacity-20 disabled:hover:text-gray-500 transition-colors"
                    >
                      <ArrowDown className="w-4 h-4" />
                    </button>
                  </div>
                  <input
                    type="checkbox"
                    checked={selectedIds.has(acc.id)}
                    onChange={() => toggleSelect(acc.id)}
                    className="w-4 h-4 mt-1 accent-blue-600"
                  />
                  <div>
                  <div className="flex items-center gap-3">
                    <span className="font-medium text-white">{acc.name}</span>
                    {/* Both figures count only what the user kept in the totals:
                        unticked account numbers / cards are already left out by
                        the server. A login taken out of the totals entirely keeps
                        its figure, greyed out, so it reads as informational. */}
                    {acc.balance != null && (
                      <span
                        className={`font-mono text-sm ${!acc.include_in_totals ? 'text-gray-500'
                          : acc.balance < 0 ? 'text-red-400' : 'text-green-400'}`}
                        title={acc.include_in_totals ? undefined : OUT_OF_TOTALS_TITLE}
                      >
                        יתרה: {ils(acc.balance)}
                      </span>
                    )}
                    {/* Credit cards have no balance — show the next charge instead */}
                    {acc.upcoming_charge != null && (
                      <span
                        className={`font-mono text-sm ${acc.include_in_totals ? 'text-amber-300' : 'text-gray-500'}`}
                        title={acc.include_in_totals
                          ? loginChargeTitle(acc.upcoming_charge_date, acc.upcoming_charge_to, acc.upcoming_charge_txns)
                          : OUT_OF_TOTALS_TITLE}
                      >
                        {chargeLabel(acc.upcoming_charge)} {rangeLabel(acc.upcoming_charge_date, acc.upcoming_charge_to)}: {ils(Math.abs(acc.upcoming_charge))}
                      </span>
                    )}
                  </div>
                  <div className="text-sm text-gray-400 mt-0.5">
                    {SOURCE_LABELS[acc.source]} · {acc.owner}
                    {acc.last_scraped && (
                      <span className="mr-3 text-gray-500">
                        סונכרן לאחרונה: {new Date(acc.last_scraped).toLocaleString('he-IL')}
                      </span>
                    )}
                  </div>
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  {acc.enabled
                    ? <CheckCircle className="w-4 h-4 text-green-500" />
                    : <XCircle className="w-4 h-4 text-gray-600" />
                  }
                  {/* OneZero needs an SMS-code link before it can sync */}
                  {acc.source === 'onezero' && (
                    <button
                      onClick={() => startOtp(acc)}
                      disabled={otp?.accountId === acc.id && otp.stage === 'sending'}
                      title="התחברות עם קוד SMS (פעם אחת)"
                      className="flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white px-3 py-1.5 rounded-lg text-sm font-medium transition-colors"
                    >
                      {otp?.accountId === acc.id && otp.stage === 'sending' ? 'שולח…' : 'חבר (SMS)'}
                    </button>
                  )}
                  {/* Update / sync button */}
                  <button
                    onClick={() => handleSync(acc)}
                    disabled={syncingId === acc.id}
                    className="flex items-center gap-1.5 bg-green-600 hover:bg-green-700 disabled:opacity-50 text-white px-3 py-1.5 rounded-lg text-sm font-medium transition-colors"
                  >
                    <RefreshCw className={`w-4 h-4 ${syncingId === acc.id ? 'animate-spin' : ''}`} />
                    {syncingId === acc.id ? 'מסנכרן...' : 'עדכון'}
                  </button>
                  <button
                    onClick={() => { setEditing(acc); setShowForm(false) }}
                    title="עריכת פרטי חשבון והתחברות"
                    className="text-gray-400 hover:text-white transition-colors"
                  >
                    <Edit2 className="w-4 h-4" />
                  </button>
                  <button
                    onClick={() => setConfirmId(confirmId === acc.id ? null : acc.id)}
                    className="text-gray-400 hover:text-red-400 transition-colors"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Include-in-totals toggle */}
              <label className="flex items-center gap-2 mt-3 text-sm text-gray-400 cursor-pointer select-none w-fit">
                <input
                  type="checkbox"
                  checked={!!acc.include_in_totals}
                  onChange={() => toggleInTotals(acc)}
                  className="w-4 h-4 accent-blue-600"
                />
                כלול בחישובים ובסיכומים
                {!acc.include_in_totals && (
                  <span className="text-amber-500/80 text-xs">(לא נכלל)</span>
                )}
              </label>

              {/* Sub-accounts: shown whenever this login has at least one account
                  number, so a single card/account can still be nicknamed. */}
              {acc.subaccount_count >= 1 && (
                <div className="mt-3">
                  <button
                    onClick={() => toggleSubOpen(acc.id)}
                    className="flex items-center gap-1.5 text-sm text-gray-300 hover:text-white transition-colors"
                  >
                    {subOpen.has(acc.id)
                      ? <ChevronDown className="w-4 h-4 text-gray-500" />
                      : <ChevronLeft className="w-4 h-4 text-gray-500" />}
                    {acc.subaccount_count > 1
                      ? `${isCard(acc.source) ? 'פירוט כרטיסים' : 'פירוט חשבונות'} (${acc.subaccount_count})`
                      : (isCard(acc.source) ? 'כינוי לכרטיס' : 'כינוי לחשבון')}
                    {acc.excluded_count > 0 && (
                      <span className="text-amber-500/80 text-xs">— {acc.excluded_count} לא נכללים</span>
                    )}
                  </button>

                  {subOpen.has(acc.id) && (
                    <div className="mt-2 bg-gray-800 rounded-lg p-3 space-y-2">
                      {!subData[acc.id] ? (
                        <div className="text-gray-400 text-sm">טוען…</div>
                      ) : subData[acc.id].length === 0 ? (
                        <div className="text-gray-500 text-sm">לא נמצאו מספרי חשבון.</div>
                      ) : (
                        <>
                          {!acc.include_in_totals && (
                            <p className="text-xs text-amber-500/80">
                              ההתחברות כולה לא נכללת — הסימון כאן ישפיע רק כשתחזיר אותה לחישוב.
                            </p>
                          )}
                          {subData[acc.id].map(s => (
                            <div key={s.account_number} className="rounded-lg bg-gray-900/40 px-2.5 py-2 space-y-2">
                              <div className="flex items-center justify-between gap-3">
                                <label className="flex items-center gap-2 text-sm text-gray-300 cursor-pointer select-none">
                                  <input
                                    type="checkbox"
                                    checked={s.included}
                                    onChange={() => toggleSubInclude(acc.id, s.account_number, !s.included)}
                                    className="w-4 h-4 accent-blue-600"
                                  />
                                  <span className="font-mono">{s.account_number}</span>
                                  {s.label && <span className="text-blue-300 text-xs">· {s.label}</span>}
                                  <span className="text-gray-500 text-xs">· {s.txn_count} תנועות</span>
                                  {!s.included && <span className="text-amber-500/80 text-xs">(לא נכלל)</span>}
                                </label>
                                {/* A row always shows its own figure, even when it is
                                    unticked — that is how you see what you are leaving
                                    out — but greyed when it doesn't count. */}
                                {s.balance != null && (
                                  <span className={`font-mono text-sm ${!s.included || !acc.include_in_totals ? 'text-gray-500'
                                    : s.balance < 0 ? 'text-red-400' : 'text-green-400'}`}>
                                    {ils(s.balance)}
                                  </span>
                                )}
                                {s.upcoming_charge != null && (
                                  <span
                                    className={`font-mono text-sm whitespace-nowrap ${s.included && acc.include_in_totals ? 'text-amber-300' : 'text-gray-500'}`}
                                    title={chargeTitle(s.upcoming_charge_date, s.upcoming_charge_txns)}
                                  >
                                    {chargeLabel(s.upcoming_charge)} {fmtDay(s.upcoming_charge_date)}: {ils(Math.abs(s.upcoming_charge))}
                                  </span>
                                )}
                              </div>
                              <input
                                type="text"
                                value={s.label || ''}
                                onChange={e => setSubLabelLocal(acc.id, s.account_number, e.target.value)}
                                onBlur={e => saveSubLabel(acc.id, s.account_number, e.target.value)}
                                placeholder={isCard(acc.source) ? 'כינוי לכרטיס (לא חובה)' : 'כינוי לחשבון (לא חובה)'}
                                className="w-full bg-gray-700 text-white rounded-lg px-2.5 py-1.5 text-sm outline-none focus:ring-2 focus:ring-blue-500 placeholder-gray-500"
                              />
                            </div>
                          ))}
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Delete / clean confirmation */}
              {confirmId === acc.id && (
                <div className="mt-3 bg-gray-800 rounded-lg p-3">
                  <p className="text-sm text-gray-300 mb-3">
                    מה לעשות עם החשבון "{acc.name}"?
                    {acc.txn_count > 0 && (
                      <span className="text-gray-400"> ({acc.txn_count} תנועות שמורות)</span>
                    )}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      onClick={() => removeAccount(acc.id, true)}
                      className="bg-red-600 hover:bg-red-700 text-white px-3 py-1.5 rounded-lg text-sm font-medium transition-colors"
                    >
                      נקה הכול{acc.txn_count > 0 ? ` (כולל ${acc.txn_count} תנועות)` : ''}
                    </button>
                    <button
                      onClick={() => removeAccount(acc.id, false)}
                      className="bg-gray-700 hover:bg-gray-600 text-white px-3 py-1.5 rounded-lg text-sm font-medium transition-colors"
                    >
                      הסר חשבון בלבד (שמור תנועות)
                    </button>
                    <button
                      onClick={() => setConfirmId(null)}
                      className="text-gray-400 hover:text-white px-3 py-1.5 text-sm transition-colors"
                    >
                      ביטול
                    </button>
                  </div>
                </div>
              )}

              {/* OneZero SMS linking panel */}
              {otp?.accountId === acc.id && otp.stage !== 'sending' && (
                <div className="mt-3 bg-gray-800 rounded-lg p-3">
                  {otp.stage === 'linked' ? (
                    <div className="text-sm text-green-400">
                      ✓ חובר בהצלחה. עכשיו אפשר ללחוץ "עדכון" כדי למשוך תנועות. (בפעמים הבאות לא יידרש קוד SMS.)
                    </div>
                  ) : otp.stage === 'error' ? (
                    <div className="text-sm text-red-400">{otp.error}</div>
                  ) : (
                    <div className="space-y-2">
                      <p className="text-sm text-gray-300">נשלח קוד ב-SMS. הזן אותו כאן:</p>
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          inputMode="numeric"
                          value={otp.code}
                          onChange={e => setOtp(o => ({ ...o, code: e.target.value }))}
                          onKeyDown={e => { if (e.key === 'Enter') verifyOtp() }}
                          placeholder="קוד SMS"
                          autoFocus
                          className="flex-1 bg-gray-700 text-white rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-blue-500 placeholder-gray-500"
                        />
                        <button
                          onClick={verifyOtp}
                          disabled={otp.stage === 'verifying'}
                          className="bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors"
                        >
                          {otp.stage === 'verifying' ? 'מאמת…' : 'אשר'}
                        </button>
                        <button
                          onClick={() => setOtp(null)}
                          className="text-gray-400 hover:text-white px-2 py-2 text-sm transition-colors"
                        >
                          ביטול
                        </button>
                      </div>
                      {otp.error && <p className="text-red-400 text-sm">{otp.error}</p>}
                    </div>
                  )}
                </div>
              )}

              {/* Sync result message for this account */}
              {syncMsg?.id === acc.id && (
                <div className={`mt-3 text-sm rounded-lg px-3 py-2 ${
                  syncMsg.ok ? 'bg-green-500/10 text-green-400' : 'bg-red-500/10 text-red-400'
                }`}>
                  <div>{syncMsg.text}</div>
                  {/* Per-account breakdown so you can confirm every account synced */}
                  {syncMsg.ok && syncMsg.accountsCount > 0 && (
                    <div className="mt-2 text-gray-400">
                      <div className="text-gray-300 font-medium">
                        {syncMsg.accountsCount} חשבונות תחת התחברות זו:
                      </div>
                      <ul className="mt-1 space-y-0.5">
                        {syncMsg.breakdown.map(b => (
                          <li key={b.accountNumber} className="font-mono text-xs">
                            • {b.accountNumber} — {b.total} תנועות
                            {b.inserted > 0 && <span className="text-green-400"> ({b.inserted} חדשות)</span>}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
       </>
      )}
    </div>
  )
}
