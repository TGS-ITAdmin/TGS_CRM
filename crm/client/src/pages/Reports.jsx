import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { DrillProvider, Num } from '../components/DrillList.jsx'
import { Link, useSearchParams } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../contexts/AuthContext.jsx'
import { useToast } from '../components/Toast.jsx'
import { Channel, Empty, Loading, Modal } from '../components/ui.jsx'
import { CHANNEL_COLOR, Donut, FunnelChart, GroupedBars, LineChart, ValueBars } from '../components/charts.jsx'
import { num, pct, shortDate, dateTime, money, monthLabel, fullName, companyName, dueLabel } from '../components/format.js'

const TABS = [
  { key: 'pipeline', label: 'Pipeline' },
  { key: 'forecast', label: 'Forecast' },
  { key: 'funnel', label: 'Outreach funnel' },
  { key: 'channels', label: 'Channels' },
  { key: 'reps', label: 'Reps' },
  { key: 'scoreboard', label: 'Scoreboard' },
  { key: 'skipped', label: 'Skipped steps' },
]

const PRESETS = [
  { label: 'Today', days: 'today' },
  { label: 'Yesterday', days: 'yesterday' },
  { label: 'Week to date', days: 'wtd' },
  { label: 'Month to date', days: 'mtd' },
  { label: 'Last 7 days', days: 7 },
  { label: 'Last 30 days', days: 30 },
  { label: 'Last 90 days', days: 90 },
  { label: 'Last 12 months', days: 365 },
  { label: 'Custom dates…', days: 'custom' },
]

/* Timezones the report can be read in. Days (Today, Yesterday, Week to
 * date…), "due today" / "overdue" and every time shown follow the pick. */
const REPORT_TZS = [
  { value: 'Asia/Manila', label: 'PH time (Manila)', short: 'PH' },
  { value: 'America/New_York', label: 'US Eastern (New York)', short: 'ET' },
  { value: 'America/Chicago', label: 'US Central (Chicago)', short: 'CT' },
  { value: 'America/Denver', label: 'US Mountain (Denver)', short: 'MT' },
  { value: 'America/Los_Angeles', label: 'US Pacific (Los Angeles)', short: 'PT' },
]
const DEFAULT_TZ = 'Asia/Manila'
const ReportTz = createContext(DEFAULT_TZ)
const useReportTz = () => useContext(ReportTz)

// Today's date (YYYY-MM-DD) in a timezone.
const dayIn = (tz, at = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)
const addDays = (ymd, n) => new Date(Date.UTC(...ymd.split('-').map((x, i) => Number(x) - (i === 1 ? 1 : 0))) + n * 86400000).toISOString().slice(0, 10)
const offsetIn = (tz, at) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(at).map((x) => [x.type, x.value]))
  return Date.UTC(+p.year, +p.month - 1, +p.day, p.hour === '24' ? 0 : +p.hour, +p.minute, +p.second) - at.getTime()
}
// The exact moment a calendar day starts in a timezone.
const startOf = (ymd, tz) => {
  const guess = Date.UTC(...ymd.split('-').map((x, i) => Number(x) - (i === 1 ? 1 : 0)))
  let t = guess - offsetIn(tz, new Date(guess))
  t = guess - offsetIn(tz, new Date(t))
  return new Date(t)
}

/* The period as exact times in the report's timezone. Today, Week to date
 * (from Monday), Month to date and Last N days run up to the end of today;
 * Yesterday is the whole of yesterday; Custom is from the start of its
 * first day to the end of its last day. */
function rangeOf(days, custom, tz) {
  const today = dayIn(tz)
  const endOf = (ymd) => new Date(startOf(addDays(ymd, 1), tz).getTime() - 1).toISOString()
  const span = (fromYmd, toYmd) => ({ from: startOf(fromYmd, tz).toISOString(), to: endOf(toYmd), tz })
  if (days === 'custom' && custom) return span(custom.from, custom.to)
  if (days === 'yesterday') return span(addDays(today, -1), addDays(today, -1))
  if (days === 'today') return span(today, today)
  if (days === 'wtd') {
    const dow = new Date(today + 'T00:00:00Z').getUTCDay()
    return span(addDays(today, -((dow + 6) % 7)), today)
  }
  if (days === 'mtd') return span(today.slice(0, 8) + '01', today)
  return span(addDays(today, -days), today)
}

/* Length of the period in days, to pick daily or weekly scoreboard points. */
function spanDays(days, custom) {
  if (days === 'custom' && custom) return Math.round((Date.parse(custom.to) - Date.parse(custom.from)) / 86400000) + 1
  return typeof days === 'string' ? 1 : days
}

export default function Reports() {
  const { can } = useAuth()
  const isAdmin = can('reports.viewTeam')
  const toast = useToast()
  const [params, setParams] = useSearchParams()

  const tab = params.get('tab') || 'pipeline'
  const campaign = params.get('campaign') || ''
  const daysParam = params.get('days')
  const tzParam = params.get('tz')
  const tz = REPORT_TZS.some((z) => z.value === tzParam) ? tzParam : DEFAULT_TZ
  // Custom needs a valid from ≤ to, neither in the future; otherwise it waits for one.
  const todayStr = dayIn(tz)
  const cFrom = params.get('from') || ''
  const cTo = params.get('to') || ''
  const customOk = /^\d{4}-\d{2}-\d{2}$/.test(cFrom) && /^\d{4}-\d{2}-\d{2}$/.test(cTo) && cFrom <= cTo && cTo <= todayStr
  const custom = customOk ? { from: cFrom, to: cTo } : null
  const days = ['today', 'yesterday', 'wtd', 'mtd', 'custom'].includes(daysParam) ? daysParam : Number(daysParam) || 30
  const waitingForDates = days === 'custom' && !custom

  const [campaigns, setCampaigns] = useState([])
  const [summary, setSummary] = useState(null)
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const latest = useRef(0)

  const set = (patch) => {
    const next = new URLSearchParams(params)
    for (const [k, v] of Object.entries(patch)) {
      if (!v) next.delete(k)
      else next.set(k, String(v))
    }
    setParams(next)
  }

  useEffect(() => {
    api.listCampaigns().then((d) => setCampaigns(d.campaigns)).catch(() => {})
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    if (waitingForDates) { setLoading(false); return }
    const range = rangeOf(days, custom, tz)
    const key = `${tab}|${campaign}|${days}|${cFrom}|${cTo}|${tz}`
    const req = ++latest.current
    try {
      const [sum, main] = await Promise.all([
        api.reportSummary(range),
        tab === 'pipeline'
          ? api.reportPipeline(range)
          : tab === 'forecast'
          ? api.reportForecast({ months: 6, tz })
          : tab === 'funnel'
          ? campaign
            ? Promise.all(campaign.split(',').map((id) => api.reportFunnel({ ...range, campaign: id }).catch(() => null)))
            : Promise.resolve(null)
          : tab === 'channels'
          ? api.reportChannels({ ...range, campaign: campaign || undefined })
          : tab === 'reps'
          ? Promise.all([
            api.reportReps({ ...range, campaign: campaign || undefined }),
            api.reportOtherWork({ ...range, campaign: campaign || undefined }),
          ]).then(([reps, other]) => ({ ...reps, other, from: range.from, range, campaign: campaign || '' }))
          : tab === 'skipped'
          ? api.reportSkippedSteps({ ...range, campaign: campaign || undefined })
          : api.reportScoreboard({ ...range, campaign: campaign || undefined, unit: spanDays(days, custom) <= 14 ? 'day' : 'week' }),
      ])
      if (req !== latest.current) return // a newer tab/filter was picked meanwhile
      setSummary(sum)
      setData({ key, value: main, range: { ...range, campaign: campaign || undefined } })
    } catch (err) {
      if (req !== latest.current) return
      toast.error(err.message)
      setData({ key, value: null })
    } finally {
      if (req === latest.current) setLoading(false)
    }
  }, [tab, campaign, days, cFrom, cTo, tz]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { load() }, [load])

  // Lists behind the numbers use exactly the range the numbers were loaded with.
  const drillBase = useMemo(() => data?.range || {}, [data])

  return (
    <>
      <div className="topbar">
        <div>
          <h1>Reports</h1>
          <div className="topbar-sub">
            {summary ? `${shortDate(summary.range.from, tz)} – ${shortDate(summary.range.to, tz)} · ${REPORT_TZS.find((z) => z.value === tz)?.short} time` : 'Loading…'}
            {!isAdmin && ' · your contacts only'}
          </div>
        </div>
        <div className="spacer" />
        <select className="select" style={{ maxWidth: 160 }} value={days}
          onChange={(e) => {
            const v = e.target.value
            if (v === 'custom') {
              // Start from the period on screen, e.g. the last 7 days.
              const r = rangeOf(days === 'custom' ? 30 : days, custom, tz)
              set({ days: v, from: cFrom || dayIn(tz, new Date(r.from)), to: cTo || todayStr })
            } else set({ days: v, from: '', to: '' })
          }}>
          {PRESETS.map((p) => <option key={p.days} value={p.days}>{p.label}</option>)}
        </select>
        {days === 'custom' && (
          <div className="row" style={{ gap: 6, alignItems: 'center' }}>
            <input className="input" type="date" style={{ maxWidth: 150 }} value={cFrom} max={cTo || todayStr}
              aria-label="From" onChange={(e) => set({ from: e.target.value })} />
            <span className="small faint">to</span>
            <input className="input" type="date" style={{ maxWidth: 150 }} value={cTo} min={cFrom} max={todayStr}
              aria-label="To" onChange={(e) => set({ to: e.target.value })} />
          </div>
        )}
        <select className="select" style={{ maxWidth: 210 }} value={tz} title="Timezone for the dates, days and times in these reports"
          aria-label="Timezone" onChange={(e) => set({ tz: e.target.value === DEFAULT_TZ ? '' : e.target.value })}>
          {REPORT_TZS.map((z) => <option key={z.value} value={z.value}>{z.label}</option>)}
        </select>
        <CampaignPicker
          campaigns={campaigns}
          value={campaign ? campaign.split(',') : []}
          emptyLabel={tab === 'funnel' ? 'Pick campaigns…' : 'All campaigns'}
          onChange={(ids) => set({ campaign: ids.join(',') })}
        />
      </div>

      <ReportTz.Provider value={tz}>
      <DrillProvider base={drillBase} timeZone={tz}>
      <div className="page">
        {summary && (
          <div className="grid grid-3" style={{ marginBottom: 18 }}>
            <div className="stat">
              <div className="stat-label">Contacts</div>
              <div className="stat-value"><Num n={summary.totalContacts} drill={{ metric: 'sum_contacts' }} title="Contacts" /></div>
              <div className="stat-sub">+<Num n={summary.newContacts} drill={{ metric: 'sum_contacts', key: 'new' }} title="Contacts added in range" /> added in range</div>
            </div>
            <div className="stat">
              <div className="stat-label">In campaigns</div>
              <div className="stat-value"><Num n={summary.activeEnrollments} drill={{ metric: 'sum_enrolled' }} title="In campaigns · active enrolments" /></div>
              <div className="stat-sub">active enrollments</div>
            </div>
            <div className="stat">
              <div className="stat-label">Outreach done</div>
              <div className="stat-value"><Num n={summary.touches} drill={{ metric: 'sum_outreach' }} title="Outreach done" /></div>
              <div className="stat-sub">
                emails, messages and calls
                {summary.attemptsDue !== undefined && (
                  <div title="Outreach due: calls, LinkedIn tasks and emails scheduled in this range, and how many of them were done">
                    Outreach due: <strong><Num n={summary.attemptsCompleted} drill={{ metric: 'sum_due', key: 'done' }} title="Outreach due · Done" /></strong> done of <Num n={summary.attemptsDue} drill={{ metric: 'sum_due' }} title="Outreach due" />
                    {summary.attemptsDue > 0 && <> · {pct(Math.round((summary.attemptsCompleted / summary.attemptsDue) * 1000) / 10)}</>}
                  </div>
                )}
              </div>
            </div>
            <div className="stat">
              <div className="stat-label">Open pipeline</div>
              <div className="stat-value">
                <Num n={summary.pipeline?.openCount ?? 0} drill={{ metric: 'sum_deals', key: 'open' }} title="Open pipeline">{money(summary.pipeline?.tcvUsd ?? 0, summary.reportingCurrency, { compact: true })}</Num>
              </div>
              <div className="stat-sub">
                <Num n={summary.pipeline?.openCount ?? 0} drill={{ metric: 'sum_deals', key: 'open' }} title="Open pipeline" /> deals ·{' '}
                {money(summary.pipeline?.weightedUsd ?? 0, summary.reportingCurrency, { compact: true })} weighted
              </div>
            </div>
            <div className="stat">
              <div className="stat-label">Won in range</div>
              <div className="stat-value" style={{ color: 'var(--ok)' }}>
                <Num n={summary.won?.count ?? 0} drill={{ metric: 'sum_deals', key: 'won' }} title="Won in range">{money(summary.won?.tcvUsd ?? 0, summary.reportingCurrency, { compact: true })}</Num>
              </div>
              <div className="stat-sub"><Num n={summary.won?.count ?? 0} drill={{ metric: 'sum_deals', key: 'won' }} title="Won in range" /> deals closed</div>
            </div>
            <div className="stat">
              <div className="stat-label">Meetings booked</div>
              <div className="stat-value" style={{ color: 'var(--ok)' }}><Num n={summary.meetings} drill={{ metric: 'sum_meetings' }} title="Meetings booked" /></div>
              <div className="stat-sub">
                {summary.touches > 0 && summary.meetings > 0
                  ? `${Math.round(summary.touches / summary.meetings)} outreach each`
                  : 'none yet'}
              </div>
            </div>
          </div>
        )}

        <div className="tabs">
          {TABS.map((t) => (
            <button key={t.key} className={`tab${tab === t.key ? ' active' : ''}`} onClick={() => set({ tab: t.key })}>
              {t.label}
            </button>
          ))}
        </div>

        {/* Each tab only draws data loaded for it — never the previous tab's. */}
        {waitingForDates ? (
          <div className="card"><Empty icon="📅" title="Pick the dates">Choose a start and end date above. The end date can be today at the latest.</Empty></div>
        ) : loading || data?.key !== `${tab}|${campaign}|${days}|${cFrom}|${cTo}|${tz}` ? <Loading /> : (
          <>
            {tab === 'pipeline' && <PipelineReport data={data.value} />}
            {tab === 'forecast' && <ForecastReport data={data.value} />}
            {tab === 'funnel' && <FunnelReport data={data.value} campaign={campaign} />}
            {tab === 'channels' && <ChannelsReport data={data.value} />}
            {tab === 'reps' && <RepsReport data={data.value} />}
            {tab === 'scoreboard' && <Scoreboard data={data.value} />}
            {tab === 'skipped' && <SkippedSteps data={data.value} />}
          </>
        )}
      </div>
      </DrillProvider>
      </ReportTz.Provider>
    </>
  )
}

