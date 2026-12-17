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
  const items = [] // every task / email counted, for the lists behind the numbers
  const add = (channel, who, bucket, kind, id) => {
    if (userId && String(who || '') !== String(userId)) return
    items.push({ kind, id, channel, bucket, who: who ? String(who) : '' })
    for (const t of [byChannel[channel], who ? (byUser.get(String(who)) || byUser.set(String(who), blank()).get(String(who))) : null]) {
      if (!t) continue
      t.due++
      t[bucket]++
    }
  }
  const TASK_BUCKET = { done: 'done', skipped: 'skipped', cancelled: 'stopped', pending: 'open' }
  const EMAIL_BUCKET = { sent: 'done', suppressed: 'skipped', cancelled: 'stopped', queued: 'open', failed: 'failed' }
  for (const t of tasks) add(t.channel, t.status === 'done' ? (t.completedBy || t.assignedTo) : t.assignedTo, TASK_BUCKET[t.status] || 'open', 'task', t._id)
  for (const m of emails) add('email', m.status === 'sent' ? (m.sentBy || m.assignedTo) : m.assignedTo, EMAIL_BUCKET[m.status] || 'open', 'email', m._id)
  return { byChannel, byUser, items }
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
async function linkedinConnectedMatch(contactMatch) {
  const defs = await CustomField.find({ object: 'contact' }).select('key label').lean()
  const def = defs.find((d) => /linked\s*in.*connect/i.test(d.key) || /linked\s*in.*connect/i.test(d.label || ''))
  if (!def) return null
  const yes = [true, 'Yes', 'yes', 'YES', 'Y', 'y', 'true', 'True', '1', 1]
  return { ...contactMatch, [`customFields.${def.key}`]: { $in: yes } }
}
async function linkedinConnectedCount(contactMatch) {
  const match = await linkedinConnectedMatch(contactMatch)
  return match ? Contact.countDocuments(match) : null
}
// Contacts the Channels report's "LinkedIn connected" counts (visible + picked campaigns).
async function connectedScope(contactIds, campaignFilter) {
  let m = contactIds ? { _id: { $in: contactIds } } : {}
  if (campaignFilter.campaign) {
    const inCampaign = await Enrollment.distinct('contact', campaignFilter)
    m = { ...m, _id: contactIds ? { $in: inCampaign.filter((id) => contactIds.some((c) => String(c) === String(id))) } : { $in: inCampaign } }
  }
  return m
}

/* Meetings booked in the range, one per contact (its first booking), each
   credited to a channel: booked on a call → call; otherwise the last outreach
   before the booking; none → unattributed. */
async function meetingAttribution(from, to, contactIds) {
  const bookings = await Activity.find({
    ...withContactScope({ createdAt: { $gte: from, $lte: to } }, contactIds),
    type: { $in: ['status_change', 'call_logged'] },
    $or: [{ 'meta.to': { $in: await meetingStatuses() } }, { outcome: 'meeting_booked' }],
  }).select('contact createdAt channel outcome').sort({ createdAt: 1 }).lean()
  const firstBooking = []
  const seenContact = new Set()
  for (const b of bookings) {
    const key = String(b.contact)
    if (seenContact.has(key)) continue
    seenContact.add(key)
    firstBooking.push(b)
  }
  // Those not booked on a call need the last outreach before the booking: ONE query for all.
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
  const meetingsBy = { linkedin: 0, email: 0, call: 0, unattributed: 0 }
  const list = []
  for (const b of firstBooking) {
    let ch
    if (b.outcome === 'meeting_booked' && b.channel) ch = b.channel
    else {
      let lastTouch = null
      for (const t of touchesBy.get(String(b.contact)) || []) { if (new Date(t.createdAt) <= new Date(b.createdAt)) lastTouch = t; else break }
      ch = lastTouch?.channel && meetingsBy[lastTouch.channel] !== undefined ? lastTouch.channel : 'unattributed'
    }
    if (b.outcome === 'meeting_booked' && b.channel) meetingsBy[ch] = (meetingsBy[ch] || 0) + 1
    else meetingsBy[ch] += 1
    list.push({ contact: b.contact, at: b.createdAt, channel: ch })
  }
  return { meetingsBy, list }
}

/* Open work right now (Channels report): pending call / LinkedIn / email /
   scraping tasks and queued emails, on visible contacts and picked campaigns.
   Same "overdue" as My Day: due before today began, in the report's timezone;
   work on paused campaigns gets its own line. */
const OPEN_LABEL = {
  overdue: { label: 'Overdue', extra: { order: 0, tone: 'bad' } },
  today: { label: 'Due today', extra: { order: 1 } },
  upcoming: { label: 'Upcoming', extra: { order: 2, tone: 'faint' } },
  paused: { label: 'On paused campaigns', extra: { order: 3, tone: 'faint' } },
}
async function openWorkItems(req, contactIds, campaignFilter) {
  const dayStart = startOfDay(reportTz(req))
  const dayEnd = startOfDay(reportTz(req), 1)
  const pausedSet = new Set((await Campaign.find({ active: false }).distinct('_id')).map(String))
  const openMatch = withContactScope({ ...campaignFilter }, contactIds)
  const [openTasks, openEmails] = await Promise.all([
    Task.find({ ...openMatch, status: 'pending', channel: { $in: [...OUTREACH, 'scrape'] } })
      .select('channel dueAt campaign assignedTo assignRole').lean(),
    OutboxMessage.find({ ...openMatch, status: 'queued' }).select('dueAt campaign assignedTo assignRole').lean(),
  ])
  const bucketOf = (w) => {
    const due = w.dueAt ? new Date(w.dueAt) : new Date(0)
    if (w.campaign && pausedSet.has(String(w.campaign))) return 'paused'
    if (due < dayStart) return 'overdue'
    if (due < dayEnd) return 'today'
    return 'upcoming'
  }
  return [
    ...openTasks.map((t) => ({ kind: 'task', id: t._id, channel: t.channel, bucket: bucketOf(t), unclaimed: !t.assignedTo && !!t.assignRole })),
    ...openEmails.map((m) => ({ kind: 'email', id: m._id, channel: 'email', bucket: bucketOf(m), unclaimed: !m.assignedTo && !!m.assignRole })),
  ]
}

/* Open tasks assigned to people right now (Per rep → Open work), split like
   My Day: overdue, due today, upcoming, and on paused campaigns. */
