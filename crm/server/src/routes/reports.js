const express = require('express')
const { roleStatus, statusList } = require('../lib/lifecycle')
const { findOutcome } = require('../lib/outcomes')

/* Status values that mean "meeting booked" in the timeline: the current one,
 * plus the original key so older history still counts. */
async function meetingStatuses() {
  const current = await roleStatus('meeting_booked')
  return [...new Set([current, 'meeting_booked'].filter(Boolean))]
}
const mongoose = require('mongoose')
const {
  Activity, Enrollment, Campaign, Contact, Deal, Task, OutboxMessage, User, Settings, CustomField, CALL_OUTCOMES,
} = require('../db')
const { stageList } = require('../lib/deals')
const { getSettings } = require('../lib/money')
const { requireAuth, ownerScope } = require('../middleware/auth')
const { startOfDay, endOfDay, offsetMs } = require('../lib/time')

const router = express.Router()
router.use(requireAuth)

const oid = (v) => new mongoose.Types.ObjectId(String(v))
const TOUCH_TYPES = ['email_sent', 'linkedin_action', 'call_logged']
const POSITIVE_CALL = new Set(
  CALL_OUTCOMES.filter((o) => o.positive).map((o) => o.value)
)

/* The timezone a report is read in: the one picked on the Reports page
   (?tz=…), otherwise the viewer's own. Decides where days start and end. */
function reportTz(req) {
  const tz = String(req.query.tz || '')
  if (tz) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz } catch { /* not a real zone */ }
  }
  return req.user?.timezone || 'UTC'
}

// Midnight at the start of a calendar day (YYYY-MM-DD) in a timezone.
function zonedMidnight(ymd, tz) {
  const [y, m, d] = ymd.split('-').map(Number)
  const guess = Date.UTC(y, m - 1, d)
  let t = guess - offsetMs(new Date(guess), tz)
  t = guess - offsetMs(new Date(t), tz) // again, in case daylight saving changed that day
  return new Date(t)
}

function range(req) {
  const tz = reportTz(req)
  const plain = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''))
  let to = req.query.to ? new Date(req.query.to) : new Date()
  // A plain date means "to the end of that day" in the report's timezone;
  // an exact time is kept as is (the screen sends exact times).
  if (plain(req.query.to)) {
    const next = new Date(Date.UTC(...req.query.to.split('-').map((n, i) => Number(n) - (i === 1 ? 1 : 0))) + 86400000).toISOString().slice(0, 10)
    to = new Date(zonedMidnight(next, tz).getTime() - 1)
  } else if (!req.query.to) {
    to = new Date(endOfDay(tz).getTime() - 1)
  }
  const from = req.query.from
    ? (plain(req.query.from) ? zonedMidnight(req.query.from, tz) : new Date(req.query.from))
    : new Date(to.getTime() - 30 * 86400000)
  return { from, to }
}

// Reps only ever see their own numbers. Returns null when unrestricted.
async function visibleContactIds(req) {
  if (req.can('reports.viewTeam')) return null
  return Contact.find(ownerScope(req)).distinct('_id')
}

function withContactScope(match, contactIds) {
  return contactIds ? { ...match, contact: { $in: contactIds } } : match
}

/* Campaign filter: ?campaign=<id> or several, comma-separated. Returns the
   ids (null = all campaigns) and a ready-made { campaign } match. */
function campaignIdsOf(req) {
  const ids = [...new Set(String(req.query.campaign || '').split(',').map((x) => x.trim()).filter((x) => /^[0-9a-f]{24}$/i.test(x)))]
  return ids.length ? ids : null
}
function campaignMatch(req) {
  const ids = campaignIdsOf(req)
  if (!ids) return {}
  return { campaign: ids.length === 1 ? oid(ids[0]) : { $in: ids.map((x) => oid(x)) } }
}

/* ==================================================================== */
/* Skipped steps — campaign steps that produced no task or email         */
/* ==================================================================== */
/* Every skip is already on the contact's timeline ("step_skipped"). This
 * lists them in one place: the CRM's own skips (touch caps, do not contact,
 * bounced email, compliance) and steps a person skipped by hand. */
function skipReason(a) {
  const body = String(a.body || '')
  if (a.user) return { group: 'by_person', label: 'Skipped by a person' }
  if (/^(Touch cap|Attempt limit|Outreach limit) reached/i.test(body)) return { group: 'touch_cap', label: `Outreach limit reached (${a.channel || 'channel'})` }
  if (/do not contact/i.test(body)) return { group: 'dnc', label: 'Contact is do-not-contact' }
  if (/^Calls blocked/i.test(body)) return { group: 'calls_blocked', label: 'Calls blocked (DNC status)' }
  if (/bounced|unsubscribed/i.test(body)) return { group: 'email_blocked', label: 'Email bounced or unsubscribed' }
  if (/compliance/i.test(body)) return { group: 'compliance', label: 'Waiting for compliance sign-off' }
  return { group: 'other', label: 'Other' }
}

router.get('/skipped-steps', async (req, res) => {
  const { from, to } = range(req)
  const contactIds = await visibleContactIds(req)
  const match = withContactScope({ type: 'step_skipped', createdAt: { $gte: from, $lte: to } }, contactIds)
  Object.assign(match, campaignMatch(req))
  const all = await Activity.find(match).sort({ createdAt: -1 }).limit(5000)
    .populate({ path: 'contact', select: 'firstName lastName companyName company owner', populate: [{ path: 'company', select: 'name' }, { path: 'owner', select: 'name' }] })
    .populate('campaign', 'name')
    .populate('user', 'name')
    .lean()

  const groups = {}
  const rows = all.map((a) => {
    const reason = skipReason(a)
    groups[reason.group] = groups[reason.group] || { group: reason.group, label: reason.label.replace(/ \(.*\)$/, ''), n: 0 }
    groups[reason.group].n++
    return {
      _id: a._id, at: a.createdAt, channel: a.channel || '', stageIndex: a.stageIndex,
      step: String(a.title || '').replace(/^(Email|Call|LinkedIn) step (skipped|held) — /, '').replace(/^Skipped step \d+ — /, ''),
      reason: reason.label, group: reason.group, detail: a.body || '',
      by: a.user?.name || '',
      campaign: a.campaign ? { _id: a.campaign._id, name: a.campaign.name } : null,
      contact: a.contact ? {
        _id: a.contact._id, firstName: a.contact.firstName, lastName: a.contact.lastName,
        company: a.contact.company?.name || a.contact.companyName || '', owner: a.contact.owner?.name || '',
      } : null,
    }
  })
  const only = String(req.query.reason || '')
  const shown = only ? rows.filter((r) => r.group === only) : rows
  res.json({
    total: rows.length,
    groups: Object.values(groups).sort((a, b) => b.n - a.n),
    rows: shown.slice(0, 500),
    more: Math.max(0, shown.length - 500),
  })
})

/* ==================================================================== */
/* 1. Funnel — how many contacts entered each stage, and what % moved on    */
/* ==================================================================== */
router.get('/funnel', async (req, res) => {
  const campaignId = req.query.campaign
  if (!campaignId) return res.status(400).json({ error: 'Pick a campaign' })

  const campaign = await Campaign.findById(campaignId).lean()
  if (!campaign) return res.status(404).json({ error: 'Campaign not found' })

  const { from, to } = range(req)
  const contactIds = await visibleContactIds(req)

  const match = { campaign: oid(campaignId), createdAt: { $gte: from, $lte: to } }
  if (contactIds) match.contact = { $in: contactIds }

  /* history holds one entry per stage each enrollment has ever entered, so
   * this measures "reached this stage", not "is sitting here now".
   *
   * Step conversion is a true cohort measure: of the enrollments that reached
   * stage i, how many went on to reach stage i+1. Counting entries at i+1 and
   * dividing would be wrong — a contact moved straight from stage 1 to stage 3
   * would inflate stage 2's conversion and could push it past 100%. */
  const cohort = await Enrollment.aggregate([
    { $match: match },
    { $project: { stages: { $setUnion: ['$history.stageIndex', []] } } },
    {
      $project: {
        pairs: {
          $map: {
            input: '$stages',
            as: 's',
            in: {
              stage: '$$s',
              advanced: { $in: [{ $add: ['$$s', 1] }, '$stages'] },
            },
          },
        },
      },
    },
    { $unwind: '$pairs' },
    {
      $group: {
        _id: '$pairs.stage',
        entered: { $sum: 1 },
        advanced: { $sum: { $cond: ['$pairs.advanced', 1, 0] } },
      },
    },
  ])
  const enteredBy = new Map(cohort.map((e) => [e._id, e.entered]))
  const advancedBy = new Map(cohort.map((e) => [e._id, e.advanced]))

  const current = await Enrollment.aggregate([
    { $match: { ...match, status: 'active' } },
    { $group: { _id: '$currentStageIndex', n: { $sum: 1 } } },
  ])
  const currentBy = new Map(current.map((e) => [e._id, e.n]))

  const totals = await Enrollment.aggregate([
    { $match: match },
    { $group: { _id: '$status', n: { $sum: 1 } } },
  ])
  const statusTotals = Object.fromEntries(totals.map((t) => [t._id, t.n]))

  const topOfFunnel = enteredBy.get(0) || 0
  const stages = campaign.stages.map((stage, i) => {
    const n = enteredBy.get(i) || 0
    const advanced = advancedBy.get(i) || 0
    const isLast = i === campaign.stages.length - 1
    return {
      index: i,
      name: stage.name,
      channel: stage.channel,
      waitDays: stage.waitDays,
      entered: n,
      currentlyHere: currentBy.get(i) || 0,
      // Of the enrollments that reached this stage, how many reached the next.
      advancedToNext: advanced,
      stepConversion: isLast || n === 0 ? null : Math.round((advanced / n) * 1000) / 10,
      // Share of everyone who ever started the campaign.
      shareOfStart: topOfFunnel > 0 ? Math.round((n / topOfFunnel) * 1000) / 10 : null,
      dropOff: isLast ? 0 : n - advanced,
      // Contacts that arrived here without passing through the previous stage —
      // moved by hand on the board, or enrolled mid-sequence.
      enteredOutOfSequence: i === 0 ? 0 : Math.max(0, n - (advancedBy.get(i - 1) || 0)),
    }
  })

  // Outcomes for contacts that touched this campaign, by current contact status.
  const enrolledContactIds = await Enrollment.find(match).distinct('contact')
  const byStatus = await Contact.aggregate([
    { $match: { _id: { $in: enrolledContactIds } } },
    { $group: { _id: '$status', n: { $sum: 1 } } },
    { $sort: { n: -1 } },
  ])
  const settings = await Settings.findOne({ key: 'global' }).lean()
  const labels = new Map((settings?.contactStatuses || []).map((s) => [s.value, s]))

  res.json({
    campaign: { id: campaign._id, name: campaign.name },
    range: { from, to },
    topOfFunnel,
    stages,
    statusTotals,
    outcomes: byStatus.map((s) => ({
      status: s._id,
      label: labels.get(s._id)?.label || s._id,
      color: labels.get(s._id)?.color || '#64748b',
      n: s.n,
    })),
  })
})