/* -------------------------------------------------------------- */

function FunnelReport({ data, campaign }) {
  if (!campaign) {
    return (
      <div className="card">
        <Empty icon="⚑" title="Pick a campaign">
          The funnel shows how many contacts entered each stage of a campaign, and where they dropped off.
          Pick one or more campaigns at the top; each gets its own funnel.
        </Empty>
      </div>
    )
  }
  if (!data) return null
  const list = Array.isArray(data) ? data : [data]
  return (
    <div className="col" style={{ gap: 26 }}>
      {list.map((d, i) => (d ? <FunnelOne key={d.campaign?._id || i} data={d} /> : null))}
    </div>
  )
}

/* One campaign's funnel. */
function FunnelOne({ data }) {
  if (!data) return null
  if (data.topOfFunnel === 0) {
    return (
      <div className="card">
        <Empty icon="◔" title={`Nobody has entered ${data.campaign?.name || 'this campaign'} yet`}>
          Add contacts to it and the funnel fills in as they move through.{' '}
          <Link to="/contacts">Go to contacts →</Link>
        </Empty>
      </div>
    )
  }

  const worst = [...data.stages]
    .filter((s) => s.stepConversion != null && s.entered >= 5)
    .sort((a, b) => a.stepConversion - b.stepConversion)[0]

  return (
    <div className="col" style={{ gap: 14 }}>
      {worst && worst.stepConversion < 60 && (
        <div className="banner banner-warn">
          <span>⚠</span>
          <div>
            Your biggest drop-off is at <strong>{worst.name}</strong> — only {worst.stepConversion}% of the{' '}
            {num(worst.entered)} contacts that reached it moved on. That stage's message is the one worth rewriting.
          </div>
        </div>
      )}

      <div className="card">
        <div className="card-head">
          <h2 style={{ flex: 1 }}>{data.campaign.name} — stage by stage</h2>
          <span className="small faint"><Num n={data.topOfFunnel} drill={{ metric: 'fn_stage', campaignId: data.campaign.id, stage: 0 }} title={`${data.campaign.name} · Started`} /> contacts started</span>
        </div>
        <div className="card-body">
          <FunnelChart stages={data.stages} />
        </div>
      </div>

      <div className="grid" style={{ gridTemplateColumns: 'minmax(0,1fr) 320px', alignItems: 'start' }}>
        <div className="card">
          <div className="card-head">
            <h2 style={{ flex: 1 }}>The numbers</h2>
            <span className="small faint">counted per enrollment</span>
          </div>
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>#</th><th>Stage</th><th>Channel</th><th className="right">Reached</th>
                  <th className="right">Here now</th><th className="right">Went on</th>
                  <th className="right">Step conv.</th><th className="right">Stopped</th>
                  <th className="right">Jumped in</th>
                </tr>
              </thead>
              <tbody>
                {data.stages.map((s) => (
                  <tr key={s.index}>
                    <td className="faint">{s.index + 1}</td>
                    <td className="strong">{s.name}</td>
                    <td><Channel value={s.channel} /></td>
                    <td className="right"><Num n={s.entered} drill={{ metric: 'fn_stage', campaignId: data.campaign.id, stage: s.index }} title={`${data.campaign.name} · ${s.name} · Reached`} /></td>
                    <td className="right"><Num n={s.currentlyHere} drill={{ metric: 'fn_stage', campaignId: data.campaign.id, stage: s.index, key: 'here' }} title={`${data.campaign.name} · ${s.name} · Here now`} /></td>
                    <td className="right"><Num n={s.advancedToNext} drill={{ metric: 'fn_stage', campaignId: data.campaign.id, stage: s.index, key: 'went_on' }} title={`${data.campaign.name} · ${s.name} · Went on`} /></td>
                    <td className="right strong"
                      style={{ color: s.stepConversion != null && s.stepConversion < 50 ? 'var(--danger)' : undefined }}>
                      {pct(s.stepConversion)}
                    </td>
                    <td className="right faint">{s.stepConversion == null ? '—' : <Num n={s.dropOff} drill={{ metric: 'fn_stage', campaignId: data.campaign.id, stage: s.index, key: 'stopped' }} title={`${data.campaign.name} · ${s.name} · Stopped`} />}</td>
                    <td className="right faint">{s.enteredOutOfSequence ? <Num n={s.enteredOutOfSequence} drill={{ metric: 'fn_stage', campaignId: data.campaign.id, stage: s.index, key: 'jumped' }} title={`${data.campaign.name} · ${s.name} · Jumped in`} /> : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="card-body" style={{ paddingTop: 0 }}>
            <div className="hint">
              <strong>Step conv.</strong> is a cohort measure — of the contacts that reached this stage, the
              share that later reached the next one. <strong>Jumped in</strong> counts contacts that arrived
              at a stage without passing through the one before it, because someone moved them by hand.
            </div>
          </div>
        </div>

        <div className="card">
          <div className="card-head"><h2>Where they ended up</h2></div>
          <div className="card-body">
            <Donut slices={data.outcomes.map((o) => ({ label: o.label, value: o.n, color: o.color, status: o.status }))}
              renderValue={(sl) => <Num n={sl.value} drill={{ metric: 'fn_status', campaignId: data.campaign.id, key: sl.status || '' }} title={`${data.campaign.name} · ${sl.label}`} />} />
            <div className="hint" style={{ marginTop: 12 }}>
              Current status of every contact that has ever been in this campaign.
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

/* -------------------------------------------------------------- */

function ChannelsReport({ data }) {
  if (!data) return null
  if (!data.all) return null
  const anyData = data.all.touches.n > 0 || data.scrape.done.n > 0 || data.all.openWork.n > 0 || data.all.skipped.n > 0
  if (!anyData) {
    return (
      <div className="card">
        <Empty icon="⇄" title="Nothing logged in this range">
          Complete some tasks and send some emails — this report shows what each channel did and what is still waiting.
        </Empty>
      </div>
    )
  }

  const best = [...data.rows].filter((r) => r.meetings > 0).sort((a, b) => (b.meetingRate || 0) - (a.meetingRate || 0))[0]

  return (
    <div className="col" style={{ gap: 14 }}>
      {best && (
        <div className="banner banner-ok">
          <span>✓</span>
          <div>
            <strong>{best.channel === 'call' ? 'Cold calling' : best.channel === 'email' ? 'Email' : 'LinkedIn'}</strong>{' '}
            is converting best right now — {pct(best.meetingRate)} of contacts reached booked a meeting, at{' '}
            {best.touchesPerMeeting} outreach per meeting.
          </div>
        </div>
      )}

      <div className="channel-cards">
        <ChannelCard r={data.all} title="All channels" sub="LinkedIn + Email + Call" />
        {data.rows.map((r) => <ChannelCard key={r.channel} r={r} />)}
        <ScrapeCard r={data.scrape} />
      </div>

      <div className="card">
        <div className="card-head"><h2>Side by side</h2></div>
        <div className="card-body">
          <GroupedBars
            labelKey="label"
            rows={data.rows.map((r) => ({
              label: r.channel === 'call' ? 'Cold call' : r.channel === 'email' ? 'Email' : 'LinkedIn',
              touches: r.touches.n, responses: r.responses.n, meetings: r.meetings,
            }))}
            bars={[
              { key: 'touches', label: 'Outreach done', color: 'var(--border-strong)' },
              { key: 'responses', label: 'Responses', color: 'var(--accent)' },
              { key: 'meetings', label: 'Meetings', color: 'var(--ok)' },
            ]}
          />
          <div className="hint" style={{ marginTop: 14 }}>{data.note}</div>
        </div>
      </div>
    </div>
  )
}

/* One total with its breakdown underneath, always shown. */
function TotalBlock({ label, n, lines = [], notCounted = [], extra, after, dot = false, empty = 'None', drill, lineDrill, notDrill, where = '' }) {
  const t = (x) => [where, label, x].filter(Boolean).join(' · ')
  return (
    <div className="ch-total">
      <div className="ch-total-head">
        <span>{label}</span>
        <span className="ch-total-n"><Num n={n} drill={drill} title={t()} /></span>
      </div>
      {extra}
      {lines.length === 0 && notCounted.length === 0 && empty && <div className="ch-line faint">{empty}</div>}
      {lines.map((l) => (
        <div className={`ch-line${l.tone ? ` tone-${l.tone}` : ''}`} key={l.key}>
          {dot && <span className="status-dot" style={{ background: l.color }} />}
          <span className="ch-line-label">{l.label}{l.positive ? <span className="ch-pos" title="Positive">●</span> : null}</span>
          <span className="ch-line-n"><Num n={l.n} drill={lineDrill?.(l)} title={t(l.label)} /></span>
        </div>
      ))}
      {after}
      {notCounted.length > 0 && (
        <>
          <div className="ch-sub">Not counted above</div>
          {notCounted.map((l) => (
            <div className="ch-line faint" key={l.key}>
              <span className="ch-line-label">{l.label}</span>
              <span className="ch-line-n"><Num n={l.n} drill={notDrill?.(l)} title={t(l.label)} /></span>
            </div>
          ))}
        </>
      )}
    </div>
  )
}

function ChannelCard({ r, title, sub }) {
  const color = CHANNEL_COLOR[r.channel] || 'var(--text)'
  const ch = r.channel // 'all' for the All channels card
  const isAll = ch === 'all'
  const where = title || ({ call: 'Call', email: 'Email', linkedin: 'LinkedIn' }[ch])
  return (
    <div className="card channel-card">
      <div className="card-head">
        {title ? <h2 style={{ whiteSpace: 'nowrap' }}>{title}</h2> : <Channel value={r.channel} />}
        <div className="spacer" />
        {sub && <span className="small faint" style={{ textAlign: 'right' }}>{sub}</span>}
      </div>
      <div className="card-body">
        <div className="row" style={{ alignItems: 'baseline', gap: 8 }}>
          <div className="stat-value" style={{ color }}><Num n={r.meetings} drill={{ metric: 'ch_meetings', channel: ch }} title={`${where} · Meetings booked`} /></div>
          <div className="stat-label">Meetings booked</div>
        </div>
        <div className="small faint" style={{ marginBottom: 6 }}>
          Response rate {pct(r.responseRate)} · Meeting rate {pct(r.meetingRate)} · {r.touchesPerMeeting ?? '—'} outreach per meeting
        </div>
        {r.meetingLines && r.meetingLines.length > 0 && (
          <TotalBlock where={where} label="Meetings by channel" n={r.meetings} lines={r.meetingLines}
            drill={{ metric: 'ch_meetings', channel: 'all' }} lineDrill={(l) => ({ metric: 'ch_meetings', channel: 'all', key: l.key })} />
        )}
        <TotalBlock where={where} label="Outreach done" n={r.touches.n} lines={r.touches.lines} notCounted={r.touches.notCounted}
          drill={{ metric: 'ch_act', channel: ch, section: 'touch' }}
          lineDrill={(l) => (isAll ? { metric: 'ch_act', channel: l.key, section: 'touch' } : { metric: 'ch_act', channel: ch, section: 'touch', key: l.key })}
          notDrill={(l) => ({ metric: 'ch_act', channel: ch, section: 'notTouch', key: l.key })} />
        {r.sent && (
          <TotalBlock
            where={where}
            label="Sent on LinkedIn"
            n={r.sent.n}
            lines={r.sent.lines}
            drill={{ metric: 'ch_li_sent' }}
            lineDrill={(l) => ({ metric: 'ch_li_sent', key: l.key })}
          />
        )}
        {r.emailSent && (
          <TotalBlock
            where={where}
            label="Emails sent"
            n={r.emailSent.n}
            lines={r.emailSent.lines}
            drill={{ metric: 'ch_email_sent' }}
            lineDrill={(l) => ({ metric: 'ch_email_sent', key: l.key })}
          />
        )}
        {r.due && (
          <TotalBlock
            where={where}
            label="Outreach due (in range)"
            n={r.due.n}
            lines={r.due.lines}
            drill={{ metric: 'ch_due', channel: ch }}
            lineDrill={(l) => ({ metric: 'ch_due', channel: ch, key: l.key })}
            empty="Nothing was due"
            after={r.due.n > 0 ? <div className="ch-line faint"><span className="ch-line-label">completion rate</span><span className="ch-line-n">{pct(Math.round((r.due.done / r.due.n) * 1000) / 10)}</span></div> : null}
          />
        )}
        {r.accepted && (
          <TotalBlock
            where={where}
            label="Connections accepted"
            n={r.accepted.n}
            drill={{ metric: 'ch_act', channel: 'linkedin', section: 'accepted' }}
            empty=""
            after={(
              <>
                <div className="ch-line" title={`Connections accepted ÷ the ${num(r.accepted.base ?? 0)} different contacts reached on LinkedIn in this range`}><span className="ch-line-label">acceptance rate (of contacts reached)</span><span className="ch-line-n">{pct(r.accepted.rate)}</span></div>
                <div className="ch-line" title="Contacts whose LinkedIn connected field is Yes: set when an invite is accepted, by import or by hand. Not filtered by date.">
                  <span className="ch-line-label">contacts LinkedIn connected (all time)</span>
                  <span className="ch-line-n strong">{r.connected.missingField ? '—' : <Num n={r.connected.n} drill={{ metric: 'ch_connected' }} title="Contacts LinkedIn connected (all time)" />}</span>
                </div>
                {r.connected.missingField && <div className="ch-line faint"><span className="ch-line-label">No “LinkedIn connected” contact field is set up</span></div>}
              </>
            )}
          />
        )}
        <TotalBlock where={where} label="Contacts reached — status now" n={r.contacts.n} lines={r.contacts.lines} dot
          drill={{ metric: 'ch_reached', channel: ch }} lineDrill={(l) => ({ metric: 'ch_reached', channel: ch, key: l.key })} />
        <TotalBlock
          where={where}
          label="Responses"
          n={r.responses.n}
          lines={r.responses.lines}
          notCounted={r.responses.notCounted}
          drill={{ metric: 'ch_act', channel: ch, section: 'response' }}
          lineDrill={(l) => (isAll ? { metric: 'ch_act', channel: l.key, section: 'response' } : { metric: 'ch_act', channel: ch, section: 'response', key: l.key })}
          notDrill={(l) => ({ metric: 'ch_act', channel: ch, section: 'notResponse', key: l.key })}
          extra={r.responses.n > 0 ? <div className="ch-line"><span className="ch-line-label">of which positive</span><span className="ch-line-n strong"><Num n={r.responses.positive} drill={{ metric: 'ch_act', channel: ch, section: 'response', positive: '1' }} title={`${where} · Positive responses`} /></span></div> : null}
        />
        <OpenWorkBlock w={r.openWork} ch={ch} where={where} />
        <TotalBlock where={where} label="Steps skipped" n={r.skipped.n} lines={r.skipped.lines}
          drill={{ metric: 'ch_skipped', channel: ch }} lineDrill={(l) => ({ metric: 'ch_skipped', channel: ch, key: l.key })} />
      </div>
    </div>
  )
}

function OpenWorkBlock({ w, ch, where }) {
  return (
    <TotalBlock
      where={where}
      label="Open work (right now)"
      n={w.n}
      lines={w.lines}
      drill={{ metric: 'ch_open', channel: ch }}
      lineDrill={(l) => ({ metric: 'ch_open', channel: ch, key: l.key })}
      after={w.unclaimed > 0 ? <div className="ch-line faint"><span className="ch-line-label">waiting unclaimed in a shared queue</span><span className="ch-line-n"><Num n={w.unclaimed} drill={{ metric: 'ch_open', channel: ch, key: 'unclaimed' }} title={`${where} · Unclaimed in a shared queue`} /></span></div> : null}
    />
  )
}

function ScrapeCard({ r }) {
  return (
    <div className="card channel-card">
      <div className="card-head">
        <Channel value="scrape" />
        <div className="spacer" />
        <span className="small faint">not counted as outreach</span>
      </div>
      <div className="card-body">
        <div className="row" style={{ alignItems: 'baseline', gap: 8 }}>
          <div className="stat-value" style={{ color: CHANNEL_COLOR.scrape }}><Num n={r.done.n} drill={{ metric: 'ch_act', channel: 'scrape', section: 'touch' }} title="Lead scraping · Tasks done" /></div>
          <div className="stat-label">Scraping tasks done</div>
        </div>
        <TotalBlock where="Lead scraping" label="Results" n={r.done.n} lines={r.done.lines}
          drill={{ metric: 'ch_act', channel: 'scrape', section: 'touch' }} lineDrill={(l) => ({ metric: 'ch_act', channel: 'scrape', section: 'touch', key: l.key })} />
        <TotalBlock where="Lead scraping" label="Contacts worked — status now" n={r.contacts.n} lines={r.contacts.lines} dot
          drill={{ metric: 'ch_reached', channel: 'scrape' }} lineDrill={(l) => ({ metric: 'ch_reached', channel: 'scrape', key: l.key })} />
        <OpenWorkBlock w={r.openWork} ch="scrape" where="Lead scraping" />
        <TotalBlock where="Lead scraping" label="Steps skipped" n={r.skipped.n} lines={r.skipped.lines}
          drill={{ metric: 'ch_skipped', channel: 'scrape' }} lineDrill={(l) => ({ metric: 'ch_skipped', channel: 'scrape', key: l.key })} />
      </div>
    </div>
  )
}

/* -------------------------------------------------------------- */

const ROLE_LABEL = { admin: 'Admin', manager: 'Manager', rep: 'Rep', viewer: 'Read-only', coldcaller: 'Coldcaller', lead_scraper: 'Lead scraper', linkedin_lead_gen: 'LinkedIn lead gen', email_lead_gen: 'Email lead gen' }
const share = (a, b) => (b ? pct(Math.round((a / b) * 1000) / 10) : '—')

/* Per rep: each group starts with its total (bold), then what makes it up.
 * `sum` says how the Team total row adds it up (false = leave blank). */
function repGroups() {
  return [
    { title: 'Outreach done', hint: 'In the date range', cols: [
      { label: 'Total', total: true, title: 'Outreach this person completed in the range, wherever it was scheduled: LinkedIn tasks done + emails sent + follow-ups sent + calls made', v: (r) => r.touches, drill: (r) => ({ metric: 'rep_outreach', user: r.user.id }) },
      { label: 'LinkedIn tasks done', title: 'LinkedIn tasks this person marked done', v: (r) => r.byChannel.linkedin, drill: (r) => ({ metric: 'rep_outreach', user: r.user.id, channel: 'linkedin' }) },
      { label: 'Emails sent', title: 'First emails of a flow this person sent: sent from Ready to Send, or ticked "Email sent" and marked done', v: (r) => r.emailsFirst ?? r.byChannel.email, drill: (r) => ({ metric: 'rep_outreach', user: r.user.id, channel: 'email', key: 'first' }) },
      { label: 'Follow-ups sent', title: 'Follow-up emails this person sent: sent from Ready to Send, or ticked "Follow-up email sent" and marked done', v: (r) => r.emailsFollowup || 0, drill: (r) => ({ metric: 'rep_outreach', user: r.user.id, channel: 'email', key: 'followup' }) },
      { label: 'Calls made', title: 'Calls this person logged with a result (any result, incl. No answer)', v: (r) => r.byChannel.call, drill: (r) => ({ metric: 'rep_outreach', user: r.user.id, channel: 'call' }) },
    ] },
    { title: 'Outreach due', hint: 'In the date range', cols: [
      { label: 'Due', total: true, title: 'Calls, LinkedIn tasks and emails that were due in the range (by who completed them, otherwise who they are assigned to)', v: (r) => r.due?.due || 0, drill: (r) => ({ metric: 'rep_due', user: r.user.id }) },
      { label: 'Done', title: 'Of the outreach due in the range, how much was done', v: (r) => r.due?.done || 0, drill: (r) => ({ metric: 'rep_due', user: r.user.id, key: 'done' }), color: (r) => (r.due?.done ? 'var(--ok)' : undefined) },
      { label: 'Skipped', v: (r) => r.due?.skipped || 0, drill: (r) => ({ metric: 'rep_due', user: r.user.id, key: 'skipped' }) },
      { label: 'Stopped', title: 'The flow ended before this step (they replied, were moved, removed…)', v: (r) => r.due?.stopped || 0, drill: (r) => ({ metric: 'rep_due', user: r.user.id, key: 'stopped' }) },
      { label: 'Not done yet', title: 'Still waiting: overdue, or due later today', v: (r) => r.due?.open || 0, drill: (r) => ({ metric: 'rep_due', user: r.user.id, key: 'open' }), color: (r) => (r.due?.open ? 'var(--danger)' : undefined) },
      { label: 'Done %', title: 'Done ÷ due', v: (r) => r.due?.done || 0, show: (r) => share(r.due?.done || 0, r.due?.due || 0), sum: (rows, s) => share(s((r) => r.due?.done), s((r) => r.due?.due)) },
    ] },
    { title: 'LinkedIn connections', cols: [
      { label: 'Accepted', total: true, title: 'Connection invites accepted (logged on a LinkedIn task or as a reply) in the date range', v: (r) => r.linkedinAccepted || 0, drill: (r) => ({ metric: 'rep_accepted', user: r.user.id }) },
      { label: 'Accept rate', title: 'Accepted ÷ LinkedIn tasks done', v: (r) => r.linkedinAccepted || 0, show: (r) => share(r.linkedinAccepted || 0, r.byChannel.linkedin), sum: (rows, s) => share(s((r) => r.linkedinAccepted), s((r) => r.byChannel.linkedin)) },
    ] },
    { title: 'Responses', cols: [
      { label: 'Responses', total: true, title: 'A call conversation (Connected, Callback, Meeting booked, Not interested, Not now), or a LinkedIn / email reply from a person', v: (r) => r.responses || 0, drill: (r) => ({ metric: 'rep_responses', user: r.user.id }) },
      { label: 'Positive', title: 'Connected, Callback requested, Meeting booked, Positive reply, Replied positive', v: (r) => r.responsesPositive || 0, drill: (r) => ({ metric: 'rep_responses', user: r.user.id, key: 'positive' }) },
      { label: 'Other', title: 'Not interested, Not now, questions and other replies', v: (r) => (r.responses || 0) - (r.responsesPositive || 0), drill: (r) => ({ metric: 'rep_responses', user: r.user.id, key: 'other' }) },
      { label: 'Rate', title: 'Responses ÷ outreach done', v: (r) => r.responses || 0, show: (r) => share(r.responses || 0, r.touches), sum: (rows, s) => share(s((r) => r.responses), s((r) => r.touches)) },
    ] },
    { title: 'Meetings', cols: [
      { label: 'Meetings', total: true, title: 'Contacts moved to Meeting booked by this person', v: (r) => r.meetingsBooked, drill: (r) => ({ metric: 'rep_meetings', user: r.user.id }), color: (r) => (r.meetingsBooked ? 'var(--ok)' : undefined) },
      { label: 'Contacts reached', title: 'Different contacts this person did outreach to', v: (r) => r.contactsTouched, sum: false, drill: (r) => ({ metric: 'rep_reached', user: r.user.id }) },
      { label: 'Conv.', title: 'Meetings ÷ contacts reached', v: (r) => r.conversionRate, show: (r) => pct(r.conversionRate), sum: false },
    ] },
    { title: 'Tasks worked', cols: [
      { label: 'Worked', total: true, title: 'Different tasks this person did anything to in this period. One task can show in more than one column (e.g. claimed, then done).', v: (r) => r.tasksWorked || 0, drill: (r) => ({ metric: 'rep_worked', user: r.user.id, key: 'worked' }), cellTitle: (r) => (r.activeDays ? `${r.activeDays} active day${r.activeDays === 1 ? '' : 's'} · ${(r.tasksWorked / r.activeDays).toFixed(1)} a day` : undefined) },
      { label: 'Done', title: 'Mark done, Log call & close, Save & close', v: (r) => r.tasksDone || 0, drill: (r) => ({ metric: 'rep_worked', user: r.user.id, key: 'done' }) },
      { label: 'Skipped', title: 'Skip task or Skip step', v: (r) => r.tasksSkipped || 0, drill: (r) => ({ metric: 'rep_worked', user: r.user.id, key: 'skipped' }) },
      { label: 'Snoozed', title: 'Snoozed to a later day (1 day to 1 month)', v: (r) => r.tasksSnoozed || 0, drill: (r) => ({ metric: 'rep_worked', user: r.user.id, key: 'snoozed' }) },
      { label: 'Claimed', title: 'Claimed from a shared queue, or put back in it', v: (r) => r.tasksClaimed || 0, drill: (r) => ({ metric: 'rep_worked', user: r.user.id, key: 'claimed' }) },
    ] },
    { title: 'Lead scraping', key: 'scrape', cols: [
      { label: 'Scraped', total: true, title: 'Lead scraping tasks finished', v: (r) => (r.scrapedFull || 0) + (r.scrapedPartly || 0) + (r.scrapedNone || 0), drill: (r) => ({ metric: 'rep_scraped', user: r.user.id }) },
      { label: 'Found', v: (r) => r.scrapedFull || 0, drill: (r) => ({ metric: 'rep_scraped', user: r.user.id, key: 'found' }) },
      { label: 'Found some', v: (r) => r.scrapedPartly || 0, drill: (r) => ({ metric: 'rep_scraped', user: r.user.id, key: 'partly_found' }) },
      { label: 'Not found', v: (r) => r.scrapedNone || 0, drill: (r) => ({ metric: 'rep_scraped', user: r.user.id, key: 'none' }) },
    ] },
    { title: 'Open work', hint: 'Right now', cols: [
      { label: 'Open', total: true, title: 'Open tasks assigned to this person right now (not filtered by date)', v: (r) => r.open?.total || 0, drill: (r) => ({ metric: 'rep_open', user: r.user.id }) },
      { label: 'Overdue', title: 'Due before today, same as My Day (paused campaigns left out). Click to see them.', v: (r) => r.open?.overdue ?? r.tasksOverdue, drill: (r) => ({ metric: 'rep_open', user: r.user.id, key: 'overdue' }), color: (r) => ((r.open?.overdue ?? r.tasksOverdue) ? 'var(--danger)' : undefined) },
      { label: 'Due today', v: (r) => r.open?.today || 0, drill: (r) => ({ metric: 'rep_open', user: r.user.id, key: 'today' }) },
      { label: 'Upcoming', v: (r) => r.open?.upcoming || 0, drill: (r) => ({ metric: 'rep_open', user: r.user.id, key: 'upcoming' }) },
      { label: 'Paused', title: 'Open tasks on paused campaigns: hidden from My Day until the campaign is switched back on', v: (r) => r.open?.paused || 0, drill: (r) => ({ metric: 'rep_open', user: r.user.id, key: 'paused' }) },
    ] },
    { title: 'Book', hint: 'All time', cols: [
      { label: 'Owns', total: true, title: 'Contacts this person owns (all campaigns, any date)', v: (r) => r.contactsOwned, drill: (r) => ({ metric: 'rep_owned', user: r.user.id }) },
      { label: 'Reached', title: 'Of the contacts they own, how many anyone on the team has reached so far', v: (r) => r.ownedReached || 0, drill: (r) => ({ metric: 'rep_owned', user: r.user.id, key: 'reached' }),
        show: (r) => <>{num(r.ownedReached || 0)} <span className="faint">· {share(r.ownedReached || 0, r.contactsOwned)}</span></>,
        sum: (rows, s) => <>{num(s((r) => r.ownedReached))} <span className="faint">· {share(s((r) => r.ownedReached), s((r) => r.contactsOwned))}</span></> },
      { label: 'Not reached', title: 'Owned contacts nobody has done outreach to yet', v: (r) => Math.max(0, (r.contactsOwned || 0) - (r.ownedReached || 0)), drill: (r) => ({ metric: 'rep_owned', user: r.user.id, key: 'not_reached' }) },
    ] },
  ]
}

function RepsReport({ data }) {
  if (!data) return null
  if (!data.rows.length) return <div className="card"><Empty icon="👥" title="No users to report on" /></div>

  const totalOverdue = data.rows.reduce((s, r) => s + (r.open?.overdue ?? r.tasksOverdue), 0)
  const totalPaused = data.rows.reduce((s, r) => s + (r.tasksOverduePaused || 0), 0)
  const sum = (f) => data.rows.reduce((t, r) => t + (Number(f(r)) || 0), 0)
  // Lead scraping only shows when someone did some in this range.
  const groups = repGroups().filter((g) => g.key !== 'scrape' || sum((r) => (r.scrapedFull || 0) + (r.scrapedPartly || 0) + (r.scrapedNone || 0)) > 0)

  const cell = (g, c, r) => {
    const shown = c.render ? c.render(r) : c.show ? c.show(r) : num(c.v(r))
    if (!c.drill) return shown
    return <Num n={c.v(r)} drill={c.drill(r)} title={`${r.user.name} · ${g.title} · ${c.label}`}>{shown}</Num>
  }

  return (
    <div className="col" style={{ gap: 14 }}>
      {(totalOverdue > 0 || totalPaused > 0) && (
        <div className="banner banner-warn">
          <span>⚠</span>
          <div>
            <strong>{num(totalOverdue)} tasks are overdue</strong> across the team. Open work is live,
            not filtered by the date range, and matches My Day: tasks in paused campaigns are counted under Paused instead
            {totalPaused > 0 && <> ({num(totalPaused)} of those are past due)</>}.
          </div>
        </div>
      )}

      <div className="card">
        <div className="card-head">
          <h2>Per rep</h2>
          <div className="spacer" />
          <span className="small faint">Bold = the total · the columns after it make it up</span>
        </div>
        <div className="table-wrap">
          <table className="data reps-table">
            <thead>
              <tr className="th-group">
                <th className="rep-col" />
                {groups.map((g) => (
                  <th key={g.title} colSpan={g.cols.length} className="center group-start">
                    {g.title}{g.hint && <span className="faint" style={{ fontWeight: 400 }}> · {g.hint}</span>}
                  </th>
                ))}
              </tr>
              <tr>
                <th className="rep-col" style={{ minWidth: 180 }}>Rep</th>
                {groups.map((g) => g.cols.map((c, i) => (
                  <th key={g.title + c.label} title={c.title}
                    className={`right${i === 0 ? ' group-start' : ''}${c.total ? ' col-total' : ' col-part'}`}>{c.label}</th>
                )))}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={r.user.id}>
                  <td className="rep-col">
                    <span className="strong">{r.user.name}</span>
                    <div className="small faint">{ROLE_LABEL[r.user.role] || r.user.role} · {r.user.timezone}</div>
                  </td>
                  {groups.map((g) => g.cols.map((c, i) => (
                    <td key={g.title + c.label} title={c.cellTitle?.(r)}
                      className={`right${i === 0 ? ' group-start' : ''}${c.total ? ' col-total' : ' col-part'}`}
                      style={c.color ? { color: c.color(r) } : undefined}>
                      {cell(g, c, r)}
                    </td>
                  )))}
                </tr>
              ))}
            </tbody>
            {data.rows.length > 1 && (
              <tfoot>
                <tr>
                  <td className="rep-col">Team total</td>
                  {groups.map((g) => g.cols.map((c, i) => (
                    <td key={g.title + c.label}
                      className={`right${i === 0 ? ' group-start' : ''}${c.total ? ' col-total' : ''}`}
                      title={c.sum === false ? 'Not added up: two people can reach the same contact' : undefined}>
                      {c.sum === false ? '' : typeof c.sum === 'function' ? c.sum(data.rows, sum) : num(sum(c.v))}
                    </td>
                  )))}
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>

      <OtherWork data={data.other} from={data.from} range={data.range} campaign={data.campaign} />

      <div className="card">
        <div className="card-head"><h2>Activity by channel</h2></div>
        <div className="card-body">
          <GroupedBars
            rows={data.rows.map((r) => ({
              label: r.user.name,
              linkedin: r.byChannel.linkedin, email: r.byChannel.email, call: r.byChannel.call,
            }))}
            bars={[
              { key: 'linkedin', label: 'LinkedIn', color: 'var(--linkedin)' },
              { key: 'email', label: 'Email', color: 'var(--email)' },
              { key: 'call', label: 'Calls', color: 'var(--call)' },
            ]}
          />
        </div>
      </div>
    </div>
  )
}

/* Campaign steps that produced no task or email, and why. A skipped step
 * leaves the contact waiting out that step's time, then moving on — so from
 * the rep's side the task "never showed up". */
const SKIP_HELP = {
  touch_cap: 'Cold campaigns allow only so much outreach per channel per contact. Raise the limit in Settings → Global rules, or untick Cold on the campaign.',
  dnc: 'The contact is flagged do not contact, so every step is skipped.',
  calls_blocked: 'Call steps are skipped while the DNC status is anything but Clear.',
  email_blocked: 'Email steps are skipped (or swapped to a call/LinkedIn task) when the address bounced or unsubscribed.',
  compliance: 'Cold campaigns create no email or call work until compliance sign-off is recorded in Settings → Global rules.',
  by_person: 'Someone clicked Skip step on a task or contact.',
  other: '',
}

function SkippedSteps({ data }) {
  const tz = useReportTz()
  const [only, setOnly] = useState('')
  if (!data) return null
  const rows = only ? data.rows.filter((r) => r.group === only) : data.rows
  if (!data.total) {
    return <div className="card"><Empty icon="✓" title="No skipped steps">Every campaign step in this period turned into a task or email.</Empty></div>
  }
  return (
    <div className="col" style={{ gap: 14 }}>
      <div className="card">
        <div className="card-body">
          <div className="row wrap" style={{ gap: 6 }}>
            <button className={`btn btn-sm${!only ? ' btn-primary' : ''}`} onClick={() => setOnly('')}>All · {num(data.total)}</button>
            {data.groups.map((g) => (
              <button key={g.group} className={`btn btn-sm${only === g.group ? ' btn-primary' : ''}`} onClick={() => setOnly(g.group)}>
                {g.label} · {num(g.n)}
              </button>
            ))}
          </div>
          {only && SKIP_HELP[only] && <div className="hint" style={{ marginTop: 8 }}>{SKIP_HELP[only]}</div>}
          {!only && (
            <div className="hint" style={{ marginTop: 8 }}>
              A skipped step creates no task, so nothing shows on My Day: the contact waits out that step&rsquo;s time, then moves on.
              Pick a reason above to see what to do about it.
            </div>
          )}
        </div>
      </div>
      <div className="card">
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr><th>When</th><th>Contact</th><th>Owner</th><th>Campaign</th><th>Step</th><th>Reason</th><th>Skipped by</th></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r._id}>
                  <td className="nowrap small">{shortDate(r.at, tz)}</td>
                  <td>
                    {r.contact ? <Link to={`/contacts/${r.contact._id}`} className="strong">{fullName(r.contact)}</Link> : '—'}
                    {r.contact?.company && <div className="small faint">{r.contact.company}</div>}
                  </td>
                  <td className="small">{r.contact?.owner || '—'}</td>
                  <td className="small">{r.campaign?.name || '—'}</td>
                  <td className="small">
                    <span className="row" style={{ gap: 6, alignItems: 'center' }}>
                      {r.channel && <Channel value={r.channel} showLabel={false} />}
                      <span>{Number.isInteger(r.stageIndex) ? `${r.stageIndex + 1}. ` : ''}{r.step}</span>
                    </span>
                  </td>
                  <td className="small" title={r.detail}>
                    {r.reason}
                    {r.detail && r.group !== 'by_person' && <div className="faint">{r.detail}</div>}
                  </td>
                  <td className="small">{r.by || <span className="faint">CRM (automatic)</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {data.more > 0 && <div className="card-body small faint">Showing the newest 500. {num(data.more)} more in this period — narrow the dates or pick a campaign.</div>}
      </div>
    </div>
  )
}

/* Everything else each person did, from the activity log, counted by
 * records (an import of 30 contacts = 30). Each number opens the activity
 * log filtered to that person and kind of record. */
/* Other work columns: [key, label, tooltip, Activity-log model, kind]
 * kind 'total' = bold total of the group that follows; 'part' = part of it;
 * a number in a part (and in Assigned to / Reassigned from) opens the list
 * of what it was made of. */
const OTHER_WORK_GROUPS = [
  { title: '', cols: [
    ['contactsCreated', 'Contacts created', 'Added one by one (not imported)', 'Contact', 'log'],
    ['imported', 'Imported', 'Contacts created or updated by an import', 'Contact', 'log'],
    ['addedToCampaign', 'Added to campaign', 'Contacts put into a campaign (incl. at import)', 'Enrollment', 'log'],
    ['movedRemoved', 'Moved / removed', 'Contacts moved to another campaign or taken out of one', 'Enrollment', 'log'],
  ] },
  { title: 'Edited', cols: [
    ['contactsEdited', 'Edited', 'Contacts whose details this person changed (each contact once)', 'Contact', 'total'],
    ['edit_nameTitle', 'Name / title', 'First name, last name, title', 'Contact', 'part'],
    ['edit_emailPhone', 'Email / phone', 'Email, phone, mobile', 'Contact', 'part'],
    ['edit_company', 'Company', 'Company or company name', 'Contact', 'part'],
    ['edit_linkedin', 'LinkedIn', 'LinkedIn URL', 'Contact', 'part'],
    ['edit_custom', 'Custom fields', 'Any custom field', 'Contact', 'part'],
    ['edit_other', 'Other', 'Tags, location, timezone, source, notes…', 'Contact', 'part'],
  ] },
  { title: 'Status changed', cols: [
    ['statusChanged', 'Status changed', 'Contacts whose status this person changed (each contact once)', 'Contact', 'total'],
    ['status_contact', 'Contact status', 'New, Contacted, Replied, Meeting booked…', 'Contact', 'part'],
    ['status_email', 'Email status', 'Valid, Bounced, Unsubscribed', 'Contact', 'part'],
    ['status_dnc', 'DNC', 'DNC status or Do not contact', 'Contact', 'part'],
    ['status_lostNurture', 'Lost / nurture', 'Lost reason, Nurture, check-back date', 'Contact', 'part'],
  ] },
  { title: 'Reassigned', hint: 'not in Total', cols: [
    ['assignedTo', 'Assigned to', 'Contacts that became this person’s (whoever did it). Click to see from whom.', 'Contact', 'part'],
    ['reassignedFrom', 'Reassigned from', 'Contacts taken off this person and given to someone else (whoever did it). Click to see to whom.', 'Contact', 'part'],
  ] },
]
const OW_COLS = OTHER_WORK_GROUPS.flatMap((g) => g.cols.map((c, i) => ({ key: c[0], label: c[1], tip: c[2], model: c[3], kind: c[4], start: i === 0 && !!g.title, inTotal: c[0] !== 'assignedTo' && c[0] !== 'reassignedFrom' })))

function OtherWork({ data, from, range, campaign }) {
  const [open, setOpen] = useState(null)
  const { can, user: me } = useAuth()
  // "See report details" opens the list here; it is not access to the Activity log page.
  const canDetails = can('reports.viewDetails')
  const isAdmin = me?.role === 'admin'
  if (!data) return null
  const rows = data.rows || []
  const sinceDays = Math.ceil((Date.now() - new Date(from).getTime()) / 86400000)
  const days = [1, 7, 30, 90].find((d) => d >= sinceDays) || ''
  const logLink = (user, model, q) => `/activity-log?${new URLSearchParams({ user, model, q: q || '', days: String(days) })}`
  const sum = (k) => rows.reduce((t, r) => t + (r[k] || 0), 0)
  const cls = (c, extra = '') => `right${c.start ? ' group-start' : ''}${c.kind === 'total' ? ' col-total' : c.kind === 'part' ? ' col-part' : ''}${c.inTotal ? ' in-total' : ''}${extra}`
  const value = (r, c) => {
    const n = r[c.key] || 0
    if (!n) return <span className="faint">0</span>
    const bulk = r.bulk?.[c.key] || 0
    const shown = canDetails
      ? <button className="link-button" title="See what was changed" onClick={() => setOpen({ row: r, col: c })}>{num(n)}</button>
      : <span>{num(n)}</span>
    if (!bulk) return shown
    return (
      <>
        {shown}
        <div className="ow-bulk" title={`${bulk} of these were changed in bulk (one click on many contacts), so they are not in Total`}>{num(bulk)} bulk</div>
      </>
    )
  }
  return (
    <div className="card">
      <div className="card-head">
        <h2>Other work</h2>
        <span className="small faint">
          From the Activity log · counted by contacts (an import of 30 = 30) · <span className="ow-legend" /> shaded = counted in Total{canDetails ? ' · click a number to see each change' : ''}
          {data.campaignFiltered && ' · campaign filter: only work on that campaign’s contacts'}
        </span>
      </div>
      {rows.length === 0 ? (
        <div className="card-body small faint">Nothing else was done in this period.</div>
      ) : (
        <div className="table-wrap">
          <table className="data reps-table ow-table">
            <thead>
              <tr className="th-group">
                <th className="rep-col" />
                {OTHER_WORK_GROUPS.map((g) => (
                  <th key={g.title || 'first'} colSpan={g.cols.length} className={`center${g.title ? ' group-start' : ''}`}>
                    {g.title}{g.hint && <span className="faint" style={{ fontWeight: 400 }}> · {g.hint}</span>}
                  </th>
                ))}
                <th className="group-start" />
              </tr>
              <tr>
                <th className="rep-col" style={{ minWidth: 170 }}>Rep</th>
                {OW_COLS.map((c) => <th key={c.key} className={cls(c)} title={c.tip}>{c.label}</th>)}
                <th className="right group-start col-total" title="Different contacts this person worked on one by one in the shaded columns (each contact once, however many things they did to it). Bulk actions (one click on many contacts) and reassignments are not counted.">Total<div className="small faint" style={{ fontWeight: 400, textTransform: 'none', letterSpacing: 0 }}>contacts worked on</div></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.user}>
                  <td className="strong rep-col">{r.name}</td>
                  {OW_COLS.map((c) => <td key={c.key} className={cls(c)}>{value(r, c)}</td>)}
                  <td className="right strong group-start col-total">{num(r.total)}</td>
                </tr>
              ))}
            </tbody>
            {rows.length > 1 && (
              <tfoot>
                <tr>
                  <td className="rep-col">Team total</td>
                  {OW_COLS.map((c) => <td key={c.key} className={cls(c)}>{num(sum(c.key))}</td>)}
                  <td className="right group-start col-total" title="Each person's Total added up (two people working on the same contact count it twice)">{num(sum('total'))}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
      {open && (
        <OtherWorkDetails
          open={open}
          range={range}
          campaign={campaign}
          logLink={isAdmin ? logLink(open.row.user, open.col.model, '') : null}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  )
}

/* The changes behind one Other work number: contact, what changed, who, when.
   View only. */
function OtherWorkDetails({ open, range, campaign, logLink, onClose }) {
  const { row, col } = open
  const tz = useReportTz()
  const [state, setState] = useState({ loading: true })
  useEffect(() => {
    let live = true
    api.reportOtherWorkEntries({ ...range, campaign: campaign || undefined, user: row.user, group: col.key })
      .then((d) => live && setState({ loading: false, ...d }))
      .catch((e) => live && setState({ loading: false, error: e.message }))
    return () => { live = false }
  }, [row.user, col.key, range?.from, range?.to, campaign])
  const summary = row.details?.[col.key] || []
  const intro = col.key === 'assignedTo' ? 'Contacts that became theirs, whoever did it.'
    : col.key === 'reassignedFrom' ? 'Contacts taken off them and given to someone else, whoever did it.'
      : 'Each change they made in this period. One contact can appear more than once.'
  return (
    <Modal title={`${row.name} · ${col.label}`} onClose={onClose} width="wide">
      <div className="small faint" style={{ marginBottom: 10 }}>{intro}</div>
      {summary.length > 0 && (
        <div className="row" style={{ flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
          {summary.map((l) => (
            <span key={l.label} className="pill">{l.label} <strong>{num(l.n)}</strong></span>
          ))}
        </div>
      )}
      {state.loading ? <Loading /> : state.error ? (
        <div className="banner banner-warn"><span>⚠</span><div>{state.error}</div></div>
      ) : state.rows.length === 0 ? (
        <div className="small faint">Nothing to list.</div>
      ) : (
        <>
          <div className="small faint" style={{ marginBottom: 6 }}>
            {num(state.total)} change{state.total === 1 ? '' : 's'} on {num(state.contacts)} contact{state.contacts === 1 ? '' : 's'}
            {state.truncated && ' · showing the newest 500'}
          </div>
          <div className="table-wrap" style={{ maxHeight: '60vh', overflow: 'auto' }}>
            <table className="data">
              <thead>
                <tr><th>When</th><th>Contact</th><th>What changed</th><th>Done by</th></tr>
              </thead>
              <tbody>
                {state.rows.map((e, i) => (
                  <tr key={i}>
                    <td className="small" style={{ whiteSpace: 'nowrap' }}>{dateTime(e.at, tz)}</td>
                    <td>
                      {e.contactId && e.contact !== 'Deleted contact'
                        ? <Link to={`/contacts/${e.contactId}`}>{e.contact}</Link>
                        : <span className="faint">{e.contact}</span>}
                      {e.company && <div className="small faint">{e.company}</div>}
                    </td>
                    <td className="small">{e.change}{e.bulk && <span className="pill" style={{ marginLeft: 6 }} title="Done in one click on many contacts: not in Total">bulk</span>}</td>
                    <td className="small" style={{ whiteSpace: 'nowrap' }}>{e.by || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {logLink && (
        <div style={{ marginTop: 12 }}>
          <Link className="small" to={logLink}>Open in the Activity log (admins) →</Link>
        </div>
      )}
    </Modal>
  )
}

/* -------------------------------------------------------------- */

function Scoreboard({ data }) {
  const tz = useReportTz()
  if (!data) return null

  return (
    <div className="col" style={{ gap: 14 }}>
      <div className="card">
        <div className="card-head">
          <h2 style={{ flex: 1 }}>Trend — by {data.unit}</h2>
          <span className="small faint">
            <Num n={data.emails.sent} drill={{ metric: 'sb_emails', key: 'sent' }} title="Emails sent" /> emails sent · <Num n={data.emails.queued} drill={{ metric: 'sb_emails', key: 'queued' }} title="Emails waiting for approval" /> waiting for approval
          </span>
        </div>
        <div className="card-body">
          {data.series.length < 2 && (
            <div className="hint" style={{ marginTop: 0, marginBottom: 10 }}>
              Only one {data.unit} of activity so far — a trend needs at least two to compare.
            </div>
          )}
          <LineChart
            timeZone={tz}
            series={data.series}
            keys={[
              { key: 'added', label: 'Contacts added to campaigns', color: 'var(--text-faint)' },
              { key: 'touches', label: 'Outreach done', color: 'var(--accent)' },
              { key: 'replies', label: 'Replies', color: 'var(--email)' },
              { key: 'meetings', label: 'Meetings booked', color: 'var(--ok)' },
              { key: 'won', label: 'Won', color: 'var(--warn)' },
            ]}
          />
        </div>
      </div>

      <div className="card">
        <div className="card-head"><h2>Campaigns in this range</h2></div>
        {data.campaigns.length === 0 ? (
          <Empty icon="⚑" title="Nobody was enrolled in this range">
            Add contacts to a campaign and this table fills in.
          </Empty>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Campaign</th><th className="right">Stages</th><th className="right">Enrolled</th>
                  <th className="right">Running</th><th className="right">Finished</th>
                  <th className="right">Exited early</th><th className="right">Completion</th><th />
                </tr>
              </thead>
              <tbody>
                {data.campaigns.map((c) => {
                  const finished = c.completed || 0
                  const done = finished + (c.exited || 0)
                  const rate = done > 0 ? Math.round((finished / done) * 100) : null
                  return (
                    <tr key={c.id}>
                      <td>
                        <Link to={`/campaigns/${c.id}`} className="strong">{c.name}</Link>
                        {!c.active && <span className="tag" style={{ marginLeft: 6 }}>inactive</span>}
                      </td>
                      <td className="right faint">{c.stageCount}</td>
                      <td className="right strong"><Num n={c.enrolled} drill={{ metric: 'sb_campaign', campaignId: c.id }} title={`${c.name} · Enrolled`} /></td>
                      <td className="right"><Num n={c.running} drill={{ metric: 'sb_campaign', campaignId: c.id, key: 'running' }} title={`${c.name} · Running`} /></td>
                      <td className="right"><Num n={finished} drill={{ metric: 'sb_campaign', campaignId: c.id, key: 'completed' }} title={`${c.name} · Finished`} /></td>
                      <td className="right"><Num n={c.exited} drill={{ metric: 'sb_campaign', campaignId: c.id, key: 'exited' }} title={`${c.name} · Exited early`} /></td>
                      <td className="right">{rate == null ? '—' : `${rate}%`}</td>
                      <td className="right">
                        <Link className="btn btn-sm" to={`/reports?tab=funnel&campaign=${c.id}`}>Funnel</Link>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}

/* -------------------------------------------------------------- */

function PipelineReport({ data }) {
  if (!data) return null
  const cur = data.reportingCurrency
  if (data.totals.openCount === 0 && data.closed.wonCount === 0 && data.closed.lostCount === 0) {
    return (
      <div className="card">
        <Empty icon="💼" title="No deals yet">
          Create a deal, or log a booked meeting and one appears automatically.{' '}
          <Link to="/deals">Go to deals →</Link>
        </Empty>
      </div>
    )
  }

  const worst = [...data.stages]
    .filter((s) => s.count > 0 && s.medianAgeDays !== null)
    .sort((a, b) => b.medianAgeDays - a.medianAgeDays)[0]

  return (
    <div className="col" style={{ gap: 14 }}>
      {worst && worst.medianAgeDays > 30 && (
        <div className="banner banner-warn">
          <span>⚠</span>
          <div>
            Deals are sitting longest at <strong>{worst.name}</strong> — a median of {worst.medianAgeDays} days,
            with the stalest at {worst.stalest}. That is where the pipeline is congested.
          </div>
        </div>
      )}

      <div className="grid grid-4">
        <div className="stat">
          <div className="stat-label">Open pipeline</div>
          <div className="stat-value"><Num n={data.totals.openCount} drill={{ metric: 'pl_open' }} title="Open pipeline">{money(data.totals.openTcvUsd, cur, { compact: true })}</Num></div>
          <div className="stat-sub"><Num n={data.totals.openCount} drill={{ metric: 'pl_open' }} title="Open pipeline" /> deals</div>
        </div>
        <div className="stat">
          <div className="stat-label">Weighted</div>
          <div className="stat-value"><Num n={data.totals.openCount} drill={{ metric: 'pl_open', key: 'weighted' }} title="Weighted pipeline (Omitted left out)">{money(data.totals.weightedUsd, cur, { compact: true })}</Num></div>
          <div className="stat-sub">value × stage probability</div>
        </div>
        <div className="stat">
          <div className="stat-label">Win rate</div>
          <div className="stat-value">{pct(data.closed.winRate)}</div>
          <div className="stat-sub"><Num n={data.closed.wonCount} drill={{ metric: 'pl_closed', key: 'won' }} title="Deals won in range" /> won / <Num n={data.closed.lostCount} drill={{ metric: 'pl_closed', key: 'lost' }} title="Deals lost in range" /> lost in range</div>
        </div>
        <div className="stat">
          <div className="stat-label">Median sales cycle</div>
          <div className="stat-value">{data.closed.medianCycleDays ?? '—'}<span style={{ fontSize: 15 }}>{data.closed.medianCycleDays != null ? ' d' : ''}</span></div>
          <div className="stat-sub">created to won</div>
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <h2 style={{ flex: 1 }}>Value by stage</h2>
          <span className="small faint">open deals only</span>
        </div>
        <div className="card-body">
          <ValueBars
            currency={cur} format={money}
            rows={data.stages.map((s) => ({
              key: s.key, name: s.name, color: s.color, count: s.count,
              probability: s.probability, value: s.tcvUsd, weighted: s.weightedUsd,
            }))}
          />
          <div className="hint" style={{ marginTop: 14 }}>
            The solid bar is the weighted value; the faded bar behind it is the full value. A wide gap
            means the money is sitting in early stages where it is least likely to land.
          </div>
        </div>
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>Stage</th><th className="right">Deals</th><th className="right">Value</th>
                <th className="right">Weighted</th><th className="right">Avg deal</th>
                <th className="right">Median age</th><th className="right">Stalest</th>
              </tr>
            </thead>
            <tbody>
              {data.stages.map((s) => (
                <tr key={s.key}>
                  <td>
                    <span className="pill-dot" style={{ background: s.color, display: 'inline-block', marginRight: 6 }} />
                    <span className="strong">{s.name}</span>
                    <span className="small faint"> · {s.probability}%</span>
                  </td>
                  <td className="right"><Num n={s.count} drill={{ metric: 'pl_stage', key: s.key }} title={`Open deals · ${s.name}`} /></td>
                  <td className="right strong"><Num n={s.count} drill={{ metric: 'pl_stage', key: s.key }} title={`Open deals · ${s.name}`}>{money(s.tcvUsd, cur, { compact: true })}</Num></td>
                  <td className="right">{money(s.weightedUsd, cur, { compact: true })}</td>
                  <td className="right small">{money(s.avgDealUsd, cur, { compact: true })}</td>
                  <td className="right small" style={{ color: s.medianAgeDays > 30 ? 'var(--warn)' : undefined }}>
                    {s.medianAgeDays ?? '—'}
                  </td>
                  <td className="right small faint">{s.stalest ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="grid" style={{ gridTemplateColumns: 'minmax(0,1fr) 340px', alignItems: 'start' }}>
        <div className="card">
          <div className="card-head"><h2>Win rate by stage reached</h2></div>
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Stage</th><th className="right">Deals that reached it</th><th className="right">Later won</th><th className="right">Win rate</th></tr></thead>
              <tbody>
                {data.conversion.map((c) => (
                  <tr key={c.key}>
                    <td className="strong">{c.name}</td>
                    <td className="right"><Num n={c.reached} drill={{ metric: 'pl_reached', key: c.key }} title={`Deals that reached ${c.name}`} /></td>
                    <td className="right"><Num n={c.won} drill={{ metric: 'pl_reached', key: c.key, won: '1' }} title={`Reached ${c.name} and later won`} /></td>
                    <td className="right strong">{pct(c.winRate)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="card-body" style={{ paddingTop: 0 }}>
            <div className="hint">
              Cohort-based: of every deal that ever reached this stage, the share eventually won. Rates should
              climb as you go down — if they don't, a later stage is not doing the qualifying job it looks like it is.
            </div>
          </div>
        </div>

        <div className="card">
          <div className="card-head"><h2>Why deals were lost</h2></div>
          <div className="card-body">
            {data.closed.lossReasons.length === 0 ? (
              <div className="small faint">No losses recorded in this range.</div>
            ) : (
              <Donut slices={data.closed.lossReasons.map((r, i) => ({
                label: r.reason, value: r.n,
                color: ['#dc2626', '#f59e0b', '#8b5cf6', '#0ea5e9', '#64748b', '#0d9488', '#be185d'][i % 7],
              }))} renderValue={(sl) => <Num n={sl.value} drill={{ metric: 'pl_lost_reason', key: sl.label }} title={`Lost · ${sl.label}`} />} />
            )}
            <div className="hint" style={{ marginTop: 12 }}>
              Losing to price repeatedly is a pricing problem; losing to timing repeatedly is a targeting problem.
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

/* -------------------------------------------------------------- */

function ForecastReport({ data }) {
  if (!data) return null
  const cur = data.reportingCurrency
  const totals = data.buckets.reduce((acc, b) => ({
    weighted: acc.weighted + b.weightedUsd,
    commit: acc.commit + b.commitUsd,
    bestCase: acc.bestCase + b.bestCaseUsd,
    won: acc.won + b.wonUsd,
    count: acc.count + b.count,
  }), { weighted: 0, commit: 0, bestCase: 0, won: 0, count: 0 })

  return (
    <div className="col" style={{ gap: 14 }}>
      {(data.undated > 0 || data.overdue > 0) && (
        <div className="banner banner-warn">
          <span>⚠</span>
          <div>
            {data.undated > 0 && (
              <>
                <strong><Num n={data.undated} drill={{ metric: 'fc', key: 'undated', months: data.months }} title="Open deals with no close date" /> open deal{data.undated === 1 ? ' has' : 's have'} no expected close date</strong>
                {' '}and are missing from every number below.{' '}
              </>
            )}
            {data.overdue > 0 && (
              <><Num n={data.overdue} drill={{ metric: 'fc', key: 'overdue', months: data.months }} title="Open deals past their close date" /> more {data.overdue === 1 ? 'is' : 'are'} past their close date and still open.</>
            )}{' '}
            <Link to="/deals?view=table">Fix them in the table view →</Link>
          </div>
        </div>
      )}

      <div className="grid grid-4">
        <div className="stat">
          <div className="stat-label">Commit</div>
          <div className="stat-value" style={{ color: 'var(--ok)' }}><Num n={totals.commit} drill={{ metric: 'fc', key: 'commit', months: data.months }} title="Forecast · Commit">{money(totals.commit, cur, { compact: true })}</Num></div>
          <div className="stat-sub">reps say this lands</div>
        </div>
        <div className="stat">
          <div className="stat-label">Best case</div>
          <div className="stat-value"><Num n={totals.commit + totals.bestCase} drill={{ metric: 'fc', key: 'commit_best', months: data.months }} title="Forecast · Best case (commit + upside)">{money(totals.commit + totals.bestCase, cur, { compact: true })}</Num></div>
          <div className="stat-sub">commit + upside</div>
        </div>
        <div className="stat">
          <div className="stat-label">Weighted</div>
          <div className="stat-value"><Num n={totals.weighted} drill={{ metric: 'fc', key: 'weighted', months: data.months }} title="Forecast · Weighted (Omitted left out)">{money(totals.weighted, cur, { compact: true })}</Num></div>
          <div className="stat-sub">the statistical view</div>
        </div>
        <div className="stat">
          <div className="stat-label">Already won</div>
          <div className="stat-value"><Num n={totals.won} drill={{ metric: 'fc', key: 'won', months: data.months }} title="Forecast · Already won">{money(totals.won, cur, { compact: true })}</Num></div>
          <div className="stat-sub">closed inside the window</div>
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <h2 style={{ flex: 1 }}>Next {data.months} months</h2>
          <span className="small faint"><Num n={totals.count} drill={{ metric: 'fc', months: data.months }} title="Open deals dated in this window" /> open deals dated in this window</span>
        </div>
        <div className="card-body">
          <LineChart
            series={data.buckets.map((b) => ({ bucket: b.monthStart, ...b }))}
            keys={[
              { key: 'commitUsd', label: 'Commit', color: 'var(--ok)' },
              { key: 'weightedUsd', label: 'Weighted', color: 'var(--accent)' },
              { key: 'tcvUsd', label: 'All open', color: 'var(--text-faint)' },
              { key: 'wonUsd', label: 'Won', color: 'var(--warn)' },
            ]}
          />
        </div>
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>Month</th><th className="right">Deals</th><th className="right">Commit</th>
                <th className="right">Best case</th><th className="right">Pipeline</th>
                <th className="right">Weighted</th><th className="right">All open</th><th className="right">Won</th>
              </tr>
            </thead>
            <tbody>
              {data.buckets.map((b, i) => {
                const M = (key, val, label) => <Num n={val} drill={{ metric: 'fc', key, month: i, months: data.months }} title={`${monthLabel(b.month)} · ${label}`}>{money(val, cur, { compact: true })}</Num>
                return (
                  <tr key={b.month}>
                    <td className="strong">{monthLabel(b.month)}</td>
                    <td className="right"><Num n={b.count} drill={{ metric: 'fc', month: i, months: data.months }} title={`${monthLabel(b.month)} · Open deals`} /></td>
                    <td className="right strong" style={{ color: b.commitUsd ? 'var(--ok)' : undefined }}>{M('commit', b.commitUsd, 'Commit')}</td>
                    <td className="right">{M('best_case', b.bestCaseUsd, 'Best case')}</td>
                    <td className="right small faint">{M('pipeline', b.pipelineUsd, 'Pipeline')}</td>
                    <td className="right">{M('weighted', b.weightedUsd, 'Weighted (Omitted left out)')}</td>
                    <td className="right small">{M('', b.tcvUsd, 'All open')}</td>
                    <td className="right small" style={{ color: b.wonUsd ? 'var(--warn)' : undefined }}>{M('won', b.wonUsd, 'Won')}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <div className="card-body" style={{ paddingTop: 0 }}>
          <div className="hint">{data.note}</div>
        </div>
      </div>
    </div>
  )
}


/* Campaign filter: tick one or more campaigns; a search box narrows the
 * list and "Select all shown" ticks everything it matches. Nothing ticked
 * = all campaigns. */
function CampaignPicker({ campaigns, value, onChange, emptyLabel = 'All campaigns' }) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const box = useRef(null)
  useEffect(() => {
    if (!open) return undefined
    const close = (e) => { if (box.current && !box.current.contains(e.target)) setOpen(false) }
    const esc = (e) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', esc)
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc) }
  }, [open])
  const picked = new Set(value)
  const shown = campaigns.filter((c) => !q || c.name.toLowerCase().includes(q.toLowerCase()))
  const toggle = (id) => {
    const next = new Set(picked)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    // Keep the list's order so the address stays tidy.
    onChange(campaigns.map((c) => c._id).filter((x) => next.has(x)))
  }
  const label = value.length === 0 ? emptyLabel
    : value.length === 1 ? (campaigns.find((c) => c._id === value[0])?.name || '1 campaign')
      : `${value.length} campaigns`
  return (
    <div className="campaign-picker" ref={box}>
      <button type="button" className="select campaign-picker-btn" aria-haspopup="listbox" aria-expanded={open}
        title={value.length > 1 ? value.map((id) => campaigns.find((c) => c._id === id)?.name).filter(Boolean).join('\n') : undefined}
        onClick={() => setOpen((o) => !o)}>
        <span className="campaign-picker-label">{label}</span>
      </button>
      {open && (
        <div className="campaign-picker-pop" role="listbox" aria-multiselectable="true">
          <input className="input" autoFocus placeholder="Search campaigns…" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="row" style={{ gap: 6, margin: '8px 0' }}>
            <button type="button" className="btn btn-sm" disabled={!shown.length}
              onClick={() => onChange(campaigns.map((c) => c._id).filter((id) => picked.has(id) || shown.some((c) => c._id === id)))}>
              Select all shown
            </button>
            <button type="button" className="btn btn-sm btn-ghost" disabled={!value.length} onClick={() => onChange([])}>Clear</button>
            <div className="spacer" />
            <span className="small faint">{value.length ? `${value.length} picked` : 'none = all'}</span>
          </div>
          <div className="campaign-picker-list">
            {shown.length === 0 && <div className="small faint" style={{ padding: 8 }}>No campaign matches “{q}”.</div>}
            {shown.map((c) => (
              <label key={c._id} className="campaign-picker-item">
                <input type="checkbox" checked={picked.has(c._id)} onChange={() => toggle(c._id)} />
                <span>{c.name}</span>
                {c.active === false && <span className="small faint">paused</span>}
              </label>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
