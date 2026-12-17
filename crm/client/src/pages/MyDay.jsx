import { useCallback, useEffect, useState } from 'react'
import { useUrlState } from '../components/nav.jsx'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../contexts/AuthContext.jsx'
import WorkItem from '../components/WorkItem.jsx'
import { DrillProvider, Num } from '../components/DrillList.jsx'
import { Channel, Empty, Loading, Modal } from '../components/ui.jsx'
import { useToast } from '../components/Toast.jsx'
import { ConfirmNext } from '../components/OutcomeBits.jsx'
import { requestNotificationPermission, notificationPermission } from '../components/useReminders.js'
import { num, fullName, companyName, relativeDate } from '../components/format.js'

function Section({ title, count, hot, children, empty }) {
  return (
    <div className="queue-section">
      <div className="queue-head">
        <span className="queue-title">{title}</span>
        <span className={`queue-count${hot ? ' hot' : ''}`}>{count}</span>
      </div>
      {count === 0 ? <div className="card"><div className="card-body small faint">{empty}</div></div> : children}
    </div>
  )
}

export default function MyDay({ counts }) {
  const { user, smtp, can } = useAuth()
  const [team, setTeam] = useState(null)
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [notifState, setNotifState] = useState(notificationPermission())

  const toast = useToast()
  const [refreshing, setRefreshing] = useState(false)
  const [updatedAt, setUpdatedAt] = useState(null)
  const [refreshKey, setRefreshKey] = useState(0)

  /* Reloads everything on the page: your tasks, the shared queue, emails,
     Waiting on a reply and (for managers) team escalations. `manual` = the
     Refresh button, which says so when it is done. */
  const load = useCallback(async (manual = false) => {
    if (manual === true) setRefreshing(true)
    try {
      const [day] = await Promise.all([
        api.myDay(),
        can('reports.viewTeam') ? api.escalations().then(setTeam).catch(() => {}) : null,
      ])
      setData(day)
      setUpdatedAt(new Date())
      setRefreshKey((k) => k + 1)
      if (manual === true) toast.success('My Day is up to date')
    } catch (err) {
      toast.error(`Could not refresh: ${err.message}`)
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { load() }, [load])
  // Keep the list current while the page is open: every 3 minutes, and when
  // you come back to the tab. Cards keep anything you were typing.
  useEffect(() => {
    const tick = () => { if (document.visibilityState === 'visible') load() }
    const t = setInterval(tick, 3 * 60 * 1000)
    document.addEventListener('visibilitychange', tick)
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', tick) }
  }, [load])

  if (loading) return <Loading />
  if (!data) return null

  const c = data.counts
  const greeting = new Date().getHours() < 12 ? 'Good morning' : new Date().getHours() < 18 ? 'Good afternoon' : 'Good evening'
  const nothingToDo = c.overdue + c.dueToday + c.awaitingApproval === 0 && !(data.sharedQueue?.total > 0)

  return (
    <>
      <div className="topbar">
        <div>
          <h1>My Day</h1>
          <div className="topbar-sub">
            {greeting}, {user.name.split(' ')[0]} · {new Intl.DateTimeFormat(undefined, {
              weekday: 'long', day: 'numeric', month: 'long', timeZone: user.timezone || undefined,
            }).format(new Date())}
          </div>
        </div>
        <div className="spacer" />
        {updatedAt && (
          <span className="small faint" style={{ marginRight: 8 }}>
            Updated {updatedAt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
          </span>
        )}
        <button className="btn btn-sm" disabled={refreshing} onClick={() => load(true)}>
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      <div className="page">
        {smtp?.complianceBlocked && (
          <div className="banner banner-warn">
            <span>⚠</span>
            <div>
              <strong>Email sending is switched off.</strong> {smtp.complianceBlocked}{' '}
              <Link to="/settings">Fix it in Settings →</Link>
            </div>
          </div>
        )}
        {!smtp?.configured && !smtp?.complianceBlocked && (
          <div className="banner banner-info">
            <span>ℹ</span>
            <div>
              No mail server is connected yet, so nothing can actually be sent. Drafts still queue up and
              show you exactly what would go out. <Link to="/settings">Add SMTP details →</Link>
            </div>
          </div>
        )}
        {notifState === 'default' && (
          <div className="banner banner-info">
            <span>🔔</span>
            <div style={{ flex: 1 }}>
              Turn on browser notifications and this tab will tell you when a contact comes due.
            </div>
            <button
              className="btn btn-sm"
              onClick={async () => setNotifState(await requestNotificationPermission())}
            >
              Enable
            </button>
          </div>
        )}

        {/* Each number opens the list it counts (same rules as the number). */}
        <DrillProvider fetcher={api.myDayCardList} timeZone={user?.timezone}>
        <div className="grid grid-4" style={{ marginBottom: 20 }}>
          <div className={`stat${c.overdue ? ' hot' : ''}`}>
            <div className="stat-label">Overdue</div>
            <div className="stat-value"><Num n={c.overdue} drill={{ key: 'overdue' }} title="Overdue" /></div>
            <div className="stat-sub">{c.escalated ? `${num(c.escalated)} escalated (1+ business day)` : 'past their due date'}</div>
          </div>
          <div className="stat">
            <div className="stat-label">Due today</div>
            <div className="stat-value"><Num n={c.dueToday} drill={{ key: 'today' }} title="Due today" /></div>
            <div className="stat-sub">on the clock now</div>
          </div>
          <div className="stat">
            <div className="stat-label">Awaiting approval</div>
            <div className="stat-value"><Num n={c.awaitingApproval} drill={{ key: 'awaiting' }} title="Emails awaiting approval" /></div>
            <div className="stat-sub"><Link to="/outbox">emails ready to send →</Link></div>
          </div>
          <div className="stat">
            <div className="stat-label">Done today</div>
            <div className="stat-value"><Num n={c.completedToday} drill={{ key: 'done' }} title="Done today" /></div>
            <div className="stat-sub">tasks and emails done</div>
          </div>
        </div>
        </DrillProvider>

        <MyContacts refreshKey={refreshKey} />

        {nothingToDo && (
          <div className="card" style={{ marginBottom: 20 }}>
            <Empty icon="✅" title="Your queue is clear">
              Nothing is due. New work appears here automatically as contacts reach their next stage.
              <div style={{ marginTop: 12 }}>
                <Link className="btn btn-sm" to="/contacts">Browse contacts</Link>{' '}
                <Link className="btn btn-sm" to="/campaigns">Manage campaigns</Link>
              </div>
            </Empty>
          </div>
        )}

        {team && team.total > 0 && (
          <div className="card" style={{ marginBottom: 18 }}>
            <div className="card-head">
              <h2 style={{ flex: 1 }}>Team escalations</h2>
              <span className="small faint">Tasks more than 1 business day overdue</span>
            </div>
            <div className="table-wrap">
              <table className="data">
                <thead><tr><th>Owner</th><th className="num">Escalated</th><th>Oldest</th><th>Examples</th></tr></thead>
                <tbody>
                  {team.owners.map((o) => (
                    <tr key={o.owner}>
                      <td><strong>{o.owner}</strong></td>
                      <td className="num" style={{ color: 'var(--danger)' }}>{o.count}</td>
                      <td className="nowrap small">{new Date(o.oldest).toLocaleDateString()}</td>
                      <td className="small">{o.tasks.slice(0, 3).map((t) => t.title).join(' · ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {c.overdue > 0 && (
          <Section title="Overdue" count={c.overdue} hot empty="Nothing overdue.">
            {data.overdue.map((t) => (
              <WorkItem key={t._id} task={t} onDone={load} />
            ))}
          </Section>
        )}

        <Section title="Due today" count={c.dueToday} empty="Nothing else due today.">
          {data.today.map((t) => (
            <WorkItem key={t._id} task={t} onDone={load} />
          ))}
        </Section>

        {data.sharedQueue?.total > 0 && <SharedQueue queue={data.sharedQueue} onChange={load} />}

        <WaitingReplies key={refreshKey} />

        {c.awaitingApproval > 0 && (
          <div className="queue-section">
            <div className="queue-head">
              <span className="queue-title">Emails waiting for your approval</span>
              <span className="queue-count">{c.awaitingApproval}</span>
            </div>
            <div className="card">
              <div className="card-body">
                <p className="small muted" style={{ marginBottom: 12 }}>
                  These drafts were generated when contacts reached an email stage. Nothing sends until you
                  review and click send.
                </p>
                <Link className="btn btn-primary btn-sm" to="/outbox">Review {c.awaitingApproval} draft{c.awaitingApproval === 1 ? '' : 's'} →</Link>
              </div>
            </div>
          </div>
        )}

        {data.upcoming.length > 0 && (
          <div className="queue-section">
            <div className="queue-head">
              <span className="queue-title">Coming up this week</span>
              <span className="queue-count">{data.upcoming.length}</span>
            </div>
            {data.upcoming.slice(0, 12).map((t) => (
              <WorkItem key={t._id} task={t} onDone={load} />
            ))}
          </div>
        )}
      </div>
    </>
  )
}

/* ---------------- Waiting on a reply ----------------
 * Emails and LinkedIn messages that went out before today, still on that
 * stage, with no reply logged. Log what came back in one click, or "No reply
 * yet" (hidden for a day). The outcome runs the stage's branch. */
const QUICK = {
  email: ['positive', 'other', 'not_now', 'not_interested', 'unsubscribe', 'out_of_office', 'bounced'],
  linkedin: ['invite_accepted', 'replied_positive', 'replied_other', 'replied_not_now', 'replied_not_interested'],
}

function WaitingReplies() {
  const { outcomeCatalogue } = useAuth()
  const toast = useToast()
  const [items, setItems] = useState(null)
  const [busy, setBusy] = useState('')
  const [confirm, setConfirm] = useState(null)

  const load = useCallback(() => {
    api.waitingReplies().then((d) => setItems(d.items || [])).catch(() => setItems([]))
  }, [])
  useEffect(() => { load() }, [load])
  if (!items || !items.length) return null

  const label = (ch, key) => ((outcomeCatalogue?.[ch] || []).find((o) => o.key === key) || {}).label || key

  async function log(item, key) {
    await api.addNote(item.contact._id, {
      type: 'reply_logged', channel: item.channel, outcome: key, enrollmentId: item.enrollmentId,
      body: `${label(item.channel, key)} (logged from Waiting on a reply)`,
    })
    toast.success(`${label(item.channel, key)} logged`)
    load()
  }

  async function pick(item, key) {
    setBusy(`${item.enrollmentId}:${key}`)
    try {
      const p = await api.outcomePreview({ contactId: item.contact._id, enrollmentId: item.enrollmentId, channel: item.channel, outcome: key })
      if (p.destructive) setConfirm({ item, key, plan: p.plan })
      else await log(item, key)
    } catch (err) {
      toast.error(err.message)
    } finally {
      setBusy('')
    }
  }

  return (
    <div className="queue-section">
      <div className="queue-head">
        <span className="queue-title">Waiting on a reply</span>
        <span className="queue-count">{items.length}</span>
      </div>
      <div className="card">
        <div className="card-body small muted" style={{ paddingBottom: 4 }}>
          Check the inbox or LinkedIn for each one, then log what came back. The stage's branch decides what happens next.
        </div>
        {items.map((it) => (
          <div key={`${it.enrollmentId}`} className="work-row" style={{ cursor: 'default', flexWrap: 'wrap', alignItems: 'flex-start' }}>
            <Channel value={it.channel} showLabel={false} />
            <div className="work-main" style={{ minWidth: 220 }}>
              <div className="work-name truncate">
                <Link to={`/contacts/${it.contact._id}`}>{[it.contact.firstName, it.contact.lastName].filter(Boolean).join(' ') || 'Contact'}</Link>
                <span className="faint" style={{ fontWeight: 400 }}> · {it.contact.company?.name || it.contact.companyName || ''}</span>
              </div>
              <div className="work-meta truncate">
                {it.campaign?.name} · {it.stageName} · {it.channel === 'email' ? 'sent' : 'done'} {new Date(it.at).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}
              </div>
            </div>
            <div className="row" style={{ gap: 4, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
              {(QUICK[it.channel] || []).map((k) => (
                <button key={k} className="btn btn-sm" disabled={!!busy} onClick={() => pick(it, k)}>
                  {busy === `${it.enrollmentId}:${k}` ? '…' : label(it.channel, k)}
                </button>
              ))}
              <button className="btn btn-sm btn-ghost" disabled={!!busy}
                onClick={async () => {
                  try { await api.noReplyYet(it.enrollmentId); load() } catch (err) { toast.error(err.message) }
                }}>
                No reply yet
              </button>
            </div>
          </div>
        ))}
      </div>
      {confirm && (
        <ConfirmNext
          plan={confirm.plan}
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            const c = confirm
            setConfirm(null)
            try { await log(c.item, c.key) } catch (err) { toast.error(err.message) }
          }}
        />
      )}
    </div>
  )
}

/* Steps a campaign gave to this person's role. Nobody owns them until they
 * are claimed; the first to claim gets it and it moves into their own list. */
function SharedQueue({ queue, onChange }) {
  const toast = useToast()
  const [busy, setBusy] = useState('')
  const [showAll, setShowAll] = useState(false)
  const all = [
    ...queue.tasks.map((t) => ({ ...t, kindOf: 'task' })),
    ...queue.emails.map((m) => ({ ...m, kindOf: 'email', channel: 'email', title: `Email ${[m.contact?.firstName, m.contact?.lastName].filter(Boolean).join(' ') || m.to} — ${m.stageName}` })),
  ].sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt))
  const items = showAll ? all : all.slice(0, 8)

  async function claim(it) {
    setBusy(it._id)
    try {
      await (it.kindOf === 'email' ? api.claimEmail(it._id) : api.claimTask(it._id))
      toast.success(it.kindOf === 'email' ? 'Claimed — it is in your Ready to Send' : 'Claimed — it is in your list below')
    } catch (err) {
      toast.error(err.message)
    } finally {
      setBusy('')
      onChange()
    }
  }

  return (
    <div className="queue-section">
      <div className="queue-head">
        <span className="queue-title">{queue.roleLabel} queue — open to claim</span>
        <span className="queue-count hot">{queue.total}</span>
      </div>
      <div className="card">
        <div className="card-body small muted" style={{ paddingBottom: 6 }}>
          Campaign steps given to everyone with the {queue.roleLabel} role. Claim one to make it yours; whoever claims first gets it.
        </div>
        <div className="table-wrap">
          <table className="data">
            <tbody>
              {items.map((it) => (
                <tr key={it._id}>
                  <td style={{ width: 90 }}><Channel value={it.channel} /></td>
                  <td>
                    <strong>{it.title}</strong>
                    <div className="small faint">
                      {[it.contact?.company?.name || it.contact?.companyName, it.campaign?.name].filter(Boolean).join(' · ')}
                    </div>
                  </td>
                  <td className="nowrap small">{new Date(it.dueAt).toLocaleDateString()}</td>
                  <td className="right">
                    <button className="btn btn-primary btn-sm" disabled={!!busy} onClick={() => claim(it)}>
                      {busy === it._id ? 'Claiming…' : 'Claim'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {all.length > items.length && (
          <div className="card-body">
            <button className="btn btn-sm" onClick={() => setShowAll(true)}>Show all {all.length}</button>
          </div>
        )}
        {showAll && queue.total > all.length && (
          <div className="card-body small faint">Showing the first {all.length} of {queue.total}. Claim some to see more.</div>
        )}
      </div>
    </div>
  )
}

/* What this person did to contacts, today or this week, from the activity
 * log. Each number opens the list of those contacts. */
const MY_BOXES = [
  ['owned', 'Contacts owned', 'you own right now'],
  ['created', 'Contacts created', 'added or imported by you'],
  ['status', 'Status changed', 'status, email or DNC'],
  ['reassignedIn', 'Reassigned to you', 'given to you by others'],
  ['reassignedOut', 'Reassigned away', 'you gave to someone else'],
  ['moved', 'Moved', 'to another campaign'],
  ['removed', 'Removed', 'taken out of a campaign'],
]

function MyContacts({ refreshKey }) {
  const toast = useToast()
  const [period, setPeriod] = useUrlState('mine', 'today')
  const [data, setData] = useState(null)
  const [open, setOpen] = useState(null)
  useEffect(() => {
    api.myContacts({ period }).then(setData).catch((err) => toast.error(err.message))
  }, [period, refreshKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const counts = data?.counts || {}
  return (
    <div className="card" style={{ marginBottom: 20 }}>
      <div className="card-head">
        <h2>My contacts</h2>
        <span className="small faint" style={{ flex: 1 }}>What you did to contacts {period === 'today' ? 'today' : 'this week (from Monday)'} · click a number to see them</span>
        <div className="row" style={{ gap: 4 }}>
          <button className={`btn btn-sm${period === 'today' ? ' btn-primary' : ''}`} onClick={() => setPeriod('today')}>Today</button>
          <button className={`btn btn-sm${period === 'week' ? ' btn-primary' : ''}`} onClick={() => setPeriod('week')}>This week</button>
        </div>
      </div>
      <div className="my-contacts-grid">
        {MY_BOXES.map(([key, label, sub]) => (
          <div key={key} className="my-contacts-box">
            <div className="stat-label">{label}</div>
            {data && counts[key] > 0 ? (
              <button className="link-button stat-value" title={`See the ${label.toLowerCase()}`} onClick={() => setOpen(key)}>
                {num(counts[key])}
              </button>
            ) : (
              <div className="stat-value faint">{data ? num(counts[key] || 0) : '…'}</div>
            )}
            <div className="stat-sub">{sub}</div>
          </div>
        ))}
      </div>
      {open && <MyContactsList box={open} period={period} onClose={() => setOpen(null)} />}
    </div>
  )
}

function MyContactsList({ box, period, onClose }) {
  const { user } = useAuth()
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    api.myContacts({ period, list: box }).then((d) => setData(d.list)).catch((err) => setError(err.message))
  }, [box, period])
  const label = MY_BOXES.find(([k]) => k === box)?.[1] || ''
  const when = box === 'owned' ? '' : period === 'today' ? ' today' : ' this week'
  return (
    <Modal title={`${label}${when}${data ? ` (${num(data.total)})` : ''}`} onClose={onClose} width="wide"
      footer={
        <>
          {box === 'owned' && <Link className="btn" to={`/contacts?owner=${user.id}`} onClick={onClose}>Open in Contacts</Link>}
          <div className="spacer" />
          <button className="btn" onClick={onClose}>Close</button>
        </>
      }>
      {error ? <div className="banner banner-danger">{error}</div> : !data ? <Loading /> : data.rows.length === 0 ? (
        <Empty icon="✓" title="None">Nothing here for this period.</Empty>
      ) : (
        <>
          <div className="table-wrap" style={{ maxHeight: '60vh', overflowY: 'auto' }}>
            <table className="data">
              <thead><tr><th>Contact</th><th>{box === 'owned' ? 'Status' : 'What changed'}</th><th>{box === 'owned' ? 'Last updated' : 'When'}</th></tr></thead>
              <tbody>
                {data.rows.map((r) => (
                  <tr key={r.contact._id}>
                    <td>
                      <Link to={`/contacts/${r.contact._id}`} onClick={onClose} className="strong">{fullName(r.contact)}</Link>
                      {companyName(r.contact) && <div className="small faint">{companyName(r.contact)}</div>}
                    </td>
                    <td className="small">{r.detail || '—'}</td>
                    <td className="small nowrap">{relativeDate(r.at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.total > data.rows.length && (
            <div className="small faint" style={{ marginTop: 8 }}>Showing {num(data.rows.length)} of {num(data.total)}.</div>
          )}
        </>
      )}
    </Modal>
  )
}