/* ==================================================================== */
/* Attempts due vs completed                                             */
/* ==================================================================== */
/* Calls and LinkedIn tasks, and campaign emails, that were DUE in the date
 * range, and what became of them: completed, skipped, stopped (the flow
 * ended before the step, e.g. they replied or were moved), still open, or —
 * emails only — failed to send. Counted per channel and per person (who
 * completed it, otherwise who it is assigned to). Read-only. */
async function dueBreakdown({ from, to, contactIds = null, campaignFilter = {}, userId = null }) {
  const match = withContactScope({ dueAt: { $gte: from, $lte: to }, ...campaignFilter }, contactIds)
  const [tasks, emails] = await Promise.all([
    Task.find({ ...match, kind: '', channel: { $in: ['call', 'linkedin'] } }).select('channel status assignedTo completedBy').lean(),
    OutboxMessage.find(match).select('status assignedTo sentBy').lean(),
  ])
  const blank = () => ({ due: 0, done: 0, skipped: 0, stopped: 0, open: 0, failed: 0 })
  const byChannel = { linkedin: blank(), email: blank(), call: blank() }
  const byUser = new Map()
  const add = (channel, who, bucket) => {
    if (userId && String(who || '') !== String(userId)) return
    for (const t of [byChannel[channel], who ? (byUser.get(String(who)) || byUser.set(String(who), blank()).get(String(who))) : null]) {
      if (!t) continue
      t.due++
      t[bucket]++
    }
  }
  const TASK_BUCKET = { done: 'done', skipped: 'skipped', cancelled: 'stopped', pending: 'open' }
  const EMAIL_BUCKET = { sent: 'done', suppressed: 'skipped', cancelled: 'stopped', queued: 'open', failed: 'failed' }
  for (const t of tasks) add(t.channel, t.status === 'done' ? (t.completedBy || t.assignedTo) : t.assignedTo, TASK_BUCKET[t.status] || 'open')
  for (const m of emails) add('email', m.status === 'sent' ? (m.sentBy || m.assignedTo) : m.assignedTo, EMAIL_BUCKET[m.status] || 'open')
  return { byChannel, byUser }
}

/* Lines for a due breakdown, in a fixed order. */
function dueLines(d) {
  return [
    { key: 'done', label: 'Done', n: d.done, order: 0, tone: 'good' },
    { key: 'skipped', label: 'Skipped', n: d.skipped, order: 1 },
    { key: 'stopped', label: 'Stopped (flow ended first)', n: d.stopped, order: 2, tone: 'faint' },
    { key: 'open', label: 'Not done yet', n: d.open, order: 3, tone: d.open ? 'bad' : '' },
    { key: 'failed', label: 'Failed to send', n: d.failed, order: 4 },
  ].filter((l) => l.n > 0)
}

/* "LinkedIn connected = Yes" lives in a contact custom field (set when an
 * invite is accepted, by import or by hand). Returns null when there is no
 * such field. */
async function linkedinConnectedCount(contactMatch) {
  const defs = await CustomField.find({ object: 'contact' }).select('key label').lean()
  const def = defs.find((d) => /linked\s*in.*connect/i.test(d.key) || /linked\s*in.*connect/i.test(d.label || ''))
  if (!def) return null
  const yes = [true, 'Yes', 'yes', 'YES', 'Y', 'y', 'true', 'True', '1', 1]
  return Contact.countDocuments({ ...contactMatch, [`customFields.${def.key}`]: { $in: yes } })
}

/* ==================================================================== */
/* 2. Channels — totals per channel, each broken down by its statuses    */
/* ==================================================================== */
/* One card per channel (plus an "All channels" card and Lead scraping).
 * Every total comes with the statuses that make it up:
 *   Touches          → the result recorded on each touch (call result,
 *                      LinkedIn outcome, email sent); for email, failures and
 *                      bounces are listed under it but not counted as touches
 *   Contacts touched → their status right now
 *   Responses        → the kind of reply. Calls count any conversation
 *                      (Connected, Callback, Meeting booked, Not interested,
 *                      Not now); auto-replies and bounces are listed, not counted
 *   Open work        → tasks / emails waiting now: due today, overdue,
 *                      upcoming, and on paused campaigns
 *   Skipped steps    → why the step produced no task or email
 * Read-only: nothing here changes any record. */
const CALL_LABEL = new Map(CALL_OUTCOMES.map((o) => [o.value, o.label]))
const CALL_CONVERSATION = new Set(['connected', 'callback_requested', 'meeting_booked', 'not_interested', 'not_now'])
const CALL_POSITIVE = new Set(['connected', 'callback_requested', 'meeting_booked'])
const NOT_A_RESPONSE = new Set(['out_of_office', 'bounced', 'invite_accepted', 'no_response'])
const POSITIVE_REPLY = new Set(['positive', 'replied_positive', ...CALL_POSITIVE])
const OUTREACH = ['linkedin', 'email', 'call']

function outcomeLabel(channel, key) {
  if (!key) return null
  if (channel === 'call' && CALL_LABEL.has(key)) return CALL_LABEL.get(key)
  return findOutcome(channel, key)?.label || key
}

/* Adds n to the line `key` of a breakdown kept as a Map. */
function bump(map, key, label, n, extra = {}) {
  const cur = map.get(key) || { key, label, n: 0, ...extra }
  cur.n += n
  map.set(key, cur)
}
const lines = (map) => [...map.values()].filter((l) => l.n > 0).sort((a, b) => (a.order ?? 50) - (b.order ?? 50) || b.n - a.n)

