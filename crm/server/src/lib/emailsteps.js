const { Campaign } = require('../db')

/* Is an email the campaign's first email, or a follow-up?
 * "first"    = the first email step in the campaign's flow (or no campaign step)
 * "followup" = any later email step
 * A rep's tick ("Email sent" / "Follow-up email sent") is stored on the
 * activity as meta.emailStep; emails sent before that existed are worked out
 * from the campaign's steps, so older date ranges still count. */
const EMAIL_STEP = {
  first: { key: 'first', label: 'Emails sent', box: 'Email sent', order: 0 },
  followup: { key: 'followup', label: 'Follow-ups sent', box: 'Follow-up email sent', order: 1 },
}

function stepOf(stages, stageIndex) {
  if (!Array.isArray(stages) || stageIndex == null) return 'first'
  const firstEmail = stages.findIndex((s) => s && s.channel === 'email')
  return firstEmail >= 0 && Number(stageIndex) > firstEmail ? 'followup' : 'first'
}

/* Returns (item) => 'first' | 'followup' for activities or outbox messages. */
async function emailStepTyper() {
  const camps = await Campaign.find({}).select('stages.channel').lean()
  const byId = new Map(camps.map((c) => [String(c._id), c.stages || []]))
  return (a) => {
    const saved = a.meta?.emailStep
    if (saved === 'first' || saved === 'followup') return saved
    return stepOf(a.campaign ? byId.get(String(a.campaign?._id || a.campaign)) : null, a.stageIndex)
  }
}

async function emailStepFor(campaignId, stageIndex) {
  if (!campaignId) return 'first'
  const c = await Campaign.findById(campaignId).select('stages.channel').lean()
  return stepOf(c?.stages, stageIndex)
}

module.exports = { EMAIL_STEP, emailStepTyper, emailStepFor }
