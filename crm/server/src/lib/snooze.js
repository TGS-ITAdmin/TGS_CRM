const { Task } = require('../db')

/* Snoozing: push work to a later day and say so on the contact's timeline.
 * Same choices as "Remind me to follow up in". */
const SNOOZE_LABELS = { 1: '1 day', 2: '2 days', 3: '3 days', 7: '1 week', 14: '2 weeks', 30: '1 month' }
const snoozeLabel = (days) => SNOOZE_LABELS[days] || `${days} day${days === 1 ? '' : 's'}`

function untilLabel(date, timeZone = 'Asia/Manila') {
  return new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric', year: 'numeric' }).format(date)
}

function snoozeTitle(days, until, timeZone) {
  return `Snoozed ${snoozeLabel(days)} (until ${untilLabel(until, timeZone)})`
}

/* Record the snooze on the task(s) so lists can show how long and why. */
async function markSnoozed(filter, { days, until, userId, reason }) {
  await Task.updateMany(filter, {
    $set: { dueAt: until, snoozedDays: days, snoozedAt: new Date(), snoozedUntil: until, snoozedBy: userId, snoozeReason: reason || '' },
  })
}

module.exports = { SNOOZE_LABELS, snoozeLabel, snoozeTitle, markSnoozed }