router.get('/channels', async (req, res) => {
  const { from, to } = range(req)
  const contactIds = await visibleContactIds(req)
  const campaignFilter = campaignMatch(req)
  const campaignId = campaignFilter.campaign || null
  const inRange = withContactScope({ createdAt: { $gte: from, $lte: to }, ...campaignFilter }, contactIds)
  const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null)

  /* ---- Everything logged in range, counted by kind and result ---- */
  const grouped = await Activity.aggregate([
    { $match: { ...inRange, type: { $in: [...TOUCH_TYPES, 'reply_logged', 'email_failed', 'email_suppressed', 'lead_scraped'] } } },
    { $group: { _id: { type: '$type', channel: '$channel', outcome: '$outcome', replyType: '$meta.replyType' }, n: { $sum: 1 } } },
  ])

  const card = () => ({
    touches: new Map(), notTouches: new Map(), responses: new Map(), notResponses: new Map(),
    touchN: 0, responseN: 0, positiveN: 0,
  })
  const cards = Object.fromEntries([...OUTREACH, 'scrape'].map((c) => [c, card()]))

  for (const { _id: g, n } of grouped) {
    const ch = g.type === 'email_sent' || g.type === 'email_failed' || g.type === 'email_suppressed' ? 'email'
      : g.type === 'lead_scraped' ? 'scrape' : g.channel
    const c = cards[ch]
    if (!c) continue
    if (g.type === 'email_sent') { bump(c.touches, 'sent', 'Sent', n, { order: 0 }); c.touchN += n; continue }
    if (g.type === 'email_failed') { bump(c.notTouches, 'failed', 'Failed to send', n); continue }
    if (g.type === 'email_suppressed') { bump(c.notTouches, 'blocked', 'Blocked (do not email)', n); continue }
    if (g.type === 'lead_scraped') {
      const order = { found: 0, partly_found: 1, not_found: 2 }[g.outcome] ?? 3
      bump(c.touches, g.outcome || 'none', outcomeLabel('scrape', g.outcome) || 'No result recorded', n, { order })
      c.touchN += n
      continue
    }
    if (g.type === 'call_logged' || g.type === 'linkedin_action') {
      const label = outcomeLabel(ch, g.outcome)
        || (ch === 'linkedin' ? 'Done, no outcome recorded' : 'No result recorded')
      bump(c.touches, g.outcome || 'none', label, n, { order: g.outcome ? 10 : 90 })
      c.touchN += n
      /* A call conversation, or a LinkedIn reply recorded on the task,
         is a response as well as a touch. */
      const isResponse = ch === 'call' ? CALL_CONVERSATION.has(g.outcome) : /^replied_/.test(g.outcome || '')
      if (isResponse) {
        bump(c.responses, g.outcome, label, n, { positive: POSITIVE_REPLY.has(g.outcome) })
        c.responseN += n
        if (POSITIVE_REPLY.has(g.outcome)) c.positiveN += n
      }
      continue
    }
    if (g.type === 'reply_logged') {
      const key = g.replyType || ''
      const label = outcomeLabel(ch, key) || 'Reply (type not recorded)'
      if (NOT_A_RESPONSE.has(key)) {
        // Bounces belong with email results; auto-replies are not a person answering.
        if (key === 'bounced') bump(c.notTouches, 'bounced', 'Bounced', n)
        else bump(c.notResponses, key, label, n)
        continue
      }
      bump(c.responses, key || 'unknown', label, n, { positive: POSITIVE_REPLY.has(key) })
      c.responseN += n
      if (POSITIVE_REPLY.has(key)) c.positiveN += n
    }
  }

  /* ---- Contacts touched, by their status now ---- */
  const statuses = await statusList()
  const statusOrder = new Map(statuses.map((s, i) => [s.value, i]))
  const statusMeta = new Map(statuses.map((s) => [s.value, s]))
  async function byStatus(ids) {
    if (!ids.length) return []
    const rows = await Contact.aggregate([
      { $match: { _id: { $in: ids } } },
      { $group: { _id: '$status', n: { $sum: 1 } } },
    ])
    return rows.map((r) => ({
      key: r._id || 'none',
      label: statusMeta.get(r._id)?.label || r._id || 'No status',
      color: statusMeta.get(r._id)?.color || '#64748b',
      n: r.n,
      order: statusOrder.has(r._id) ? statusOrder.get(r._id) : 99,
    })).sort((a, b) => a.order - b.order || b.n - a.n)
  }
  const touchedIds = {}
  for (const ch of OUTREACH) {
    touchedIds[ch] = await Activity.distinct('contact', { ...inRange, type: { $in: TOUCH_TYPES }, channel: ch })
  }
  touchedIds.scrape = await Activity.distinct('contact', { ...inRange, type: 'lead_scraped' })
  const allIds = [...new Map(OUTREACH.flatMap((ch) => touchedIds[ch]).map((id) => [String(id), id])).values()]

  /* ---- Meetings: last touch before the booking gets the credit ---- */
  const bookings = await Activity.find({
    ...withContactScope({ createdAt: { $gte: from, $lte: to } }, contactIds),
    type: { $in: ['status_change', 'call_logged'] },
    $or: [{ 'meta.to': { $in: await meetingStatuses() } }, { outcome: 'meeting_booked' }],
  }).select('contact createdAt channel outcome').sort({ createdAt: 1 }).lean()
  const meetingsBy = { linkedin: 0, email: 0, call: 0, unattributed: 0 }
  // First booking per contact. Those not booked on a call need the last
  // outreach before the booking: fetched for all of them in ONE query.
  const firstBooking = []
  const seenContact = new Set()
  for (const b of bookings) {
    const key = String(b.contact)
    if (seenContact.has(key)) continue
    seenContact.add(key)
    firstBooking.push(b)
  }
  const needTouch = firstBooking.filter((b) => !(b.outcome === 'meeting_booked' && b.channel))
  const touchesBy = new Map()
  if (needTouch.length) {
    const latest = new Date(Math.max(...needTouch.map((b) => new Date(b.createdAt).getTime())))
    const priorTouches = await Activity.find({ contact: { $in: needTouch.map((b) => b.contact) }, type: { $in: TOUCH_TYPES }, createdAt: { $lte: latest } })
      .select('contact channel createdAt').sort({ createdAt: 1 }).lean()
    for (const t of priorTouches) {
      const k = String(t.contact)
      if (!touchesBy.has(k)) touchesBy.set(k, [])
      touchesBy.get(k).push(t)
    }
  }
  for (const b of firstBooking) {
    if (b.outcome === 'meeting_booked' && b.channel) { meetingsBy[b.channel] = (meetingsBy[b.channel] || 0) + 1; continue }
    const list = touchesBy.get(String(b.contact)) || []
    let lastTouch = null
    for (const t of list) { if (new Date(t.createdAt) <= new Date(b.createdAt)) lastTouch = t; else break }
    if (lastTouch?.channel && meetingsBy[lastTouch.channel] !== undefined) meetingsBy[lastTouch.channel] += 1
    else meetingsBy.unattributed += 1
  }

  /* ---- Open work right now (not limited to the date range) ----
     Same "overdue" as My Day: due before today began in the viewer's
     timezone. Work on paused campaigns is listed on its own line. */
  const dayStart = startOfDay(reportTz(req))
  const dayEnd = startOfDay(reportTz(req), 1)
  const pausedIds = await Campaign.find({ active: false }).distinct('_id')
  const pausedSet = new Set(pausedIds.map(String))
  const openMatch = withContactScope({ ...campaignFilter }, contactIds)
  const [openTasks, openEmails] = await Promise.all([
    Task.find({ ...openMatch, status: 'pending', channel: { $in: [...OUTREACH, 'scrape'] } })
      .select('channel dueAt campaign assignedTo assignRole').lean(),
    OutboxMessage.find({ ...openMatch, status: 'queued' }).select('dueAt campaign assignedTo assignRole').lean(),
  ])
  const openWork = Object.fromEntries([...OUTREACH, 'scrape'].map((c) => [c, new Map()]))
  const unclaimed = Object.fromEntries([...OUTREACH, 'scrape'].map((c) => [c, 0]))
  const place = (ch, w, what) => {
    const m = openWork[ch]
    if (!m) return
    const due = w.dueAt ? new Date(w.dueAt) : new Date(0)
    if (w.campaign && pausedSet.has(String(w.campaign))) bump(m, 'paused', 'On paused campaigns', 1, { order: 3, tone: 'faint' })
    else if (due < dayStart) bump(m, 'overdue', `Overdue ${what}`, 1, { order: 0, tone: 'bad' })
    else if (due < dayEnd) bump(m, 'today', `Due today`, 1, { order: 1 })
    else bump(m, 'upcoming', 'Upcoming', 1, { order: 2, tone: 'faint' })
    if (!w.assignedTo && w.assignRole) unclaimed[ch]++
  }
  for (const t of openTasks) place(t.channel, t, '')
  for (const m of openEmails) place('email', m, '')
  for (const m of Object.values(openWork)) for (const l of m.values()) l.label = l.label.trim()

  /* ---- Steps skipped in range, by reason ---- */
  const skips = await Activity.find({ ...inRange, type: 'step_skipped' }).select('channel body user').limit(20000).lean()
  const skipped = Object.fromEntries([...OUTREACH, 'scrape', 'all'].map((c) => [c, new Map()]))
  for (const s of skips) {
    const r = skipReason(s)
    const label = r.label.replace(/ \(.*\)$/, '')
    if (skipped[s.channel]) bump(skipped[s.channel], r.group, label, 1)
    if (OUTREACH.includes(s.channel)) bump(skipped.all, r.group, label, 1)
  }

  const total = (m) => [...m.values()].reduce((a, l) => a + l.n, 0)
  const CH_LABEL = { linkedin: 'LinkedIn', email: 'Email', call: 'Call' }

  /* Attempts due in the range and what became of them. */
  const due = await dueBreakdown({ from, to, contactIds, campaignFilter })

  /* LinkedIn: connections accepted in the range (from the task outcome or a
     logged reply), and contacts marked LinkedIn connected = Yes, all time. */
  const li = cards.linkedin
  const accepted = (li.touches.get('invite_accepted')?.n || 0) + (li.notResponses.get('invite_accepted')?.n || 0)
  let connectedMatch = contactIds ? { _id: { $in: contactIds } } : {}
  if (campaignId) {
    const inCampaign = await Enrollment.distinct('contact', campaignFilter)
    connectedMatch = { ...connectedMatch, _id: contactIds ? { $in: inCampaign.filter((id) => contactIds.some((c) => String(c) === String(id))) } : { $in: inCampaign } }
  }
  const connected = await linkedinConnectedCount(connectedMatch)

  const rows = []
  for (const ch of OUTREACH) {
    const c = cards[ch]
    const meetings = meetingsBy[ch] || 0
    rows.push({
      channel: ch,
      touches: { n: c.touchN, lines: lines(c.touches), notCounted: lines(c.notTouches) },
      contacts: { n: touchedIds[ch].length, lines: await byStatus(touchedIds[ch]) },
      responses: { n: c.responseN, positive: c.positiveN, lines: lines(c.responses), notCounted: lines(c.notResponses) },
      meetings,
      responseRate: pct(c.responseN, c.touchN),
      meetingRate: pct(meetings, touchedIds[ch].length),
      touchesPerMeeting: meetings ? Math.round((c.touchN / meetings) * 10) / 10 : null,
      openWork: { n: total(openWork[ch]), unclaimed: unclaimed[ch], lines: lines(openWork[ch]) },
      skipped: { n: total(skipped[ch]), lines: lines(skipped[ch]) },
      due: { n: due.byChannel[ch].due, done: due.byChannel[ch].done, lines: dueLines(due.byChannel[ch]) },
      ...(ch === 'linkedin' ? {
        accepted: { n: accepted, rate: pct(accepted, c.touchN) },
        connected: { n: connected, missingField: connected === null },
      } : {}),
    })
  }

  // All channels = LinkedIn + Email + Call (lead scraping is not a touch).
  const sumOf = (fn) => rows.reduce((a, r) => a + fn(r), 0)
  const perChannel = (fn, extra = {}) => rows.map((r, i) => ({ key: r.channel, label: CH_LABEL[r.channel], n: fn(r), order: i, ...extra })).filter((l) => l.n > 0)
  const allTouches = sumOf((r) => r.touches.n)
  const allResponses = sumOf((r) => r.responses.n)
  const allMeetings = sumOf((r) => r.meetings) + meetingsBy.unattributed
  const allOpen = new Map()
  for (const ch of OUTREACH) for (const l of openWork[ch].values()) bump(allOpen, l.key, l.label, l.n, { order: l.order, tone: l.tone })
  const all = {
    channel: 'all',
    touches: { n: allTouches, lines: perChannel((r) => r.touches.n), notCounted: [] },
    contacts: { n: allIds.length, lines: await byStatus(allIds) },
    responses: {
      n: allResponses, positive: sumOf((r) => r.responses.positive),
      lines: perChannel((r) => r.responses.n), notCounted: [],
    },
    meetings: allMeetings,
    meetingLines: [
      ...perChannel((r) => r.meetings),
      ...(meetingsBy.unattributed ? [{ key: 'unattributed', label: 'No outreach before it', n: meetingsBy.unattributed, order: 9 }] : []),
    ],
    responseRate: pct(allResponses, allTouches),
    meetingRate: pct(allMeetings, allIds.length),
    touchesPerMeeting: allMeetings ? Math.round((allTouches / allMeetings) * 10) / 10 : null,
    openWork: { n: total(allOpen), unclaimed: OUTREACH.reduce((a, ch) => a + unclaimed[ch], 0), lines: lines(allOpen) },
    skipped: { n: total(skipped.all), lines: lines(skipped.all) },
    due: (() => {
      const d = { due: 0, done: 0, skipped: 0, stopped: 0, open: 0, failed: 0 }
      for (const ch of OUTREACH) for (const k of Object.keys(d)) d[k] += due.byChannel[ch][k]
      return { n: d.due, done: d.done, lines: dueLines(d) }
    })(),
  }

  const sc = cards.scrape
  const scrape = {
    channel: 'scrape',
    done: { n: sc.touchN, lines: lines(sc.touches) },
    contacts: { n: touchedIds.scrape.length, lines: await byStatus(touchedIds.scrape) },
    openWork: { n: total(openWork.scrape), unclaimed: unclaimed.scrape, lines: lines(openWork.scrape) },
    skipped: { n: total(skipped.scrape), lines: lines(skipped.scrape) },
  }

  res.json({
    range: { from, to },
    all,
    rows,
    scrape,
    unattributedMeetings: meetingsBy.unattributed,
    note:
      'Outreach done = calls made, LinkedIn tasks done and emails sent in the range. Outreach due = the ones scheduled in the range and what became of them. Calls count any conversation as a response (Connected, Callback requested, Meeting booked, Not interested, Not now); LinkedIn and email count a reply from a person. Meetings go to the last attempt before the booking. Open work is what is waiting right now.',
  })
})

/* ==================================================================== */
/* 3. Rep activity and performance                                       */
/* ==================================================================== */
/* ---- Tasks worked per person per day ----
 * Every task action is already in the activity log (who, when, which task),
 * so this reads it there: done/logged, skipped, snoozed, and claimed or put
 * back in a shared queue. Each task counts once per person per day in each
 * column, and once in "Tasks worked" however many things were done to it.
 * Days follow the viewer's own timezone. History starts when the activity
 * log was switched on. */
