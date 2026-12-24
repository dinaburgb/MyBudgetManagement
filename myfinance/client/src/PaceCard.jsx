import { useState, useEffect } from 'react'
import axios from 'axios'
import { ils } from './colors.js'

const TONES = {
  above:  { text: 'text-red-400',   bar: 'bg-red-400',   title: 'יותר מהרגיל' },
  normal: { text: 'text-blue-400',  bar: 'bg-blue-400',  title: 'בטווח הרגיל' },
  below:  { text: 'text-green-400', bar: 'bg-green-400', title: 'פחות מהרגיל' },
}

const dayMonth = ymd => `${+ymd.slice(8, 10)}.${+ymd.slice(5, 7)}`

function Shell({ children }) {
  return (
    <div className="bg-gray-900 rounded-xl p-5 mb-6">
      <h3 className="text-white font-medium mb-1">עד היום בחודש, מול הרגיל</h3>
      {children}
    </div>
  )
}

/** This month's spending on a scale, with the normal range and the median marked. */
function RangeBar({ d, tone }) {
  const max = Math.max(d.actual, d.high) * 1.15 || 1
  const pct = v => `${(v / max) * 100}%`
  return (
    <div className="mt-4">
      <div className="relative h-4 bg-gray-800 rounded">
        <div className="absolute inset-y-0 bg-gray-600 rounded" style={{ right: pct(d.low), width: pct(d.high - d.low) }} />
        <div className={`absolute top-1 bottom-1 right-0 rounded ${tone.bar}`} style={{ width: pct(d.actual) }} />
        <div className="absolute -top-1 -bottom-1 w-0.5 bg-white" style={{ right: pct(d.typical) }} />
      </div>
      <div className="flex flex-wrap gap-x-5 gap-y-1 mt-2 text-xs text-gray-400">
        <span className="flex items-center gap-1.5"><span className={`w-3 h-2 rounded-sm ${tone.bar}`} />החודש</span>
        <span className="flex items-center gap-1.5"><span className="w-0.5 h-3 bg-white" />חציון: {ils(d.typical)}</span>
        <span className="flex items-center gap-1.5"><span className="w-3 h-2 rounded-sm bg-gray-600" />טווח רגיל: {ils(d.low)} עד {ils(d.high)}</span>
      </div>
    </div>
  )
}

function Drivers({ title, items, className }) {
  if (!items.length) return null
  return (
    <div>
      <div className="text-gray-400 text-xs mb-1">{title}</div>
      {items.map(g => (
        <div key={g.category} className="flex justify-between gap-4 text-sm py-0.5"
             title={`החודש ${ils(g.actual)}, בדרך כלל ${ils(g.typical)}`}>
          <span className="text-gray-200">{g.category}</span>
          <span className={`font-mono ${className}`}>{ils(Math.abs(g.diff))}</span>
        </div>
      ))}
    </div>
  )
}

/** Month-to-date spending against the median of the same days in past months. */
export default function PaceCard() {
  const [d, setD] = useState(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    axios.get('/api/stats/pace').then(res => setD(res.data)).catch(() => setFailed(true))
  }, [])

  if (failed) return <Shell><p className="text-sm text-gray-400">לא ניתן לטעון את ההשוואה.</p></Shell>
  if (!d) return null
  if (d.status === 'no-sync') return <Shell><p className="text-sm text-gray-400">אין עדיין נתונים. עדכן את החשבונות כדי לראות את ההשוואה.</p></Shell>
  if (d.status === 'stale') return <Shell><p className="text-sm text-gray-400">אין עדיין יום מלא מהחודש הנוכחי. העדכון האחרון היה ב-{dayMonth(d.lastSync)}.</p></Shell>
  if (d.status === 'no-history') return <Shell><p className="text-sm text-gray-400">צריך לפחות 3 חודשים מלאים להשוואה. כרגע יש {d.monthsCount}.</p></Shell>

  const tone = TONES[d.status]
  const gap = Math.round(Math.abs(d.diff))
  return (
    <Shell>
      <p className="text-xs text-gray-500">
        הוצאות מ-1 עד {dayMonth(d.cutoff)}, מול אותם ימים ב-{d.monthsCount} החודשים הקודמים
      </p>
      <div className="grid gap-6 lg:grid-cols-3 mt-3">
        <div className="lg:col-span-2">
          <div className="flex flex-wrap items-baseline gap-x-3">
            <span className="text-2xl font-bold text-white font-mono">{ils(d.actual)}</span>
            <span className={`font-medium ${tone.text}`}>{tone.title}</span>
            {gap > 0 && (
              <span className="text-sm text-gray-400">
                {ils(gap)} {d.diff > 0 ? 'מעל החציון' : 'מתחת לחציון'}
                {d.diffPct != null && ` (${Math.abs(Math.round(d.diffPct * 100))}%)`}
              </span>
            )}
          </div>
          <RangeBar d={d} tone={tone} />
          <p className="text-sm text-gray-300 mt-4">
            תחזית לסוף החודש: <span className="font-mono text-white">{ils(d.forecast.total)}</span>
            <span className="text-gray-400"> (בין {ils(d.forecast.low)} ל-{ils(d.forecast.high)}). חודש טיפוסי: {ils(d.forecast.typicalMonth)}</span>
          </p>
        </div>
        <div className="space-y-3">
          <Drivers title="יותר מהרגיל" items={d.drivers.more} className="text-red-400" />
          <Drivers title="פחות מהרגיל" items={d.drivers.less} className="text-green-400" />
        </div>
      </div>
      {d.behind.length > 0 && (
        <p className="text-xs text-amber-400 mt-4">
          לא עודכנו בעדכון האחרון: {d.behind.map(a => a.name).join(', ')}. ייתכן שחסרות הוצאות.
        </p>
      )}
    </Shell>
  )
}