async function repOpenItems(req, campFilter) {
  const dayStart = startOfDay(reportTz(req))
  const dayEnd = startOfDay(reportTz(req), 1)
  const pausedSet = new Set((await Campaign.find({ active: false }).distinct('_id')).map(String))
  const tasks = await Task.find({ status: 'pending', assignedTo: { $ne: null }, ...campFilter, ...(req.query.user ? { assignedTo: oid(req.query.user) } : {}) })
    .select('assignedTo dueAt campaign').lean()
  return tasks.map((t) => {
    const due = t.dueAt ? new Date(t.dueAt) : new Date(0)
    const bucket = t.campaign && pausedSet.has(String(t.campaign)) ? 'paused' : due < dayStart ? 'overdue' : due < dayEnd ? 'today' : 'upcoming'
    return { kind: 'task', id: t._id, user: String(t.assignedTo), bucket, overdue: due < dayStart }
  })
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

/* Where one logged activity lands in the Channels report. `g` has the
 * activity's type, channel, outcome and reply type (meta.replyType). The
 * report, the Per rep table and the lists behind each number all use this,
 * so a list always holds exactly what its number counted.
 *   card        → which channel card (linkedin / email / call / scrape)
 *   touch       → a line under "Outreach done" (or Lead scraping results)
 *   notTouch    → listed under outreach but not counted (failed, blocked, bounced)
 *   response    → a line under "Responses" (positive marked)
 *   notResponse → listed under responses but not counted (auto-replies…)
 *   accepted    → a LinkedIn connection accepted */
function classifyActivity(g) {
  const type = g.type
  const card = type === 'email_sent' || type === 'email_failed' || type === 'email_suppressed' ? 'email'
    : type === 'lead_scraped' ? 'scrape' : g.channel
  const out = { card, touch: null, notTouch: null, response: null, notResponse: null, accepted: false }
  if (type === 'email_sent') { out.touch = { key: 'sent', label: 'Sent', order: 0 }; return out }
  if (type === 'email_failed') { out.notTouch = { key: 'failed', label: 'Failed to send' }; return out }
  if (type === 'email_suppressed') { out.notTouch = { key: 'blocked', label: 'Blocked (do not email)' }; return out }
  if (type === 'lead_scraped') {
    out.touch = { key: g.outcome || 'none', label: outcomeLabel('scrape', g.outcome) || 'No result recorded', order: { found: 0, partly_found: 1, not_found: 2 }[g.outcome] ?? 3 }
    return out
  }
  if (type === 'call_logged' || type === 'linkedin_action') {
    const label = outcomeLabel(card, g.outcome) || (card === 'linkedin' ? 'Done, no outcome recorded' : 'No result recorded')
    out.touch = { key: g.outcome || 'none', label, order: g.outcome ? 10 : 90 }
    const isResponse = card === 'call' ? CALL_CONVERSATION.has(g.outcome) : /^replied_/.test(g.outcome || '')
    if (isResponse) out.response = { key: g.outcome, label, positive: POSITIVE_REPLY.has(g.outcome) }
    out.accepted = type === 'linkedin_action' && g.outcome === 'invite_accepted'
    return out
  }
  if (type === 'reply_logged') {
    const key = g.replyType || ''
    const label = outcomeLabel(card, key) || 'Reply (type not recorded)'
    out.accepted = key === 'invite_accepted'
    if (NOT_A_RESPONSE.has(key)) {
      // Bounces belong with email results; auto-replies are not a person answering.
      if (key === 'bounced') out.notTouch = { key: 'bounced', label: 'Bounced' }
      else out.notResponse = { key, label }
      return out
    }
    out.response = { key: key || 'unknown', label, positive: POSITIVE_REPLY.has(key) }
  }
  return out
}

/* Per rep → Responses / LinkedIn accepted, for one activity (any channel):
   a call conversation, a LinkedIn reply recorded on the task, or a reply
   logged by hand (auto-replies and bounces left out). */
function repResult(g) {
  const key = g.type === 'reply_logged' ? (g.replyType || '') : (g.outcome || '')
  const accepted = (g.type === 'linkedin_action' && g.outcome === 'invite_accepted') || (g.type === 'reply_logged' && g.replyType === 'invite_accepted')
  if (!['reply_logged', 'call_logged', 'linkedin_action'].includes(g.type)) return { accepted: false, response: false, positive: false }
  const response = g.type === 'call_logged' ? CALL_CONVERSATION.has(key)
    : g.type === 'linkedin_action' ? /^replied_/.test(key)
      : !NOT_A_RESPONSE.has(key)
  return { accepted, response, positive: response && POSITIVE_REPLY.has(key) }
}

/* LinkedIn tasks done, split by what the step was: a connection invite or a
 * message (the campaign step's "connection invite" setting). Tasks that were
 * not a campaign step (or whose step no longer exists) are "other". */
const { EMAIL_STEP, emailStepTyper } = require('../lib/emailsteps')
const { snoozeLabel } = require('../lib/snooze')
const LI_SENT = [
  { key: 'invite', label: 'Invites sent', order: 0 },
  { key: 'message', label: 'Messages sent', order: 1 },
  { key: 'other', label: 'Not from a campaign step', order: 2 },
]
async function linkedinStepTyper() {
  const camps = await Campaign.find({}).select('stages.linkedinInvite stages.channel').lean()
  const byId = new Map(camps.map((c) => [String(c._id), c.stages || []]))
  return (a) => {
    const st = a.campaign && a.stageIndex != null ? byId.get(String(a.campaign))?.[a.stageIndex] : null
    if (!st || st.channel !== 'linkedin') return 'other'
    return st.linkedinInvite ? 'invite' : 'message'
  }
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
    const k = classifyActivity(g)
    const c = cards[k.card]
    if (!c) continue
    if (k.touch) { bump(c.touches, k.touch.key, k.touch.label, n, { order: k.touch.order }); c.touchN += n }
    if (k.notTouch) bump(c.notTouches, k.notTouch.key, k.notTouch.label, n)
    if (k.notResponse) bump(c.notResponses, k.notResponse.key, k.notResponse.label, n)
    if (k.response) {
      bump(c.responses, k.response.key, k.response.label, n, { positive: k.response.positive })
      c.responseN += n
      if (k.response.positive) c.positiveN += n
    }
    if (k.accepted && k.card === 'linkedin') c.acceptedN = (c.acceptedN || 0) + n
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

  const { meetingsBy } = await meetingAttribution(from, to, contactIds)

  /* ---- Open work right now: see openWorkItems ---- */
  const openItems = await openWorkItems(req, contactIds, campaignFilter)
  const openWork = Object.fromEntries([...OUTREACH, 'scrape'].map((c) => [c, new Map()]))
  const unclaimed = Object.fromEntries([...OUTREACH, 'scrape'].map((c) => [c, 0]))
  for (const w of openItems) {
    const m = openWork[w.channel]
    if (!m) continue
    bump(m, w.bucket, OPEN_LABEL[w.bucket].label, 1, OPEN_LABEL[w.bucket].extra)
    if (w.unclaimed) unclaimed[w.channel]++
  }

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
  const accepted = li.acceptedN || 0
  // LinkedIn tasks done → invites sent vs messages sent (same activities as the LinkedIn outreach count).
  const stepType = await linkedinStepTyper()
  const liSent = { invite: 0, message: 0, other: 0 }
  for (const a of await Activity.find({ ...inRange, type: 'linkedin_action', channel: 'linkedin' }).select('campaign stageIndex').lean()) liSent[stepType(a)]++
  let connectedMatch = contactIds ? { _id: { $in: contactIds } } : {}
  if (campaignId) {
    const inCampaign = await Enrollment.distinct('contact', campaignFilter)
    connectedMatch = { ...connectedMatch, _id: contactIds ? { $in: inCampaign.filter((id) => contactIds.some((c) => String(c) === String(id))) } : { $in: inCampaign } }
  }
  const connected = await linkedinConnectedCount(connectedMatch)
  // Email: first emails vs follow-ups (the rep's tick, or the campaign step for older sends).
  const emailType = await emailStepTyper()
  const emSent = { first: 0, followup: 0 }
  for (const a of await Activity.find({ ...inRange, type: 'email_sent' }).select('campaign stageIndex meta.emailStep').lean()) emSent[emailType(a)]++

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
        // Acceptance rate: accepted ÷ different contacts reached on LinkedIn in the range.
        accepted: { n: accepted, rate: pct(accepted, touchedIds.linkedin.length), base: touchedIds.linkedin.length },
        sent: { n: liSent.invite + liSent.message + liSent.other, lines: LI_SENT.map((l) => ({ ...l, n: liSent[l.key] })).filter((l) => l.n > 0) },
        connected: { n: connected, missingField: connected === null },
      } : {}),
      ...(ch === 'email' ? {
        emailSent: { n: emSent.first + emSent.followup, lines: Object.values(EMAIL_STEP).map((l) => ({ key: l.key, label: l.label, order: l.order, n: emSent[l.key] })).filter((l) => l.n > 0) },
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

async function tasksWorked(req, from, to, withIds = false) {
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
    for (const [rx, column, kind] of TASK_ACTION) {
      const m = op.path.match(rx)
      if (m) { hit = { id: m[1], column, kind: kind || 'task' }; break }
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
    if (withIds) {
      tot.kinds = tot.kinds || new Map()
      tot.kinds.set(hit.id, hit.kind)
      tot.last = tot.last || new Map()
      tot.last.set(`${hit.column}|${hit.id}`, op.at)
      tot.last.set(`worked|${hit.id}`, op.at)
    }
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
  const result = { rows: out, totals: perRep, timezone: tz }
  if (withIds) result.sets = totals // per person: the task ids behind each column
  return result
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
  // Overdue (live) and overdue-on-paused per person come from the same open
  // tasks as the Open work columns (works with one or several campaigns picked).
  const repOpen = await repOpenItems(req, campFilter)
  const overdue = []
  const overduePaused = []
  {
    const o = new Map(); const p = new Map()
    for (const t of repOpen) {
      if (t.bucket === 'overdue') o.set(t.user, (o.get(t.user) || 0) + 1)
      if (t.bucket === 'paused' && t.overdue) p.set(t.user, (p.get(t.user) || 0) + 1)
    }
    for (const [k, n] of o) overdue.push({ _id: k, n })
    for (const [k, n] of p) overduePaused.push({ _id: k, n })
  }
  const [completed, owned] = await Promise.all([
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
    if (g.type === 'lead_scraped') {
      if (g.outcome === 'found') r.full += n
      else if (g.outcome === 'partly_found') r.partly += n
      else r.none += n
      continue
    }
    const rr = repResult(g)
    if (rr.accepted) r.accepted += n
    if (!rr.response) continue
    r.responses += n
    if (rr.positive) r.positive += n
  }

  // Emails sent per person: first emails vs follow-ups.
  const emailType = await emailStepTyper()
  const emailBy = new Map()
  for (const a of await Activity.find({ createdAt: { $gte: from, $lte: to }, type: 'email_sent', ...userFilter, ...campFilter }).select('user campaign stageIndex meta.emailStep').lean()) {
    const k = String(a.user)
    const e = emailBy.get(k) || { first: 0, followup: 0 }
    e[emailType(a)]++
    emailBy.set(k, e)
  }

  // Attempts due in the range per person, and what became of them.
  const dueBy = (await dueBreakdown({ from, to, campaignFilter: campFilter, userId: req.query.user || null })).byUser

  /* Open tasks assigned to each person right now, split like My Day:
     overdue, due today, upcoming — and those on paused campaigns. */
  const openBy = new Map()
  for (const t of repOpen) {
    const o = openBy.get(t.user) || { total: 0, overdue: 0, today: 0, upcoming: 0, paused: 0 }
    openBy.set(t.user, o)
    o.total++
    o[t.bucket]++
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
      emailsFirst: emailBy.get(key)?.first || 0,
      emailsFollowup: emailBy.get(key)?.followup || 0,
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

/* ==================================================================== */
/* The list behind a number                                             */
/* ==================================================================== */
/* Every clickable number in Reports opens a list of what it counted. Each
 * list uses the same helpers / filters as its number (date range, picked
 * campaigns, report timezone, the person, and what this user may see), so
 * the list's total always equals the number. Rows link to the contact, deal
 * or campaign. Read-only. At most 5,000 rows are sent (newest first). */
const DRILL_MAX = 5000
const COLS = {
  activity: [
    { key: 'at', label: 'When', type: 'datetime' }, { key: 'contact', label: 'Contact', link: 'contactLink' },
    { key: 'company', label: 'Company' }, { key: 'what', label: 'What' }, { key: 'by', label: 'By' },
    { key: 'campaign', label: 'Campaign', link: 'campaignLink' },
  ],
  work: [
    { key: 'contact', label: 'Contact', link: 'contactLink' }, { key: 'company', label: 'Company' },
    { key: 'item', label: 'Task / email' }, { key: 'channel', label: 'Channel' }, { key: 'due', label: 'Due', type: 'datetime' },
    { key: 'status', label: 'Status' }, { key: 'assigned', label: 'Assigned to' }, { key: 'doneBy', label: 'Done by' },
    { key: 'campaign', label: 'Campaign', link: 'campaignLink' },
  ],
  contact: [
    { key: 'contact', label: 'Contact', link: 'contactLink' }, { key: 'company', label: 'Company' },
    { key: 'status', label: 'Status now' }, { key: 'owner', label: 'Owner' }, { key: 'detail', label: '' },
  ],
  enrollment: [
    { key: 'contact', label: 'Contact', link: 'contactLink' }, { key: 'company', label: 'Company' },
    { key: 'campaign', label: 'Campaign', link: 'campaignLink' }, { key: 'stage', label: 'Stage now' },
    { key: 'status', label: 'Status' }, { key: 'at', label: 'Enrolled', type: 'datetime' },
  ],
  deal: [
    { key: 'deal', label: 'Deal', link: 'dealLink' }, { key: 'company', label: 'Company' }, { key: 'stage', label: 'Stage' },
    { key: 'value', label: 'Value (TCV)', type: 'money' }, { key: 'owner', label: 'Owner' },
    { key: 'date', label: 'Close / won date', type: 'date' }, { key: 'forecast', label: 'Forecast' },
  ],
}
const CH_NAME = { call: 'Call', linkedin: 'LinkedIn', email: 'Email', scrape: 'Lead scraping', internal: 'To-do' }
const idStr = (x) => (x && x._id ? String(x._id) : x ? String(x) : '')

async function nameMaps({ contactIds = [], userIds = [], campaignIds = [] }) {
  const uniq = (a) => [...new Set(a.filter(Boolean).map(String))].filter((x) => /^[0-9a-f]{24}$/i.test(x))
  const statuses = new Map((await statusList()).map((x) => [x.value, x.label]))
  const contacts = await Contact.find({ _id: { $in: uniq(contactIds) } }).select('firstName lastName companyName company owner status')
    .populate('company', 'name').lean()
  const users = await User.find({ _id: { $in: uniq([...userIds, ...contacts.map((c) => c.owner)]) } }).select('name').lean()
  const camps = await Campaign.find({ _id: { $in: uniq(campaignIds) } }).select('name stages').lean()
  const userName = new Map(users.map((u) => [String(u._id), u.name]))
  return {
    contact: new Map(contacts.map((c) => [String(c._id), {
      name: [c.firstName, c.lastName].filter(Boolean).join(' ') || '(no name)',
      company: c.company?.name || c.companyName || '',
      status: statuses.get(c.status) || c.status || '',
      owner: userName.get(String(c.owner)) || '',
    }])),
    user: userName,
    campaign: new Map(camps.map((c) => [String(c._id), c])),
  }
}
const contactCells = (m, id) => {
  const c = m.contact.get(idStr(id))
  return { contact: c?.name || (id ? 'Deleted contact' : '—'), company: c?.company || '', contactLink: c ? `/contacts/${idStr(id)}` : null, contactId: c ? idStr(id) : null }
}
const campaignCells = (m, id) => {
  const c = m.campaign.get(idStr(id))
  return { campaign: c?.name || '', campaignLink: c ? `/campaigns/${idStr(id)}` : null }
}

function describeActivity(a) {
  const g = { type: a.type, channel: a.channel, outcome: a.outcome, replyType: a.meta?.replyType }
  const k = classifyActivity(g)
  const ch = CH_NAME[k.card] || CH_NAME[a.channel] || ''
  switch (a.type) {
    case 'call_logged': return `Call · ${k.touch?.label || 'logged'}`
    case 'linkedin_action': return `LinkedIn task done · ${k.touch?.label || ''}`.replace(/ · $/, '')
    case 'email_sent': return 'Email sent'
    case 'email_failed': return 'Email failed to send'
    case 'email_suppressed': return 'Email blocked (do not email)'
    case 'reply_logged': return `${ch ? ch + ' reply' : 'Reply'} · ${k.response?.label || k.notResponse?.label || k.notTouch?.label || 'logged'}`
    case 'lead_scraped': return `Lead scraped · ${k.touch?.label || ''}`
    case 'step_skipped': return `Step skipped · ${skipReason(a).label}`
    case 'status_change': return `Status → ${a.meta?.to || ''}`
    default: return a.title || a.type
  }
}

async function activityList(acts) {
  acts = acts.sort((x, y) => new Date(y.createdAt) - new Date(x.createdAt))
  const shown = acts.slice(0, DRILL_MAX)
  const m = await nameMaps({ contactIds: shown.map((a) => a.contact), userIds: shown.map((a) => a.user), campaignIds: shown.map((a) => a.campaign) })
  return {
    kind: 'activity', total: acts.length,
    rows: shown.map((a) => ({
      at: a.createdAt, ...contactCells(m, a.contact), what: describeActivity(a),
      by: m.user.get(idStr(a.user)) || (a.user ? '' : 'Automatic'), ...campaignCells(m, a.campaign),
    })),
  }
}
const ACT_FIELDS = 'contact user campaign type channel outcome meta createdAt title body'

const TASK_STATUS = { pending: 'Open', done: 'Done', skipped: 'Skipped', cancelled: 'Stopped (flow ended)' }
const EMAIL_STATUS = { queued: 'Waiting to send', sent: 'Sent', failed: 'Failed to send', cancelled: 'Stopped (flow ended)', suppressed: 'Blocked (do not email)' }
async function workList(items, extra = {}) {
  const taskIds = items.filter((i) => i.kind === 'task').map((i) => i.id)
  const emailIds = items.filter((i) => i.kind === 'email').map((i) => i.id)
  const enrolIds = items.filter((i) => i.kind === 'enrollment').map((i) => i.id)
  const [tasks, emails, enrols] = await Promise.all([
    taskIds.length ? Task.find({ _id: { $in: taskIds } }).select('contact title channel dueAt status assignedTo assignRole completedBy completedAt campaign').lean() : [],
    emailIds.length ? OutboxMessage.find({ _id: { $in: emailIds } }).select('contact subject dueAt status assignedTo assignRole sentBy sentAt campaign').lean() : [],
    enrolIds.length ? Enrollment.find({ _id: { $in: enrolIds } }).select('contact campaign currentStageIndex status').lean() : [],
  ])
  const all = [...tasks.map((t) => ({ ...t, _k: 'task' })), ...emails.map((e) => ({ ...e, _k: 'email' })), ...enrols.map((e) => ({ ...e, _k: 'enrollment' }))]
  const m = await nameMaps({
    contactIds: all.map((w) => w.contact),
    userIds: all.flatMap((w) => [w.assignedTo, w.completedBy, w.sentBy]),
    campaignIds: all.map((w) => w.campaign),
  })
  const roleLabel = (r) => (r ? `${r.replace(/_/g, ' ')} queue` : '')
  const rows = all.map((w) => {
    const when = extra.when?.get(String(w._id))
    if (w._k === 'enrollment') {
      const camp = m.campaign.get(idStr(w.campaign))
      return { ...contactCells(m, w.contact), item: `Skipped a step (${camp?.stages?.[w.currentStageIndex]?.name || 'campaign step'})`, channel: '', due: when || null, status: 'Step skipped', assigned: '', doneBy: '', ...campaignCells(m, w.campaign), _sort: when || 0 }
    }
    const isTask = w._k === 'task'
    return {
      ...contactCells(m, w.contact),
      ...(extra.rowExtra ? extra.rowExtra(String(w._id)) : {}),
      item: isTask ? (w.title || 'Task') : `Email: ${w.subject || '(no subject)'}`,
      workKind: isTask ? 'task' : 'email',
      workId: idStr(w._id),
      channel: isTask ? (CH_NAME[w.channel] || w.channel || '') : 'Email',
      due: (extra.when && when) || w.dueAt || null,
      status: isTask ? (TASK_STATUS[w.status] || w.status) : (EMAIL_STATUS[w.status] || w.status),
      assigned: m.user.get(idStr(w.assignedTo)) || roleLabel(w.assignRole),
      doneBy: isTask ? (m.user.get(idStr(w.completedBy)) || '') : (m.user.get(idStr(w.sentBy)) || ''),
      ...campaignCells(m, w.campaign),
      _sort: when || w.dueAt || 0,
    }
  })
  rows.sort((a, b) => new Date(b._sort || 0) - new Date(a._sort || 0))
  rows.forEach((r) => { delete r._sort })
  return { kind: 'work', total: items.length, rows: rows.slice(0, DRILL_MAX), columns: extra.columns }
}

async function contactList(ids, detailOf = null, detailLabel = '') {
  const uniq = [...new Map(ids.map((x) => [idStr(x), x])).keys()]
  const shown = uniq.slice(0, DRILL_MAX)
  const m = await nameMaps({ contactIds: shown })
  const rows = shown.map((id) => {
    const c = m.contact.get(id)
    return { ...contactCells(m, id), status: c?.status || '', owner: c?.owner || '', detail: detailOf ? detailOf(id) : '' }
  }).sort((a, b) => a.contact.localeCompare(b.contact))
  const columns = COLS.contact.map((c) => (c.key === 'detail' ? { ...c, label: detailLabel } : c)).filter((c) => c.key !== 'detail' || detailLabel)
  return { kind: 'contact', total: uniq.length, rows, columns }
}

async function enrollmentList(enrols) {
  enrols = enrols.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
  const shown = enrols.slice(0, DRILL_MAX)
  const m = await nameMaps({ contactIds: shown.map((e) => e.contact), campaignIds: shown.map((e) => e.campaign) })
  const ST = { active: 'Running', completed: 'Finished', exited: 'Exited early', paused: 'Paused' }
  return {
    kind: 'enrollment', total: enrols.length,
    rows: shown.map((e) => {
      const camp = m.campaign.get(idStr(e.campaign))
      return { ...contactCells(m, e.contact), ...campaignCells(m, e.campaign), stage: camp?.stages?.[e.currentStageIndex]?.name || (e.currentStageIndex != null ? `Step ${e.currentStageIndex + 1}` : ''), status: ST[e.status] || e.status, at: e.createdAt }
    }),
  }
}

async function dealList(deals, dateOf = (d) => d.expectedCloseDate) {
  const settings = await getSettings()
  const stageName = new Map(stageList(settings).map((x) => [x.key, x.name]))
  const shown = deals.slice(0, DRILL_MAX)
  const ids = [...new Set(shown.flatMap((d) => [d.owner, d.company]).filter(Boolean).map(String))]
  const [users, companies] = await Promise.all([
    User.find({ _id: { $in: ids } }).select('name').lean(),
    require('../db').Company.find({ _id: { $in: ids } }).select('name').lean(),
  ])
  const nm = new Map([...users, ...companies].map((x) => [String(x._id), x.name]))
  const FC = { commit: 'Commit', best_case: 'Best case', pipeline: 'Pipeline', omitted: 'Omitted' }
  const rows = shown.map((d) => ({
    deal: d.name || 'Deal', dealLink: `/deals/${d._id}`, company: nm.get(idStr(d.company)) || '',
    stage: d.status === 'won' ? 'Won' : d.status === 'lost' ? `Lost${d.lostReason ? ` · ${d.lostReason}` : ''}` : (stageName.get(d.stage) || d.stage || ''),
    value: d.tcvUsd || 0, owner: nm.get(idStr(d.owner)) || '', date: dateOf(d) || null, forecast: FC[d.forecastCategory] || d.forecastCategory || '',
  })).sort((a, b) => (b.value || 0) - (a.value || 0))
  return { kind: 'deal', total: deals.length, rows, currency: settings.reportingCurrency || 'USD' }
}
const DEAL_FIELDS = 'name company owner stage status tcvUsd expectedCloseDate wonAt lostAt lostReason forecastCategory probability stageHistory'

router.get('/drill', async (req, res) => {
  const metric = String(req.query.metric || '')
  const key = String(req.query.key || '')
  const team = req.can('reports.viewTeam')
  // Per-person numbers: without team visibility, only your own.
  if (!team && /^rep_/.test(metric)) req.query.user = String(req.user._id)
  const user = /^[0-9a-f]{24}$/i.test(String(req.query.user || '')) ? String(req.query.user) : null
  const card = String(req.query.channel || '')
  const { from, to } = range(req)
  const campFilter = campaignMatch(req)
  const inDates = { createdAt: { $gte: from, $lte: to } }
  let out

  if (/^rep_/.test(metric) && !user) return res.status(400).json({ error: 'Pick a person' })

  switch (metric) {
    /* ---------------- Per rep ---------------- */
    case 'rep_outreach': {
      let acts = await Activity.find({ ...inDates, type: { $in: TOUCH_TYPES }, user: oid(user), ...campFilter, channel: OUTREACH.includes(card) ? card : { $in: OUTREACH } }).select(ACT_FIELDS + ' stageIndex').lean()
      if (card === 'email' && (key === 'first' || key === 'followup')) {
        const emailType = await emailStepTyper()
        acts = acts.filter((a) => a.type === 'email_sent' && emailType(a) === key)
      }
      out = await activityList(acts); break
    }
    case 'rep_responses':
    case 'rep_accepted': {
      const acts = (await Activity.find({ ...inDates, type: { $in: ['reply_logged', 'call_logged', 'linkedin_action'] }, user: oid(user), ...campFilter }).select(ACT_FIELDS).lean())
        .filter((a) => {
          const rr = repResult({ type: a.type, outcome: a.outcome, replyType: a.meta?.replyType })
          if (metric === 'rep_accepted') return rr.accepted
          return rr.response && (key === 'positive' ? rr.positive : key === 'other' ? !rr.positive : true)
        })
      out = await activityList(acts); break
    }
    case 'rep_scraped': {
      const acts = (await Activity.find({ ...inDates, type: 'lead_scraped', user: oid(user), ...campFilter }).select(ACT_FIELDS).lean())
        .filter((a) => !key || key === 'all' || (key === 'none' ? !['found', 'partly_found'].includes(a.outcome) : a.outcome === key))
      out = await activityList(acts); break
    }
    case 'rep_meetings': {
      const acts = await Activity.find({ ...inDates, user: oid(user), ...campFilter, $or: [{ 'meta.to': { $in: await meetingStatuses() } }, { outcome: 'meeting_booked' }] }).select('contact createdAt').sort({ createdAt: 1 }).lean()
      const first = new Map(); for (const a of acts) if (!first.has(String(a.contact))) first.set(String(a.contact), a.createdAt)
      out = await contactList([...first.keys()], (id) => first.get(id), 'Booked'); out.detailType = 'datetime'; break
    }
    case 'rep_reached': {
      const ids = await Activity.distinct('contact', { ...inDates, type: { $in: TOUCH_TYPES }, user: oid(user), ...campFilter })
      out = await contactList(ids); break
    }
    case 'rep_due': {
      const { items } = await dueBreakdown({ from, to, campaignFilter: campFilter, userId: user })
      out = await workList(items.filter((i) => !key || key === 'all' || i.bucket === key)); break
    }
    case 'rep_open': {
      const items = (await repOpenItems(req, campFilter)).filter((t) => t.user === user && (!key || key === 'total' || t.bucket === key))
      out = await workList(items); out.bulkWork = req.can('contacts.viewAll'); break
    }
    case 'rep_worked': {
      const col = ['worked', 'done', 'skipped', 'snoozed', 'claimed'].includes(key) ? key : 'worked'
      const r = (await tasksWorked(req, from, to, true)).sets?.get(user)
      const ids = r ? [...r[col]] : []
      const when = new Map(ids.map((id) => [id, r.last.get(`${col}|${id}`)]))
      if (col !== 'snoozed') {
        out = await workList(ids.map((id) => ({ kind: r.kinds.get(id) === 'enrollment' ? 'enrollment' : 'task', id })), { when })
        out.columns = COLS.work.map((c) => (c.key === 'due' ? { key: 'due', label: 'Last action', type: 'datetime' } : c))
        out.total = ids.length; break
      }
      // Snoozed: how long, until when and why — from the rep's snooze in this range.
      const snz = new Map()
      for (const a of await Activity.find({ type: 'task_snoozed', 'meta.task': { $in: ids.map(oid) }, user: oid(user), createdAt: { $gte: from, $lte: to } }).select('meta body createdAt').sort({ createdAt: 1 }).lean()) {
        snz.set(idStr(a.meta.task), a)
      }
      // Snoozes from before lengths were saved: the open task's due date is the
      // snoozed-until date, and its gap from the snooze is the length. Only used
      // when that gap is a whole number of days (i.e. nothing moved it since).
      const missing = ids.filter((id) => !snz.has(id))
      if (missing.length) {
        for (const t of await Task.find({ _id: { $in: missing.map(oid) }, status: 'pending' }).select('dueAt').lean()) {
          const at = when.get(String(t._id))
          if (!at || !t.dueAt) continue
          const gap = (new Date(t.dueAt) - new Date(at)) / 86400000
          const days = Math.round(gap)
          if (days >= 1 && days <= 365 && Math.abs(gap - days) * 86400000 < 5 * 60000) {
            snz.set(String(t._id), { createdAt: at, body: '', meta: { snoozeDays: days, until: t.dueAt } })
          }
        }
      }
      const want = Number(req.query.snoozeDays) || null
      const kept = want ? ids.filter((id) => snz.get(id)?.meta?.snoozeDays === want) : ids
      out = await workList(kept.map((id) => ({ kind: 'task', id })), { when, rowExtra: (id) => {
        const a = snz.get(id)
        return { snoozedOn: a?.createdAt || when.get(id) || null, snoozedFor: a ? snoozeLabel(a.meta.snoozeDays) : 'Not recorded', snoozedUntil: a?.meta?.until || null, snoozeReason: a?.body || '' }
      } })
      out.columns = [
        ...COLS.work.filter((c) => !['doneBy'].includes(c.key)).map((c) => (c.key === 'due' ? { key: 'snoozedOn', label: 'Snoozed on', type: 'datetime' } : c)),
        { key: 'snoozedFor', label: 'Snoozed for' }, { key: 'snoozedUntil', label: 'Snoozed until', type: 'date' }, { key: 'snoozeReason', label: 'Reason' },
      ]
      out.snoozeFilter = true
      out.reassign = req.can('contacts.viewAll')
      out.total = kept.length; break
    }
    case 'rep_owned': {
      const owned = await Contact.find({ owner: oid(user) }).select('_id').lean()
      let ids = owned.map((c) => String(c._id))
      if (key === 'reached' || key === 'not_reached') {
        const ever = new Set((await Activity.distinct('contact', { type: { $in: TOUCH_TYPES }, contact: { $in: ids } })).map(String))
        ids = ids.filter((id) => (key === 'reached') === ever.has(id))
      }
      out = await contactList(ids); break
    }

    /* ---------------- Channels (visible contacts) ---------------- */
    case 'ch_act': {
      const contactIds = await visibleContactIds(req)
      const section = String(req.query.section || 'touch')
      const cards = card === 'all' ? OUTREACH : [card]
      const acts = (await Activity.find({ ...withContactScope({ ...inDates, ...campFilter }, contactIds), type: { $in: [...TOUCH_TYPES, 'reply_logged', 'email_failed', 'email_suppressed', 'lead_scraped'] } }).select(ACT_FIELDS).lean())
        .filter((a) => {
          const k = classifyActivity({ type: a.type, channel: a.channel, outcome: a.outcome, replyType: a.meta?.replyType })
          if (!cards.includes(k.card)) return false
          if (section === 'accepted') return k.accepted
          const line = k[section]
          if (!line) return false
          if (req.query.positive === '1') return !!line.positive
          return !key || line.key === key
        })
      out = await activityList(acts); break
    }
    case 'ch_li_sent': {
      const contactIds = await visibleContactIds(req)
      const stepType = await linkedinStepTyper()
      const acts = (await Activity.find({ ...withContactScope({ ...inDates, ...campFilter }, contactIds), type: 'linkedin_action', channel: 'linkedin' }).select(ACT_FIELDS + ' stageIndex').lean())
        .filter((a) => !key || stepType(a) === key)
      out = await activityList(acts); break
    }
    case 'ch_email_sent': {
      const contactIds = await visibleContactIds(req)
      const emailType = await emailStepTyper()
      const acts = (await Activity.find({ ...withContactScope({ ...inDates, ...campFilter }, contactIds), type: 'email_sent' }).select(ACT_FIELDS + ' stageIndex').lean())
        .filter((a) => !key || emailType(a) === key)
      out = await activityList(acts); break
    }
    case 'ch_reached': {
      const contactIds = await visibleContactIds(req)
      const base = withContactScope({ ...inDates, ...campFilter }, contactIds)
      let ids
      if (card === 'scrape') ids = await Activity.distinct('contact', { ...base, type: 'lead_scraped' })
      else if (card === 'all') ids = [...new Map((await Promise.all(OUTREACH.map((ch) => Activity.distinct('contact', { ...base, type: { $in: TOUCH_TYPES }, channel: ch })))).flat().map((id) => [String(id), id])).values()]
      else ids = await Activity.distinct('contact', { ...base, type: { $in: TOUCH_TYPES }, channel: card })
      if (key) {
        const st = await Contact.find({ _id: { $in: ids } }).select('status').lean()
        ids = st.filter((c) => (key === 'none' ? !c.status : c.status === key)).map((c) => c._id)
      }
      out = await contactList(ids); break
    }
    case 'ch_meetings': {
      const contactIds = await visibleContactIds(req)
      const { list } = await meetingAttribution(from, to, contactIds)
      const pick = list.filter((b) => (card === 'all' ? (!key || b.channel === key) : b.channel === card))
      const at = new Map(pick.map((b) => [String(b.contact), b.at]))
      out = await contactList(pick.map((b) => b.contact), (id) => at.get(id), 'Booked'); out.detailType = 'datetime'; break
    }
    case 'ch_open': {
      const contactIds = await visibleContactIds(req)
      const items = (await openWorkItems(req, contactIds, campFilter))
        .filter((w) => (card === 'all' ? OUTREACH.includes(w.channel) : w.channel === card) && (key === 'unclaimed' ? w.unclaimed : !key || w.bucket === key))
      out = await workList(items); out.bulkWork = req.can('contacts.viewAll'); break
    }
    case 'ch_skipped': {
      const contactIds = await visibleContactIds(req)
      const acts = (await Activity.find({ ...withContactScope({ ...inDates, ...campFilter }, contactIds), type: 'step_skipped' }).select(ACT_FIELDS).limit(20000).lean())
        .filter((a) => (card === 'all' ? OUTREACH.includes(a.channel) : a.channel === card) && (!key || skipReason(a).group === key))
      out = await activityList(acts); break
    }
    case 'ch_due': {
      const contactIds = await visibleContactIds(req)
      const { items } = await dueBreakdown({ from, to, contactIds, campaignFilter: campFilter })
      out = await workList(items.filter((i) => (card === 'all' || i.channel === card) && (!key || key === 'all' || i.bucket === key))); break
    }
    case 'ch_connected': {
      const contactIds = await visibleContactIds(req)
      const match = await linkedinConnectedMatch(await connectedScope(contactIds, campFilter))
      out = await contactList(match ? (await Contact.find(match).select('_id').lean()).map((c) => c._id) : []); break
    }

    /* ---------------- Top cards ---------------- */
    case 'sum_contacts': {
      const contactIds = await visibleContactIds(req)
      const q = { ...(contactIds ? { _id: { $in: contactIds } } : {}), ...(key === 'new' ? inDates : {}) }
      const ids = (await Contact.find(q).select('_id createdAt').sort({ createdAt: -1 }).lean())
      const at = new Map(ids.map((c) => [String(c._id), c.createdAt]))
      out = await contactList(ids.map((c) => c._id), (id) => at.get(id), 'Added'); out.detailType = 'datetime'; break
    }
    case 'sum_enrolled': {
      const contactIds = await visibleContactIds(req)
      out = await enrollmentList(await Enrollment.find(contactIds ? { status: 'active', contact: { $in: contactIds } } : { status: 'active' }).select('contact campaign currentStageIndex status createdAt').lean()); break
    }
    case 'sum_outreach': {
      const contactIds = await visibleContactIds(req)
      out = await activityList(await Activity.find(withContactScope({ type: { $in: TOUCH_TYPES }, ...inDates }, contactIds)).select(ACT_FIELDS).lean()); break
    }
    case 'sum_due': {
      const contactIds = await visibleContactIds(req)
      const { items } = await dueBreakdown({ from, to, contactIds })
      out = await workList(items.filter((i) => key !== 'done' || i.bucket === 'done')); break
    }
    case 'sum_meetings': {
      const contactIds = await visibleContactIds(req)
      out = await activityList(await Activity.find(withContactScope({ ...inDates, $or: [{ 'meta.to': { $in: await meetingStatuses() } }, { outcome: 'meeting_booked' }] }, contactIds)).select(ACT_FIELDS).lean()); break
    }
    case 'sum_deals': {
      const dealScope = team ? {} : { owner: req.user._id }
      const q = key === 'won' ? { ...dealScope, status: 'won', wonAt: { $gte: from, $lte: to } } : { ...dealScope, status: 'open' }
      out = await dealList(await Deal.find(q).select(DEAL_FIELDS).lean(), (d) => (key === 'won' ? d.wonAt : d.expectedCloseDate)); break
    }

    /* ---------------- Scoreboard ---------------- */
    case 'sb_emails': {
      const q = key === 'queued' ? { status: 'queued' } : { status: 'sent', sentAt: { $gte: from, $lte: to } }
      const emails = await OutboxMessage.find(q).select('_id').lean()
      out = await workList(emails.map((e) => ({ kind: 'email', id: e._id }))); break
    }
    case 'sb_campaign': {
      const contactIds = await visibleContactIds(req)
      const cid = String(req.query.campaignId || '')
      if (!/^[0-9a-f]{24}$/i.test(cid)) return res.status(400).json({ error: 'Pick a campaign' })
      const q = withContactScope({ ...inDates, campaign: oid(cid) }, contactIds)
      if (key === 'running') q.status = 'active'
      else if (key === 'completed' || key === 'exited') q.status = key
      out = await enrollmentList(await Enrollment.find(q).select('contact campaign currentStageIndex status createdAt').lean()); break
    }

    /* ---------------- Funnel ---------------- */
    case 'fn_stage':
    case 'fn_status': {
      const cid = String(req.query.campaignId || '')
      if (!/^[0-9a-f]{24}$/i.test(cid)) return res.status(400).json({ error: 'Pick a campaign' })
      const contactIds = await visibleContactIds(req)
      const match = { campaign: oid(cid), ...inDates }
      if (contactIds) match.contact = { $in: contactIds }
      const enrols = await Enrollment.find(match).select('contact campaign currentStageIndex status createdAt history.stageIndex').lean()
      if (metric === 'fn_status') {
        const ids = [...new Set(enrols.map((e) => String(e.contact)))]
        const st = await Contact.find({ _id: { $in: ids } }).select('status').lean()
        out = await contactList(st.filter((c) => (c.status || null) === (key || null)).map((c) => c._id)); break
      }
      const i = Number(req.query.stage)
      const has = (e, n) => (e.history || []).some((h) => h.stageIndex === n)
      const pick = enrols.filter((e) => {
        if (key === 'here') return e.status === 'active' && e.currentStageIndex === i
        if (key === 'went_on') return has(e, i) && has(e, i + 1)
        if (key === 'stopped') return has(e, i) && !has(e, i + 1)
        if (key === 'jumped') return has(e, i) && !has(e, i - 1)
        return has(e, i) // reached
      })
      out = await enrollmentList(pick); break
    }

    /* ---------------- Pipeline ---------------- */
    case 'pl_open':
    case 'pl_stage':
    case 'pl_closed':
    case 'pl_reached':
    case 'pl_lost_reason': {
      const scope = req.query.owner ? { owner: oid(req.query.owner) } : {}
      let deals
      if (metric === 'pl_open') deals = await Deal.find({ ...scope, status: 'open', ...(key === 'weighted' ? { forecastCategory: { $ne: 'omitted' } } : {}) }).select(DEAL_FIELDS).lean()
      else if (metric === 'pl_stage') deals = await Deal.find({ ...scope, status: 'open', stage: key }).select(DEAL_FIELDS).lean()
      else if (metric === 'pl_reached') {
        deals = (await Deal.find(scope).select(DEAL_FIELDS).lean()).filter((d) => (d.stageHistory || []).some((h) => h.stage === key) && (req.query.won !== '1' || d.status === 'won'))
      } else {
        deals = await Deal.find({ ...scope, status: { $in: ['won', 'lost'] }, $or: [{ wonAt: { $gte: from, $lte: to } }, { lostAt: { $gte: from, $lte: to } }] }).select(DEAL_FIELDS).lean()
        if (metric === 'pl_lost_reason') deals = deals.filter((d) => d.status === 'lost' && (d.lostReason || 'Not recorded') === key)
        else if (key === 'won' || key === 'lost') deals = deals.filter((d) => d.status === key)
      }
      out = await dealList(deals, (d) => (d.status === 'won' ? d.wonAt : d.status === 'lost' ? d.lostAt : d.expectedCloseDate)); break
    }

    /* ---------------- Forecast ---------------- */
    case 'fc': {
      const scope = req.query.owner ? { owner: oid(req.query.owner) } : {}
      const { start, end, indexOf, months } = forecastWindow(req)
      const m = req.query.month === undefined || req.query.month === '' ? null : Number(req.query.month)
      if (key === 'undated') { out = await dealList(await Deal.find({ ...scope, status: 'open', expectedCloseDate: null }).select(DEAL_FIELDS).lean()); break }
      if (key === 'overdue') { out = await dealList(await Deal.find({ ...scope, status: 'open', expectedCloseDate: { $ne: null, $lt: start } }).select(DEAL_FIELDS).lean()); break }
      if (key === 'won') {
        const won = (await Deal.find({ ...scope, status: 'won', wonAt: { $gte: start, $lt: end } }).select(DEAL_FIELDS).lean())
          .filter((d) => { const i = indexOf(d.wonAt); return i >= 0 && i < months && (m === null || i === m) })
        out = await dealList(won, (d) => d.wonAt); break
      }
      const open = (await Deal.find({ ...scope, status: 'open', expectedCloseDate: { $gte: start, $lt: end } }).select(DEAL_FIELDS).lean())
        .filter((d) => { const i = indexOf(d.expectedCloseDate); return i >= 0 && i < months && (m === null || i === m) })
        .filter((d) => {
          const fc = d.forecastCategory
          if (key === 'commit') return fc === 'commit'
          if (key === 'best_case') return fc === 'best_case'
          if (key === 'commit_best') return fc === 'commit' || fc === 'best_case'
          if (key === 'omitted') return fc === 'omitted'
          if (key === 'pipeline') return fc !== 'commit' && fc !== 'best_case' && fc !== 'omitted'
          if (key === 'weighted') return fc !== 'omitted'
          return true
        })
      out = await dealList(open); break
    }
    default:
      return res.status(400).json({ error: 'Unknown number' })
  }
  res.json({ ...out, columns: out.columns || COLS[out.kind], truncated: out.total > (out.rows?.length || 0) })
})

/* The forecast's month window, exactly as the Forecast report builds it. */
function forecastWindow(req) {
  const months = Math.min(12, Math.max(1, parseInt(req.query.months, 10) || 6))
  const start = new Date()
  start.setDate(1)
  start.setHours(0, 0, 0, 0)
  const end = new Date(start)
  end.setMonth(end.getMonth() + months)
  const indexOf = (date) => {
    const d = new Date(date)
    return (d.getFullYear() - start.getFullYear()) * 12 + (d.getMonth() - start.getMonth())
  }
  return { months, start, end, indexOf }
}

module.exports = router
// Shared with My Day's card lists (routes/work.js).
module.exports.workList = workList
module.exports.COLS = COLS