const TASK_ACTION = [
  [/^\/api\/work\/tasks\/([0-9a-f]{24})\/complete$/, 'done'],
  [/^\/api\/work\/tasks\/([0-9a-f]{24})\/(skip|skip-step)$/, 'skipped'],
  [/^\/api\/work\/tasks\/([0-9a-f]{24})\/snooze$/, 'snoozed'],
  [/^\/api\/work\/tasks\/([0-9a-f]{24})\/(claim|release)$/, 'claimed'],
  [/^\/api\/campaigns\/enrollments\/([0-9a-f]{24})\/skip-step$/, 'skipped', 'enrollment'],
]
const TASK_ACTION_PATH = /^\/api\/(work\/tasks\/[0-9a-f]{24}\/(complete|skip|skip-step|snooze|claim|release)|campaigns\/enrollments\/[0-9a-f]{24}\/skip-step)$/

router.get('/tasks-worked', async (req, res) => {
  if (!req.can('reports.viewTeam')) req.query.user = req.user._id.toString()
  const { from, to } = range(req)
  res.json(await tasksWorked(req, from, to))
})

async function tasksWorked(req, from, to) {
  const { AuditOp } = require('../lib/audit')
  const tz = reportTz(req)
  const filter = { at: { $gte: from, $lte: to }, kind: 'change', method: 'POST', changeCount: { $gt: 0 }, path: TASK_ACTION_PATH }
  if (req.query.user) filter.user = oid(req.query.user)
  const ops = await AuditOp.find(filter).select('user userName path at').sort({ at: 1 }).limit(100000).lean()

  // Optional campaign filter: keep actions on that campaign's tasks only.
  let inCampaign = null
  if (campaignIdsOf(req)) {
    const taskIds = []
    const enrollmentIds = []
    for (const op of ops) {
      for (const [rx, , kind] of TASK_ACTION) {
        const m = op.path.match(rx)
        if (m) { (kind === 'enrollment' ? enrollmentIds : taskIds).push(m[1]); break }
      }
    }
    const [t, e] = await Promise.all([
      Task.find({ _id: { $in: taskIds }, ...campaignMatch(req) }).distinct('_id'),
      Enrollment.find({ _id: { $in: enrollmentIds }, ...campaignMatch(req) }).distinct('_id'),
    ])
    inCampaign = new Set([...t, ...e].map(String))
  }

  const dayOf = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
  const rows = new Map()
  const totals = new Map() // whole period: each task once per person per column
  for (const op of ops) {
    let hit = null
    for (const [rx, column] of TASK_ACTION) {
      const m = op.path.match(rx)
      if (m) { hit = { id: m[1], column }; break }
    }
    if (!hit || (inCampaign && !inCampaign.has(hit.id))) continue
    const day = dayOf.format(op.at)
    const key = `${day}|${op.user}`
    if (!rows.has(key)) {
      rows.set(key, { day, user: String(op.user), name: op.userName || '', worked: new Set(), done: new Set(), skipped: new Set(), snoozed: new Set(), claimed: new Set() })
    }
    const r = rows.get(key)
    r.worked.add(hit.id)
    r[hit.column].add(hit.id)
    const tk = String(op.user)
    if (!totals.has(tk)) totals.set(tk, { user: tk, name: op.userName || '', worked: new Set(), done: new Set(), skipped: new Set(), snoozed: new Set(), claimed: new Set(), days: new Set() })
    const tot = totals.get(tk)
    tot.worked.add(hit.id)
    tot[hit.column].add(hit.id)
    tot.days.add(day)
  }
  const names = new Map((await User.find({ _id: { $in: [...totals.keys()] } }).select('name').lean()).map((u) => [String(u._id), u.name]))
  const sizes = (r) => ({ worked: r.worked.size, done: r.done.size, skipped: r.skipped.size, snoozed: r.snoozed.size, claimed: r.claimed.size })
  const out = [...rows.values()]
    .map((r) => ({
      day: r.day, user: r.user, name: names.get(r.user) || r.name || 'Unknown',
      worked: r.worked.size, done: r.done.size, skipped: r.skipped.size, snoozed: r.snoozed.size, claimed: r.claimed.size,
    }))
    .sort((a, b) => (a.day === b.day ? a.name.localeCompare(b.name) : a.day < b.day ? 1 : -1))
  const perRep = [...totals.values()]
    .map((r) => ({ user: r.user, name: names.get(r.user) || r.name || 'Unknown', ...sizes(r), activeDays: r.days.size }))
    .sort((a, b) => b.worked - a.worked || a.name.localeCompare(b.name))
  return { rows: out, totals: perRep, timezone: tz }
}

/* ---- Other work per person: everything else in the activity log ----
 * Counted by records (an import of 30 contacts = 30), grouped so it reads
 * at a glance. Task actions are left out (they have their own columns).
 * With a campaign picked, only work on that campaign's contacts and
 * enrolments counts; work that is not about contacts ("Other") is shown
 * only without a campaign filter. */
/* Columns, in screen order. Each "total" group is followed by its parts.
 * Total adds up the work this person did: created, imported, added to a
 * campaign, moved/removed, edited and status changed. Assigned to /
 * Reassigned from are about whose contacts changed hands (whoever did it),
 * so they are not added to the Total. */
const WORK_GROUPS = [
  'contactsCreated', 'imported', 'addedToCampaign', 'movedRemoved',
  'contactsEdited', 'edit_nameTitle', 'edit_emailPhone', 'edit_company', 'edit_linkedin', 'edit_custom', 'edit_other',
  'statusChanged', 'status_contact', 'status_email', 'status_dnc', 'status_lostNurture',
  'assignedTo', 'reassignedFrom',
]
const WORK_TOTAL = ['contactsCreated', 'imported', 'addedToCampaign', 'movedRemoved', 'contactsEdited', 'statusChanged']
/* Total = DIFFERENT contacts this person worked on one by one in any of
   these columns (each contact once). Bulk actions and reassignments are left out. */
const WORK_IN_TOTAL = new Set(WORK_GROUPS.filter((g) => g !== 'assignedTo' && g !== 'reassignedFrom'))
const STATUS_PART = {
  status: 'status_contact', emailStatus: 'status_email', dncStatus: 'status_dnc', doNotContact: 'status_dnc',
  lostReason: 'status_lostNurture', nurture: 'status_lostNurture', restartDate: 'status_lostNurture',
}
const EDIT_PART = {
  firstName: 'edit_nameTitle', lastName: 'edit_nameTitle', title: 'edit_nameTitle',
  email: 'edit_emailPhone', phone: 'edit_emailPhone', mobile: 'edit_emailPhone',
  company: 'edit_company', companyName: 'edit_company',
  linkedinUrl: 'edit_linkedin', customFields: 'edit_custom',
}
const FIELD_LABEL = {
  firstName: 'First name', lastName: 'Last name', title: 'Title', email: 'Email', phone: 'Phone', mobile: 'Mobile',
  company: 'Company', companyName: 'Company name', linkedinUrl: 'LinkedIn URL', customFields: 'Custom fields',
  location: 'Location', timezone: 'Timezone', source: 'Source', tags: 'Tags', notes: 'Notes', type: 'Type',
}
const BOOKKEEPING = new Set(['lastActivityAt', 'updatedAt', 'lastContactedAt', 'unsubscribeToken', 'unsubscribedAt'])

