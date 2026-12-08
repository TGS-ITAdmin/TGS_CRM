import { createContext, useCallback, useContext, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api.js'
import { Loading, Modal } from './ui.jsx'
import { dateTime, money, num, shortDate } from './format.js'

/* Clickable numbers. A report (or My Day) wraps its page in <DrillProvider>
 * with the filters in force (date range, campaigns, timezone…). Any number
 * drawn with <Num> then opens the list of what it counted: the same rules as
 * the number, so the list's total always matches. Each row links to its
 * contact / deal / campaign, and the list can be downloaded as CSV. */

const DrillCtx = createContext(null)
export const useDrill = () => useContext(DrillCtx)

export function DrillProvider({ base = {}, timeZone, fetcher, children }) {
  const [open, setOpen] = useState(null)
  const show = useCallback((title, params, sub) => setOpen({ title, params: { ...base, ...params }, sub }), [base])
  return (
    <DrillCtx.Provider value={{ show }}>
      {children}
      {open && <DrillList {...open} timeZone={timeZone} fetcher={fetcher} onClose={() => setOpen(null)} />}
    </DrillCtx.Provider>
  )
}

/* A number that opens its list. Zero (or no provider) stays plain text. */
export function Num({ n, children, drill, title, className = '', style }) {
  const ctx = useDrill()
  const shown = children ?? num(n)
  if (!ctx || !drill || !Number(n)) return <span className={className} style={style}>{shown}</span>
  return (
    <button type="button" className={`num-link ${className}`} style={style} title="Click to see the list"
      onClick={(e) => { e.stopPropagation(); ctx.show(title || 'Details', drill, drill._sub) }}>
      {shown}
    </button>
  )
}

const SHOW = 500

function cell(col, row, tz, currency, detailType) {
  const v = row[col.key]
  const type = col.key === 'detail' ? detailType : col.type
  if (v === null || v === undefined || v === '') return type ? '—' : ''
  if (type === 'datetime') return dateTime(v, tz)
  if (type === 'date') return shortDate(v, tz)
  if (type === 'money') return money(v, currency || 'USD', { compact: true })
  return String(v)
}

function csvOf(columns, rows, tz, currency, detailType) {
  const esc = (x) => {
    const s = String(x ?? '')
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const plain = (col, row) => {
    const v = row[col.key]
    const type = col.key === 'detail' ? detailType : col.type
    if (v === null || v === undefined) return ''
    if (type === 'money') return v
    if (type === 'datetime' || type === 'date') return cell(col, row, tz, currency, detailType)
    return v
  }
  return [columns.map((c) => esc(c.label || c.key)).join(','), ...rows.map((r) => columns.map((c) => esc(plain(c, r))).join(','))].join('\n')
}

export function DrillList({ title, sub, params, timeZone, fetcher, onClose }) {
  const [state, setState] = useState({ loading: true })
  useEffect(() => {
    let live = true
    ;(fetcher || api.reportDrill)(params)
      .then((d) => live && setState({ loading: false, ...d }))
      .catch((e) => live && setState({ loading: false, error: e.message }))
    return () => { live = false }
  }, [JSON.stringify(params)]) // eslint-disable-line

  const download = () => {
    const blob = new Blob([csvOf(state.columns, state.rows, timeZone, state.currency, state.detailType)], { type: 'text/csv;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${title.replace(/[^\w\- ]+/g, '').replace(/\s+/g, '_').slice(0, 80) || 'list'}.csv`
    document.body.appendChild(a)
    a.click()
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove() }, 0)
  }

  const NOUN = { contact: ['contact', 'contacts'], deal: ['deal', 'deals'], enrollment: ['enrolment', 'enrolments'], work: ['item', 'items'], activity: ['entry', 'entries'] }
  const [one, many] = NOUN[state.kind] || ['entry', 'entries']
  return (
    <Modal title={title} onClose={onClose} width="wide drill">
      {sub && <div className="small faint" style={{ marginBottom: 8 }}>{sub}</div>}
      {state.loading ? <Loading /> : state.error ? (
        <div className="banner banner-warn"><span>⚠</span><div>{state.error}</div></div>
      ) : (
        <>
          <div className="row" style={{ alignItems: 'center', marginBottom: 8, gap: 8 }}>
            <span className="small faint">
              {num(state.total)} {state.total === 1 ? one : many}
              {state.rows.length > SHOW && ` · showing the first ${num(SHOW)} here, all ${num(state.rows.length)} in the CSV`}
              {state.truncated && ` · the CSV holds the first ${num(state.rows.length)}`}
            </span>
            <div className="spacer" />
            {state.rows.length > 0 && <button type="button" className="btn btn-sm" onClick={download}>Download CSV</button>}
          </div>
          {state.rows.length === 0 ? <div className="small faint">Nothing to list.</div> : (
            <div className="table-wrap" style={{ maxHeight: '62vh', overflow: 'auto' }}>
              <table className="data drill-table">
                <thead>
                  <tr>{state.columns.map((c) => <th key={c.key} className={c.type === 'money' ? 'right' : ''}>{c.label}</th>)}</tr>
                </thead>
                <tbody>
                  {state.rows.slice(0, SHOW).map((r, i) => (
                    <tr key={i}>
                      {state.columns.map((c) => {
                        const text = cell(c, r, timeZone, state.currency, state.detailType)
                        const href = c.link ? r[c.link] : null
                        return (
                          <td key={c.key} className={c.type === 'money' ? 'right' : c.type ? 'nowrap small' : 'small'}>
                            {href ? <Link to={href} onClick={onClose}>{text}</Link> : text}
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </Modal>
  )
}