async function otherWork(req, from, to, collect = null) {
  const { AuditOp, AuditChange } = require('../lib/audit')
  const { statusList, EMAIL_STATUSES, DNC_STATUSES } = require('../lib/lifecycle')
  const statusNames = new Map((await statusList()).map((x) => [x.value, x.label]))
  const valueLabel = (field, v) => {
    if (v === undefined || v === null || v === '') return field === 'lostReason' ? 'none' : 'blank'
    if (field === 'status') return statusNames.get(v) || v
    if (field === 'emailStatus') return EMAIL_STATUSES.find((x) => x.value === v)?.label || v
    if (field === 'dncStatus') return DNC_STATUSES.find((x) => x.value === v)?.label || v
    if (typeof v === 'boolean') return v ? 'on' : 'off'
    if (v instanceof Date || /^\d{4}-\d\d-\d\dT/.test(String(v))) return String(v instanceof Date ? v.toISOString() : v).slice(0, 10)
    return String(v).slice(0, 60)
  }
  const statusLine = (field, before, after) => {
    if (field === 'doNotContact') return `Do not contact ${valueLabel(field, after)}`
    if (field === 'nurture') return `Nurture ${valueLabel(field, after)}`
    if (field === 'restartDate') return 'Check-back date set'
    if (field === 'lostReason') return after ? `Lost reason: ${valueLabel(field, after)}` : 'Lost reason cleared'
    const name = { status: 'Status', emailStatus: 'Email status', dncStatus: 'DNC status' }[field] || field
    return `${name}: ${valueLabel(field, before)} → ${valueLabel(field, after)}`
  }

  const filter = { at: { $gte: from, $lte: to }, kind: 'change', changeCount: { $gt: 0 } }
  if (req.query.user) filter.user = oid(req.query.user)
  const ops = await AuditOp.find(filter).select('user userName method path').limit(50000).lean()
  const opInfo = new Map()
  for (const op of ops) {
    if (TASK_ACTION_PATH.test(op.path)) continue // already in the Tasks columns
    opInfo.set(String(op._id), op)
  }
  const opIds = [...opInfo.keys()]
  const changes = []
  for (let i = 0; i < opIds.length; i += 2000) {
    changes.push(...await AuditChange.find({ op: { $in: opIds.slice(i, i + 2000) }, model: { $in: ['Contact', 'Enrollment'] } })
      .select('op model action entityId fields before after at').lean())
  }

  // Campaign filter: that campaign's contacts and enrolments only.
  const campaignSet = campaignIdsOf(req) ? new Set(campaignIdsOf(req)) : null
  const campaign = campaignSet ? [...campaignSet].join(',') : null
  let campContacts = null
  let enrolCampaign = null
  if (campaign) {
    campContacts = new Set((await Enrollment.distinct('contact', campaignMatch(req))).map(String))
    const enrolIds = changes.filter((c) => c.model === 'Enrollment').map((c) => c.entityId)
    enrolCampaign = new Map((await Enrollment.find({ _id: { $in: enrolIds } }).select('campaign contact').lean())
      .map((e) => [String(e._id), String(e.campaign)]))
  }

  /* Which contact each change is about, and which clicks were bulk: one
     action that changed more than one contact (imports aside, which are
     counted as imports). Bulk work shows in the columns but not in Total. */
  const enrolNoContact = changes.filter((c) => c.model === 'Enrollment' && !c.after?.contact && !c.before?.contact).map((c) => c.entityId)
  const enrolContact = new Map(enrolNoContact.length
    ? (await Enrollment.find({ _id: { $in: enrolNoContact } }).select('contact').lean()).map((e) => [String(e._id), String(e.contact)])
    : [])
  const contactOf = (c) => (c.model === 'Contact' ? String(c.entityId)
    : String(c.after?.contact || c.before?.contact || enrolContact.get(String(c.entityId)) || ''))
  const opContacts = new Map()
  for (const c of changes) {
    const k = String(c.op)
    if (!opContacts.has(k)) opContacts.set(k, new Set())
    const id = contactOf(c)
    if (id) opContacts.get(k).add(id)
  }
  const isBulk = (opId, path) => !/^\/api\/contacts\/import$/.test(path || '') && (opContacts.get(String(opId))?.size || 0) > 1
  const worked = new Map() // user → Set(contact) worked on one by one
  const bulkBy = new Map() // user → group → Set(contact) changed in bulk
  let currentContact = ''
  let currentBulk = false

  // Each record counts once per person per column (an import that creates
  // and then updates a contact is still one imported contact).
  const per = new Map()
  const details = new Map() // user → column → Map(line → n)
  const seen = new Set()
  let current = null
  const row = (k) => {
    if (!per.has(k)) per.set(k, Object.fromEntries(WORK_GROUPS.map((g) => [g, 0])))
    return per.get(k)
  }
  /* With `collect` ({ user, group }), every change behind that one number is
     also listed (newest first) for the report's detail view. */
  const entries = []
  let describe = null // set per change: () => { contact, change, by, at }
  const bump = (user, group) => {
    const k = String(user)
    if (collect && describe && k === collect.user && group === collect.group) {
      const d = describe(group)
      // One save that changed several fields is one line.
      if (!entries.some((e) => e.id === d.id)) entries.push(d)
    }
    if (WORK_IN_TOTAL.has(group) && currentContact) {
      if (currentBulk) {
        if (!bulkBy.has(k)) bulkBy.set(k, {})
        const g = bulkBy.get(k)
        ;(g[group] = g[group] || new Set()).add(currentContact)
      } else {
        if (!worked.has(k)) worked.set(k, new Set())
        worked.get(k).add(currentContact)
      }
    }
    const id = `${k}|${group}|${current}`
    if (seen.has(id)) return
    seen.add(id)
    row(k)[group] += 1
  }
  const note = (user, group, line) => {
    const k = String(user)
    if (!details.has(k)) details.set(k, {})
    const d = details.get(k)
    d[group] = d[group] || new Map()
    d[group].set(line, (d[group].get(line) || 0) + 1)
  }
  for (const c of changes) {
    const op = opInfo.get(String(c.op))
    if (!op) continue
    const path = op.path || ''
    current = `${c.model}:${c.entityId}`
    currentContact = contactOf(c)
    currentBulk = isBulk(c.op, path)
    describe = (group) => ({
      id: String(c._id), bulk: currentBulk, at: c.at, by: op.userName || '', model: c.model, entityId: String(c.entityId),
      contact: c.model === 'Contact' ? String(c.entityId) : String(c.after?.contact || c.before?.contact || ''),
      enrollment: c.model === 'Enrollment' ? String(c.entityId) : null,
      campaign: c.after?.campaign ? String(c.after.campaign) : null,
      action: c.action, path, group,
      fields: (c.fields || []).filter((f) => !BOOKKEEPING.has(f) && f !== 'owner'),
      before: c.before || {}, after: c.after || {},
    })
    if (c.model === 'Contact') {
      if (campContacts && !campContacts.has(String(c.entityId))) continue
      if (/^\/api\/contacts\/import$/.test(path)) { if (c.action !== 'delete') bump(op.user, 'imported'); continue }
      if (c.action === 'create') { bump(op.user, 'contactsCreated'); continue }
      if (c.action !== 'update') continue
      // Owner changes are counted below, for the people who gained or lost the contact.
      const fields = (c.fields || []).filter((f) => !BOOKKEEPING.has(f) && f !== 'owner')
      for (const f of fields) {
        if (STATUS_PART[f]) {
          bump(op.user, 'statusChanged'); bump(op.user, STATUS_PART[f])
          note(op.user, STATUS_PART[f], statusLine(f, c.before?.[f], c.after?.[f]))
        } else {
          const part = EDIT_PART[f] || 'edit_other'
          bump(op.user, 'contactsEdited'); bump(op.user, part)
          note(op.user, part, FIELD_LABEL[f] || f)
        }
      }
      continue
    }
    if (c.model === 'Enrollment') {
      const camp = c.after?.campaign ? String(c.after.campaign) : enrolCampaign?.get(String(c.entityId))
      if (campaignSet && !campaignSet.has(camp)) continue
      const moving = /^\/api\/campaigns\/move$|^\/api\/campaigns\/enrollments\/[0-9a-f]{24}\/exit$/.test(path)
      if (moving) {
        // Out of one campaign (the exit) and, for a move, into another: with a
        // campaign picked, either side counts for that campaign.
        if (c.action === 'update' && (c.fields || []).includes('status')) bump(op.user, 'movedRemoved')
        else if (campaign && c.action === 'create') bump(op.user, 'movedRemoved')
        continue
      }
      if (c.action === 'create') bump(op.user, 'addedToCampaign')
    }
  }

  /* Whose contacts changed hands, whoever did it: the new owner gets
     "Assigned to", the old owner "Reassigned from". Each contact counts
     once per person per direction. */
  const ownerChanges = await AuditChange.find({ at: { $gte: from, $lte: to }, model: 'Contact', action: 'update', fields: 'owner' })
    .select('op entityId before.owner after.owner at').limit(50000).lean()
  const ownerOps = new Map((await AuditOp.find({ _id: { $in: [...new Set(ownerChanges.map((c) => String(c.op)))] } })
    .select('kind userName user').lean()).map((o) => [String(o._id), o]))
  const userNames = new Map()
  const ownerIds = new Set()
  for (const c of ownerChanges) { if (c.before?.owner) ownerIds.add(String(c.before.owner)); if (c.after?.owner) ownerIds.add(String(c.after.owner)) }
  for (const u of await User.find({ _id: { $in: [...ownerIds] } }).select('name').lean()) userNames.set(String(u._id), u.name)
  const who = (id) => (id ? userNames.get(String(id)) || 'Unknown' : 'Unassigned')
  const onlyUser = req.query.user ? String(req.query.user) : null
  for (const c of ownerChanges) {
    const op = ownerOps.get(String(c.op))
    if (!op || op.kind !== 'change') continue
    if (campContacts && !campContacts.has(String(c.entityId))) continue
    const fromId = c.before?.owner ? String(c.before.owner) : ''
    const toId = c.after?.owner ? String(c.after.owner) : ''
    if (fromId === toId) continue
    current = `owner:${c.entityId}`
    currentContact = ''
    describe = (group) => ({
      id: String(c._id), at: c.at, by: op.userName || '', model: 'Contact', contact: String(c.entityId), group,
      ownerFrom: who(fromId), ownerTo: who(toId),
    })
    if (toId && (!onlyUser || onlyUser === toId)) {
      bump(toId, 'assignedTo')
      note(toId, 'assignedTo', `From ${who(fromId)}`)
    }
    if (fromId && (!onlyUser || onlyUser === fromId)) {
      bump(fromId, 'reassignedFrom')
      note(fromId, 'reassignedFrom', `To ${who(toId)}`)
    }
  }

  const detailOut = new Map()
  for (const [k, d] of details) {
    detailOut.set(k, Object.fromEntries(Object.entries(d).map(([g, m]) => [g,
      [...m.entries()].map(([label, n]) => ({ label, n })).sort((a, b) => b.n - a.n || a.label.localeCompare(b.label))])))
  }
  const workedCount = new Map([...worked.entries()].map(([k, set]) => [k, set.size]))
  const bulkCount = new Map([...bulkBy.entries()].map(([k, g]) => [k, Object.fromEntries(Object.entries(g).map(([grp, set]) => [grp, set.size]))]))
  return { per, details: detailOut, entries, valueLabel, statusLine, workedCount, bulkCount }
}

/* Turns a collected change into one readable line for the detail list. */
const EDIT_GROUPS = new Set(['contactsEdited', 'edit_nameTitle', 'edit_emailPhone', 'edit_company', 'edit_linkedin', 'edit_custom', 'edit_other'])
const STATUS_GROUPS = new Set(['statusChanged', 'status_contact', 'status_email', 'status_dnc', 'status_lostNurture'])
function changeText(e, campaignNames, valueLabel, statusLine) {
  const camp = (id) => campaignNames.get(String(id)) || 'a campaign'
  if (e.group === 'assignedTo' || e.group === 'reassignedFrom') return `Owner: ${e.ownerFrom} → ${e.ownerTo}`
  if (e.group === 'contactsCreated') return 'Contact created'
  if (e.group === 'imported') return e.action === 'create' ? 'Imported (new contact)' : 'Updated by an import'
  if (e.group === 'addedToCampaign') return `Added to ${camp(e.campaign)}`
  if (e.group === 'movedRemoved') {
    if (e.action === 'create') return `Moved into ${camp(e.campaign)}`
    return `Taken out of ${camp(e.campaign || e.before?.campaign)}${/\/move$/.test(e.path || '') ? ' (moved)' : ''}`
  }
  const show = (f, v) => {
    if (f === 'customFields') return null
    const out = valueLabel(f, v)
    return out
  }
  const fields = e.fields.filter((f) => {
    if (e.group === 'contactsEdited') return !STATUS_PART[f]
    if (e.group === 'statusChanged') return !!STATUS_PART[f]
    if (EDIT_GROUPS.has(e.group)) return (EDIT_PART[f] || 'edit_other') === e.group
    if (STATUS_GROUPS.has(e.group)) return STATUS_PART[f] === e.group
    return true
  })
  return fields.map((f) => {
    if (STATUS_PART[f]) return statusLine(f, e.before?.[f], e.after?.[f])
    if (f === 'customFields') {
      const keys = [...new Set([...Object.keys(e.before?.customFields || {}), ...Object.keys(e.after?.customFields || {})])]
        .filter((k) => JSON.stringify(e.before?.customFields?.[k]) !== JSON.stringify(e.after?.customFields?.[k]))
      return keys.length ? keys.map((k) => `${k}: ${valueLabel(k, e.before?.customFields?.[k])} → ${valueLabel(k, e.after?.customFields?.[k])}`).join('; ') : 'Custom fields'
    }
    return `${FIELD_LABEL[f] || f}: ${show(f, e.before?.[f])} → ${show(f, e.after?.[f])}`
  }).join('; ') || 'Updated'
}

/* The changes behind one number in Other work. Needs "See report details"
   (admins always have it); it does not give access to the Activity log. */
router.get('/other-work/entries', async (req, res) => {
  if (!req.can('reports.viewDetails')) return res.status(403).json({ error: 'You need the "See report details" permission to see this list.' })
  if (!req.can('reports.viewTeam') && String(req.query.user) !== String(req.user._id)) {
    return res.status(403).json({ error: 'You can only see your own details.' })
  }
  const group = String(req.query.group || '')
  if (!WORK_GROUPS.includes(group)) return res.status(400).json({ error: 'Unknown column' })
  if (!/^[0-9a-f]{24}$/i.test(String(req.query.user || ''))) return res.status(400).json({ error: 'Pick a person' })
  const { from, to } = range(req)
  const forUser = String(req.query.user)
  const { entries, valueLabel, statusLine } = await otherWork(req, from, to, { user: forUser, group })

  const contactIds = [...new Set(entries.map((e) => e.contact).filter((id) => /^[0-9a-f]{24}$/i.test(id)))]
  const enrolIds = entries.filter((e) => e.enrollment && !e.contact).map((e) => e.enrollment)
  const enrols = enrolIds.length ? await Enrollment.find({ _id: { $in: enrolIds } }).select('contact campaign').lean() : []
  const enrolMap = new Map(enrols.map((x) => [String(x._id), x]))
  for (const e of entries) {
    if (!e.contact && e.enrollment && enrolMap.get(e.enrollment)) {
      e.contact = String(enrolMap.get(e.enrollment).contact)
      e.campaign = e.campaign || String(enrolMap.get(e.enrollment).campaign)
    }
  }
  const allContactIds = [...new Set([...contactIds, ...entries.map((e) => e.contact).filter(Boolean)])]
  const contacts = await Contact.find({ _id: { $in: allContactIds } }).select('firstName lastName companyName').lean()
  const contactName = new Map(contacts.map((c) => [String(c._id), { name: [c.firstName, c.lastName].filter(Boolean).join(' ') || '(no name)', company: c.companyName || '' }]))
  const campaignIds = [...new Set(entries.flatMap((e) => [e.campaign, e.before?.campaign]).filter(Boolean).map(String))]
  const campaignNames = new Map((await Campaign.find({ _id: { $in: campaignIds } }).select('name').lean()).map((c) => [String(c._id), c.name]))

  entries.sort((a, b) => new Date(b.at) - new Date(a.at))
  const rows = entries.slice(0, 500).map((e) => ({
    at: e.at,
    by: e.by,
    contactId: e.contact || null,
    contact: contactName.get(e.contact)?.name || (e.contact ? 'Deleted contact' : '—'),
    company: contactName.get(e.contact)?.company || '',
    change: changeText(e, campaignNames, valueLabel, statusLine),
    bulk: !!e.bulk,
  }))
  res.json({ rows, total: entries.length, contacts: new Set(entries.map((e) => e.contact)).size, truncated: entries.length > 500 })
})

router.get('/other-work', async (req, res) => {
  if (!req.can('reports.viewTeam')) req.query.user = req.user._id.toString()
  const { from, to } = range(req)
  const { per, details, workedCount, bulkCount } = await otherWork(req, from, to)
  const names = new Map((await User.find({ _id: { $in: [...per.keys()] } }).select('name role').lean()).map((u) => [String(u._id), u]))
  const rows = [...per.entries()]
    .map(([user, g]) => ({
      user, name: names.get(user)?.name || 'Unknown', role: names.get(user)?.role || '', ...g,
      total: workedCount.get(user) || 0,
      bulk: bulkCount.get(user) || {},
      details: details.get(user) || {},
    }))
    .filter((r) => WORK_TOTAL.some((k) => r[k] > 0) || r.assignedTo > 0 || r.reassignedFrom > 0)
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
  res.json({ rows, groups: WORK_GROUPS, campaignFiltered: !!req.query.campaign })
})

router.get('/reps', async (req, res) => {
  if (!req.can('reports.viewTeam')) {
    // Without team visibility you still get your own row — a rep should be
    // able to see their own numbers without being able to see everyone's.
    req.query.user = req.user._id.toString()
  }
  const { from, to } = range(req)
  const userFilter = req.query.user ? { user: oid(req.query.user) } : {}
  // Campaign filter: activity and tasks from that campaign only. Owns and
  // Owned reached are about each person's whole book, so they are not filtered.
  const campFilter = campaignMatch(req)

  const users = await User.find(
    req.query.user ? { _id: req.query.user } : { active: true }
  ).select('name email role timezone').lean()

  const activity = await Activity.aggregate([
    { $match: { createdAt: { $gte: from, $lte: to }, type: { $in: TOUCH_TYPES }, ...userFilter, ...campFilter } },
    {
      $group: {
        _id: { user: '$user', channel: '$channel' },
        n: { $sum: 1 },
        contacts: { $addToSet: '$contact' },
      },
    },
  ])

  const meetings = await Activity.aggregate([
    {
      $match: {
        createdAt: { $gte: from, $lte: to },
        ...userFilter,
        ...campFilter,
        $or: [{ 'meta.to': { $in: await meetingStatuses() } }, { outcome: 'meeting_booked' }],
      },
    },
    { $group: { _id: '$user', contacts: { $addToSet: '$contact' } } },
    { $project: { n: { $size: '$contacts' } } },
  ])
  const meetingsBy = new Map(meetings.map((m) => [String(m._id), m.n]))

  // Lead scraping done in range: counted on its own, never as a touch.
  const scraped = await Activity.aggregate([
    { $match: { createdAt: { $gte: from, $lte: to }, type: 'lead_scraped', ...userFilter, ...campFilter } },
    { $group: { _id: '$user', n: { $sum: 1 }, found: { $sum: { $cond: [{ $in: ['$outcome', ['found', 'partly_found']] }, 1, 0] } } } },
  ])
  const scrapedBy = new Map(scraped.map((x) => [String(x._id), x]))

  /* Same definition of overdue as My Day: open, due before today began, and
     not in a paused campaign (paused work is hidden from My Day until the
     campaign is switched back on). Paused ones are counted separately. */
  const dayStart = startOfDay(reportTz(req))
  const pausedIds = await Campaign.find({ active: false }).distinct('_id')
  const overdueBase = { status: 'pending', dueAt: { $lt: dayStart }, ...campFilter }
  const NONE = { _id: null } // matches nothing
  const pickedIsPaused = !!campFilter.campaign && pausedIds.some((id) => String(id) === String(campFilter.campaign))
  const liveOnly = campFilter.campaign ? (pickedIsPaused ? NONE : {}) : (pausedIds.length ? { campaign: { $nin: pausedIds } } : {})
  const pausedOnly = campFilter.campaign ? (pickedIsPaused ? {} : NONE) : (pausedIds.length ? { campaign: { $in: pausedIds } } : NONE)
  const [overdue, overduePaused, completed, owned] = await Promise.all([
    Task.aggregate([
      { $match: { ...overdueBase, ...liveOnly } },
      { $group: { _id: '$assignedTo', n: { $sum: 1 } } },
    ]),
    Task.aggregate([
      { $match: { ...overdueBase, ...pausedOnly } },
      { $group: { _id: '$assignedTo', n: { $sum: 1 } } },
    ]),
    Task.aggregate([
      { $match: { status: 'done', completedAt: { $gte: from, $lte: to }, ...campFilter } },
      { $group: { _id: '$completedBy', n: { $sum: 1 } } },
    ]),
    Contact.aggregate([{ $group: { _id: '$owner', n: { $sum: 1 } } }]),
  ])

  // Won and lost are deal outcomes. Reading them off a contact status would
  // be reading a field that no longer exists.
  const dealOutcomes = await Deal.aggregate([
    {
      $match: {
        status: { $in: ['won', 'lost'] },
        $or: [{ wonAt: { $gte: from, $lte: to } }, { lostAt: { $gte: from, $lte: to } }],
        ...(req.query.user ? { owner: oid(req.query.user) } : {}),
      },
    },
    {
      $group: {
        _id: { owner: '$owner', status: '$status' },
        n: { $sum: 1 },
        tcvUsd: { $sum: '$tcvUsd' },
      },
    },
  ])
  const wonBy = new Map()
  const lostBy = new Map()
  const wonValueBy = new Map()
  for (const r of dealOutcomes) {
    const key = String(r._id.owner)
    if (r._id.status === 'won') {
      wonBy.set(key, r.n)
      wonValueBy.set(key, Math.round(r.tcvUsd * 100) / 100)
    } else lostBy.set(key, r.n)
  }

  const openByOwner = new Map(
    (await Deal.aggregate([
      { $match: { status: 'open' } },
      { $group: { _id: '$owner', n: { $sum: 1 }, tcvUsd: { $sum: '$tcvUsd' } } },
    ])).map((r) => [String(r._id), r])
  )

  /* Of each person's contacts, how many anyone has reached so far (a logged
     call, LinkedIn step or sent email by any user, at any time). */
  const everTouched = await Activity.distinct('contact', { type: { $in: TOUCH_TYPES } })
  const reachedOwned = []
  for (let i = 0; i < everTouched.length; i += 5000) {
    reachedOwned.push(...await Contact.aggregate([
      { $match: { _id: { $in: everTouched.slice(i, i + 5000) } } },
      { $group: { _id: '$owner', n: { $sum: 1 } } },
    ]))
  }
  const reachedBy = new Map()
  for (const r of reachedOwned) reachedBy.set(String(r._id), (reachedBy.get(String(r._id)) || 0) + r.n)

  /* Responses and lead-scraping results per person, counted the same way as
     the Channels report: a call conversation, a LinkedIn reply recorded on the
     task, or a reply logged by hand (auto-replies and bounces left out). */
  const resultRows = await Activity.aggregate([
    { $match: { createdAt: { $gte: from, $lte: to }, type: { $in: ['reply_logged', 'call_logged', 'linkedin_action', 'lead_scraped'] }, ...userFilter, ...campFilter } },
    { $group: { _id: { user: '$user', type: '$type', outcome: '$outcome', replyType: '$meta.replyType' }, n: { $sum: 1 } } },
  ])
  const resultsBy = new Map()
  for (const { _id: g, n } of resultRows) {
    const k = String(g.user)
    const r = resultsBy.get(k) || { responses: 0, positive: 0, full: 0, partly: 0, none: 0, accepted: 0 }
    resultsBy.set(k, r)
    if ((g.type === 'linkedin_action' && g.outcome === 'invite_accepted') || (g.type === 'reply_logged' && g.replyType === 'invite_accepted')) r.accepted += n
    if (g.type === 'lead_scraped') {
      if (g.outcome === 'found') r.full += n
      else if (g.outcome === 'partly_found') r.partly += n
      else r.none += n
      continue
    }
    const key = g.type === 'reply_logged' ? (g.replyType || '') : (g.outcome || '')
    const isResponse = g.type === 'call_logged' ? CALL_CONVERSATION.has(key)
      : g.type === 'linkedin_action' ? /^replied_/.test(key)
        : !NOT_A_RESPONSE.has(key)
    if (!isResponse) continue
    r.responses += n
    if (POSITIVE_REPLY.has(key)) r.positive += n
  }

  // Attempts due in the range per person, and what became of them.
  const dueBy = (await dueBreakdown({ from, to, campaignFilter: campFilter, userId: req.query.user || null })).byUser

  /* Open tasks assigned to each person right now, split like My Day:
     overdue, due today, upcoming — and those on paused campaigns. */
  const dayEnd = startOfDay(reportTz(req), 1)
  const pausedSet = new Set(pausedIds.map(String))
  const openBy = new Map()
  const openTasks = await Task.find({ status: 'pending', assignedTo: { $ne: null }, ...campFilter, ...(req.query.user ? { assignedTo: oid(req.query.user) } : {}) })
    .select('assignedTo dueAt campaign').lean()
  for (const t of openTasks) {
    const k = String(t.assignedTo)
    const o = openBy.get(k) || { total: 0, overdue: 0, today: 0, upcoming: 0, paused: 0 }
    openBy.set(k, o)
    o.total++
    const due = t.dueAt ? new Date(t.dueAt) : new Date(0)
    if (t.campaign && pausedSet.has(String(t.campaign))) o.paused++
    else if (due < dayStart) o.overdue++
    else if (due < dayEnd) o.today++
    else o.upcoming++
  }

  // Tasks worked in the period (done, skipped, snoozed, claimed / put back).
  const worked = new Map((await tasksWorked(req, from, to)).totals.map((t) => [t.user, t]))

  const map = (rows, key = '_id') => new Map(rows.map((r) => [String(r[key]), r.n]))
  const overdueBy = map(overdue)
  const overduePausedBy = map(overduePaused)
  const completedBy = map(completed)
  const ownedBy = map(owned)

  const rows = users.map((u) => {
    const key = String(u._id)
    const byChannel = { linkedin: 0, email: 0, call: 0 }
    let touched = new Set()
    for (const a of activity) {
      if (String(a._id.user) !== key) continue
      if (a._id.channel in byChannel) byChannel[a._id.channel] = a.n
      for (const l of a.contacts) touched.add(String(l))
    }
    const totalTouches = byChannel.linkedin + byChannel.email + byChannel.call
    const booked = meetingsBy.get(key) || 0
    return {
      user: { id: u._id, name: u.name, email: u.email, role: u.role, timezone: u.timezone },
      touches: totalTouches,
      byChannel,
      contactsTouched: touched.size,
      tasksCompleted: completedBy.get(key) || 0,
      tasksOverdue: overdueBy.get(key) || 0,
      tasksOverduePaused: overduePausedBy.get(key) || 0,
      meetingsBooked: booked,
      contactsOwned: ownedBy.get(key) || 0,
      ownedReached: reachedBy.get(key) || 0,
      scraped: scrapedBy.get(key)?.n || 0,
      tasksWorked: worked.get(key)?.worked || 0,
      tasksDone: worked.get(key)?.done || 0,
      tasksSkipped: worked.get(key)?.skipped || 0,
      tasksSnoozed: worked.get(key)?.snoozed || 0,
      tasksClaimed: worked.get(key)?.claimed || 0,
      activeDays: worked.get(key)?.activeDays || 0,
      scrapedFound: scrapedBy.get(key)?.found || 0,
      responses: resultsBy.get(key)?.responses || 0,
      responsesPositive: resultsBy.get(key)?.positive || 0,
      scrapedFull: resultsBy.get(key)?.full || 0,
      scrapedPartly: resultsBy.get(key)?.partly || 0,
      scrapedNone: resultsBy.get(key)?.none || 0,
      open: openBy.get(key) || { total: 0, overdue: 0, today: 0, upcoming: 0, paused: 0 },
      due: dueBy.get(key) || { due: 0, done: 0, skipped: 0, stopped: 0, open: 0, failed: 0 },
      linkedinAccepted: resultsBy.get(key)?.accepted || 0,
      dealsWon: wonBy.get(key) || 0,
      dealsLost: lostBy.get(key) || 0,
      wonValueUsd: wonValueBy.get(key) || 0,
      openDeals: openByOwner.get(key)?.n || 0,
      openPipelineUsd: Math.round((openByOwner.get(key)?.tcvUsd || 0) * 100) / 100,
      winRate: (wonBy.get(key) || 0) + (lostBy.get(key) || 0)
        ? Math.round(((wonBy.get(key) || 0) / ((wonBy.get(key) || 0) + (lostBy.get(key) || 0))) * 1000) / 10
        : null,
      touchesPerMeeting: booked ? Math.round((totalTouches / booked) * 10) / 10 : null,
      conversionRate: touched.size ? Math.round((booked / touched.size) * 1000) / 10 : null,
    }
  })

  rows.sort((a, b) => b.meetingsBooked - a.meetingsBooked || b.touches - a.touches)
  res.json({ range: { from, to }, rows })
})

/* ==================================================================== */
/* 4. Campaign scoreboard over time                                      */
/* ==================================================================== */
router.get('/scoreboard', async (req, res) => {
  const { from, to } = range(req)
  const unit = req.query.unit === 'day' ? 'day' : 'week'
  const contactIds = await visibleContactIds(req)
  const campaignFilter = campaignMatch(req)

  const match = withContactScope(
    { createdAt: { $gte: from, $lte: to }, ...campaignFilter },
    contactIds
  )

  const series = await Activity.aggregate([
    {
      $match: {
        ...match,
        type: {
          $in: [...TOUCH_TYPES, 'reply_logged', 'campaign_enrolled', 'status_change'],
        },
      },
    },
    {
      $group: {
        _id: {
          bucket: { $dateTrunc: { date: '$createdAt', unit, startOfWeek: 'monday', timezone: reportTz(req) } },
          type: '$type',
        },
        n: { $sum: 1 },
        booked: { $sum: { $cond: [{ $in: ['$meta.to', await meetingStatuses()] }, 1, 0] } },
        won: { $sum: { $cond: [{ $eq: ['$meta.to', 'won'] }, 1, 0] } },
      },
    },
    { $sort: { '_id.bucket': 1 } },
  ])

  const buckets = new Map()
  for (const row of series) {
    const key = row._id.bucket.toISOString()
    const b = buckets.get(key) || {
      bucket: row._id.bucket, added: 0, touches: 0, replies: 0, meetings: 0, won: 0,
    }
    if (row._id.type === 'campaign_enrolled') b.added += row.n
    else if (row._id.type === 'reply_logged') b.replies += row.n
    else if (row._id.type === 'status_change') {
      b.meetings += row.booked
      b.won += row.won
    } else b.touches += row.n
    buckets.set(key, b)
  }

  const perCampaign = await Enrollment.aggregate([
    { $match: withContactScope({ createdAt: { $gte: from, $lte: to } }, contactIds) },
    { $group: { _id: { campaign: '$campaign', status: '$status' }, n: { $sum: 1 } } },
  ])
  const campaigns = await Campaign.find().select('name stages active').lean()
  const campMap = new Map(campaigns.map((c) => [String(c._id), c]))
  const totals = new Map()
  for (const row of perCampaign) {
    const key = String(row._id.campaign)
    const entry = totals.get(key) || {
      id: key,
      name: campMap.get(key)?.name || '(deleted)',
      active: campMap.get(key)?.active ?? false,
      stageCount: campMap.get(key)?.stages?.length || 0,
      enrolled: 0, running: 0, completed: 0, exited: 0,
    }
    entry[row._id.status === 'active' ? 'running' : row._id.status] = row.n
    entry.enrolled += row.n
    totals.set(key, entry)
  }

  const [queued, sentCount] = await Promise.all([
    OutboxMessage.countDocuments({ status: 'queued' }),
    OutboxMessage.countDocuments({ status: 'sent', sentAt: { $gte: from, $lte: to } }),
  ])

  res.json({
    range: { from, to },
    unit,
    series: [...buckets.values()].sort((a, b) => a.bucket - b.bucket),
    campaigns: [...totals.values()].sort((a, b) => b.enrolled - a.enrolled),
    emails: { queued, sent: sentCount },
  })
})

/* ==================================================================== */
/* 5. Pipeline — where the money is, and where deals die                */
/* ==================================================================== */
router.get('/pipeline', async (req, res) => {
  const { from, to } = range(req)
  const settings = await getSettings()
  const stages = stageList(settings)
  const openStages = stages.filter((s) => s.type === 'open')

  const scope = {}
  if (req.query.owner) scope.owner = oid(req.query.owner)

  const [open, closed] = await Promise.all([
    Deal.find({ ...scope, status: 'open' }).select('stage probability tcvUsd mrrUsd stageEnteredAt forecastCategory createdAt').lean(),
    Deal.find({
      ...scope,
      status: { $in: ['won', 'lost'] },
      $or: [{ wonAt: { $gte: from, $lte: to } }, { lostAt: { $gte: from, $lte: to } }],
    }).select('status tcvUsd mrrUsd lostReason createdAt wonAt lostAt stageHistory').lean(),
  ])

  const now = Date.now()
  const byStage = new Map(openStages.map((s) => [s.key, {
    key: s.key, name: s.name, probability: s.probability, color: s.color,
    count: 0, tcvUsd: 0, mrrUsd: 0, weightedUsd: 0, ageDays: [],
  }]))
  for (const d of open) {
    const row = byStage.get(d.stage)
    if (!row) continue
    row.count++
    row.tcvUsd += d.tcvUsd || 0
    row.mrrUsd += d.mrrUsd || 0
    if (d.forecastCategory !== 'omitted') {
      row.weightedUsd += (d.tcvUsd || 0) * ((d.probability || 0) / 100)
    }
    row.ageDays.push(Math.max(0, Math.round((now - new Date(d.stageEnteredAt).getTime()) / 86400000)))
  }

  const stageRows = [...byStage.values()].map((r) => {
    const ages = r.ageDays.sort((a, b) => a - b)
    return {
      key: r.key, name: r.name, probability: r.probability, color: r.color,
      count: r.count,
      tcvUsd: Math.round(r.tcvUsd * 100) / 100,
      mrrUsd: Math.round(r.mrrUsd * 100) / 100,
      weightedUsd: Math.round(r.weightedUsd * 100) / 100,
      avgDealUsd: r.count ? Math.round((r.tcvUsd / r.count) * 100) / 100 : 0,
      // Median, not mean: one deal parked for a year should not make a healthy
      // stage look stale.
      medianAgeDays: ages.length ? ages[Math.floor(ages.length / 2)] : null,
      stalest: ages.length ? ages[ages.length - 1] : null,
    }
  })

  /* Stage conversion, cohort-style from stageHistory: of the deals that ever
   * reached this stage, how many went on to be won. Counting what sits in each
   * stage now would flatter a pipeline that has simply stopped moving. */
  const allDeals = await Deal.find(scope).select('stageHistory status createdAt wonAt lostAt tcvUsd').lean()
  const reached = new Map(openStages.map((s) => [s.key, { reached: 0, won: 0 }]))
  for (const d of allDeals) {
    const seen = new Set((d.stageHistory || []).map((h) => h.stage))
    for (const key of seen) {
      const row = reached.get(key)
      if (!row) continue
      row.reached++
      if (d.status === 'won') row.won++
    }
  }
  const conversion = openStages.map((s) => {
    const r = reached.get(s.key) || { reached: 0, won: 0 }
    return {
      key: s.key, name: s.name, reached: r.reached, won: r.won,
      winRate: r.reached ? Math.round((r.won / r.reached) * 1000) / 10 : null,
    }
  })

  const won = closed.filter((d) => d.status === 'won')
  const lost = closed.filter((d) => d.status === 'lost')
  const cycleDays = won
    .map((d) => Math.round((new Date(d.wonAt) - new Date(d.createdAt)) / 86400000))
    .filter((n) => Number.isFinite(n) && n >= 0)
    .sort((a, b) => a - b)

  const lossReasons = {}
  for (const d of lost) {
    const key = d.lostReason || 'Not recorded'
    lossReasons[key] = (lossReasons[key] || 0) + 1
  }

  res.json({
    range: { from, to },
    reportingCurrency: settings.reportingCurrency || 'USD',
    stages: stageRows,
    conversion,
    totals: {
      openCount: open.length,
      openTcvUsd: Math.round(stageRows.reduce((s, r) => s + r.tcvUsd, 0) * 100) / 100,
      weightedUsd: Math.round(stageRows.reduce((s, r) => s + r.weightedUsd, 0) * 100) / 100,
      openMrrUsd: Math.round(stageRows.reduce((s, r) => s + r.mrrUsd, 0) * 100) / 100,
    },
    closed: {
      wonCount: won.length,
      lostCount: lost.length,
      wonTcvUsd: Math.round(won.reduce((s, d) => s + (d.tcvUsd || 0), 0) * 100) / 100,
      wonMrrUsd: Math.round(won.reduce((s, d) => s + (d.mrrUsd || 0), 0) * 100) / 100,
      lostTcvUsd: Math.round(lost.reduce((s, d) => s + (d.tcvUsd || 0), 0) * 100) / 100,
      winRate: won.length + lost.length ? Math.round((won.length / (won.length + lost.length)) * 1000) / 10 : null,
      avgWonUsd: won.length ? Math.round((won.reduce((s, d) => s + (d.tcvUsd || 0), 0) / won.length) * 100) / 100 : 0,
      medianCycleDays: cycleDays.length ? cycleDays[Math.floor(cycleDays.length / 2)] : null,
      lossReasons: Object.entries(lossReasons).map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n),
    },
  })
})

/* ==================================================================== */
/* 6. Forecast — weighted maths and what reps actually commit to        */
/* ==================================================================== */
router.get('/forecast', async (req, res) => {
  const settings = await getSettings()
  const months = Math.min(12, Math.max(1, parseInt(req.query.months, 10) || 6))
  const scope = {}
  if (req.query.owner) scope.owner = oid(req.query.owner)

  const start = new Date()
  start.setDate(1)
  start.setHours(0, 0, 0, 0)
  const end = new Date(start)
  end.setMonth(end.getMonth() + months)

  const [open, wonInRange] = await Promise.all([
    Deal.find({ ...scope, status: 'open', expectedCloseDate: { $gte: start, $lt: end } })
      .select('expectedCloseDate tcvUsd mrrUsd probability forecastCategory owner name company stage')
      .populate('company', 'name').populate('owner', 'name').lean(),
    Deal.find({ ...scope, status: 'won', wonAt: { $gte: start, $lt: end } })
      .select('wonAt tcvUsd mrrUsd').lean(),
  ])

  const buckets = []
  for (let i = 0; i < months; i++) {
    const monthStart = new Date(start)
    monthStart.setMonth(monthStart.getMonth() + i)
    buckets.push({
      month: monthStart.toISOString().slice(0, 7),
      monthStart,
      count: 0, tcvUsd: 0, mrrUsd: 0, weightedUsd: 0,
      commitUsd: 0, bestCaseUsd: 0, pipelineUsd: 0, omittedUsd: 0,
      wonUsd: 0,
    })
  }
  const indexOf = (date) => {
    const d = new Date(date)
    return (d.getFullYear() - start.getFullYear()) * 12 + (d.getMonth() - start.getMonth())
  }

  for (const d of open) {
    const i = indexOf(d.expectedCloseDate)
    if (i < 0 || i >= buckets.length) continue
    const b = buckets[i]
    b.count++
    b.tcvUsd += d.tcvUsd || 0
    b.mrrUsd += d.mrrUsd || 0
    if (d.forecastCategory !== 'omitted') {
      b.weightedUsd += (d.tcvUsd || 0) * ((d.probability || 0) / 100)
    }
    if (d.forecastCategory === 'commit') b.commitUsd += d.tcvUsd || 0
    else if (d.forecastCategory === 'best_case') b.bestCaseUsd += d.tcvUsd || 0
    else if (d.forecastCategory === 'omitted') b.omittedUsd += d.tcvUsd || 0
    else b.pipelineUsd += d.tcvUsd || 0
  }
  for (const d of wonInRange) {
    const i = indexOf(d.wonAt)
    if (i >= 0 && i < buckets.length) buckets[i].wonUsd += d.tcvUsd || 0
  }

  const r2 = (n) => Math.round(n * 100) / 100
  for (const b of buckets) {
    b.tcvUsd = r2(b.tcvUsd); b.mrrUsd = r2(b.mrrUsd); b.weightedUsd = r2(b.weightedUsd)
    b.commitUsd = r2(b.commitUsd); b.bestCaseUsd = r2(b.bestCaseUsd)
    b.pipelineUsd = r2(b.pipelineUsd); b.omittedUsd = r2(b.omittedUsd); b.wonUsd = r2(b.wonUsd)
  }

  // Deals with no close date are invisible to a forecast — say how many.
  const undated = await Deal.countDocuments({ ...scope, status: 'open', expectedCloseDate: null })
  const overdue = await Deal.countDocuments({
    ...scope, status: 'open', expectedCloseDate: { $ne: null, $lt: start },
  })

  res.json({
    reportingCurrency: settings.reportingCurrency || 'USD',
    months, start, end, buckets,
    undated,
    overdue,
    note:
      'Weighted = value x stage probability, excluding Omitted. Commit / Best case are what reps say they will land, which is a different claim from the statistical weighting — read them together, not instead of each other.',
  })
})

/* ---- Small headline numbers for the dashboard strip ---- */
router.get('/summary', async (req, res) => {
  const { from, to } = range(req)
  const contactIds = await visibleContactIds(req)
  const contactFilter = contactIds ? { _id: { $in: contactIds } } : {}

  const dealScope = req.can('reports.viewTeam') ? {} : { owner: req.user._id }
  const [totalContacts, newContacts, activeEnrollments, touches, meetings, dnc, openDeals, wonDeals] = await Promise.all([
    Contact.countDocuments(contactFilter),
    Contact.countDocuments({ ...contactFilter, createdAt: { $gte: from, $lte: to } }),
    Enrollment.countDocuments(
      contactIds ? { status: 'active', contact: { $in: contactIds } } : { status: 'active' }
    ),
    Activity.countDocuments(
      withContactScope({ type: { $in: TOUCH_TYPES }, createdAt: { $gte: from, $lte: to } }, contactIds)
    ),
    Activity.countDocuments(
      withContactScope(
        {
          createdAt: { $gte: from, $lte: to },
          $or: [{ 'meta.to': { $in: await meetingStatuses() } }, { outcome: 'meeting_booked' }],
        },
        contactIds
      )
    ),
    Contact.countDocuments({ ...contactFilter, doNotContact: true }),
    Deal.aggregate([
      { $match: { ...dealScope, status: 'open' } },
      {
        $group: {
          _id: null, count: { $sum: 1 }, tcvUsd: { $sum: '$tcvUsd' }, mrrUsd: { $sum: '$mrrUsd' },
          weightedUsd: {
            $sum: {
              $cond: [
                { $ne: ['$forecastCategory', 'omitted'] },
                { $multiply: ['$tcvUsd', { $divide: ['$probability', 100] }] }, 0,
              ],
            },
          },
        },
      },
    ]),
    Deal.aggregate([
      { $match: { ...dealScope, status: 'won', wonAt: { $gte: from, $lte: to } } },
      { $group: { _id: null, count: { $sum: 1 }, tcvUsd: { $sum: '$tcvUsd' }, mrrUsd: { $sum: '$mrrUsd' } } },
    ]),
  ])

  const settings = await getSettings()
  const r2 = (n) => Math.round((n || 0) * 100) / 100
  // Attempts due in the range (calls, LinkedIn, emails) and how many were completed.
  const dueAll = Object.values((await dueBreakdown({ from, to, contactIds })).byChannel)
    .reduce((t, d) => ({ due: t.due + d.due, done: t.done + d.done }), { due: 0, done: 0 })

  res.json({
    range: { from, to },
    reportingCurrency: settings.reportingCurrency || 'USD',
    totalContacts, newContacts, activeEnrollments, touches, meetings, doNotContact: dnc,
    attemptsDue: dueAll.due, attemptsCompleted: dueAll.done,
    pipeline: {
      openCount: openDeals[0]?.count || 0,
      tcvUsd: r2(openDeals[0]?.tcvUsd),
      mrrUsd: r2(openDeals[0]?.mrrUsd),
      weightedUsd: r2(openDeals[0]?.weightedUsd),
    },
    won: {
      count: wonDeals[0]?.count || 0,
      tcvUsd: r2(wonDeals[0]?.tcvUsd),
      mrrUsd: r2(wonDeals[0]?.mrrUsd),
    },
  })
})

module.exports = router
