import { useCallback, useEffect, useState } from 'react'
import { BackButton } from '../components/nav.jsx'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../contexts/AuthContext.jsx'
import { CustomFieldValue } from '../components/CustomFieldInput.jsx'
import { useToast } from '../components/Toast.jsx'
import ContactForm from '../components/ContactForm.jsx'
import WorkItem from '../components/WorkItem.jsx'
import LostReasonDialog from '../components/LostReasonDialog.jsx'
import CampaignSelect, { CampaignChoiceHint } from '../components/CampaignSelect.jsx'
import { PickOne, SetCompanyDialog, TagDialog } from '../components/ContactBulkDialogs.jsx'
import { ConfirmNext, NextStepBox, OutcomeFields, useOutcomePreview } from '../components/OutcomeBits.jsx'
import { Channel, Confirm, CopyButton, Empty, Loading, Modal, StatusPill } from '../components/ui.jsx'
import { dateTime, fullName, relativeDate, linkedinUrl, webUrl } from '../components/format.js'

const DOT_CLASS = {
  email_sent: 'email', email_failed: 'alert', email_suppressed: 'alert',
  linkedin_action: 'linkedin', call_logged: 'call', lead_scraped: 'scrape',
  unsubscribed: 'alert', dnc_added: 'alert',
}

function Row({ label, children }) {
  if (!children) return null
  return (
    <div style={{ display: 'flex', gap: 12, padding: '5px 0', fontSize: 13 }}>
      <div className="faint" style={{ width: 130, flex: '0 0 130px' }}>{label}</div>
      <div style={{ minWidth: 0, flex: 1 }}>{children}</div>
    </div>
  )
}

export default function ContactDetail() {
  const { id } = useParams()
  const navigate = useNavigate()
  const { statusMap, statuses, isAdmin, can, statusRoles, emailStatuses, dncStatuses, outcomeCatalogue, users } = useAuth()
  const toast = useToast()

  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [dialog, setDialog] = useState(null)
  // Status waiting on a Lost reason before it is saved.
  const [pendingLost, setPendingLost] = useState(null)
  const [note, setNote] = useState('')
  const [noteType, setNoteType] = useState('note')
  const [noteChannel, setNoteChannel] = useState('email')
  const [replyType, setReplyType] = useState('positive')
  const [restartDate, setRestartDate] = useState('')
  const [replyPerson, setReplyPerson] = useState({})
  const [replyEnrollment, setReplyEnrollment] = useState('')
  const [confirmReply, setConfirmReply] = useState(false)
  // "What happens next" for the reply being logged (a dry run on the server).
  const replyPreview = useOutcomePreview(
    noteType === 'reply_logged' && data?.contact?._id
      ? {
          contactId: data.contact._id, channel: noteChannel, outcome: replyType,
          enrollmentId: replyEnrollment || undefined, restartDate: restartDate || undefined, person: replyPerson,
        }
      : null
  )
  const [campaigns, setCampaigns] = useState([])
  const [moveFor, setMoveFor] = useState(null) // enrollment being moved to another stage
  const [tlSearch, setTlSearch] = useState('')

  const load = useCallback(async () => {
    try {
      setData(await api.getContact(id))
    } catch (err) {
      toast.error(err.message)
      navigate('/contacts')
    } finally {
      setLoading(false)
    }
  }, [id]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { load() }, [load])
  useEffect(() => {
    // All campaigns, paused included: the picker marks paused ones and greys out unusable ones.
    api.listCampaigns().then((d) => setCampaigns(d.campaigns)).catch(() => {})
  }, [])

  if (loading) return <Loading />
  if (!data) return null
  const { contact, activities, enrollments, pendingTasks, queuedMessages, customFields } = data
  const active = enrollments.filter((e) => e.status === 'active')
  // Timeline search: every word must appear in the entry (title, note, who, campaign).
  const tlWords = tlSearch.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const shownActivities = tlWords.length
    ? activities.filter((a) => {
        const hay = [a.title, a.body, a.user?.name, a.campaign?.name].filter(Boolean).join(' ').toLowerCase()
        return tlWords.every((w) => hay.includes(w))
      })
    : activities

  // Running campaigns (active or paused) — a reply is logged against one of them.
  const runningFlows = enrollments.filter((e) => ['active', 'paused'].includes(e.status))
  const replyOutcomes = outcomeCatalogue?.[noteChannel] || []
  const replyDef = replyOutcomes.find((o) => o.key === replyType) || null
  const needsCampaignPick = noteType === 'reply_logged' && runningFlows.length > 1 && !replyEnrollment

  function changeReplyChannel(ch) {
    setNoteChannel(ch)
    setReplyType({ email: 'positive', linkedin: 'replied_positive', call: 'connected' }[ch] || '')
  }

  async function saveNote(confirmed = false) {
    if (!note.trim()) return
    if (noteType === 'reply_logged' && replyPreview.destructive && !confirmed) {
      setConfirmReply(true)
      return
    }
    try {
      const res = await api.addNote(contact._id, {
        body: note, type: noteType, channel: noteChannel || undefined,
        ...(noteType === 'reply_logged'
          ? {
              outcome: replyType,
              enrollmentId: replyEnrollment && replyEnrollment !== 'none' ? replyEnrollment : undefined,
              restartDate: replyDef?.needsDate && restartDate ? restartDate : undefined,
              person: replyDef?.needsPerson ? replyPerson : undefined,
            }
          : {}),
      })
      setNote('')
      setReplyPerson({})
      setRestartDate('')
      if (noteType !== 'reply_logged') toast.success('Note saved')
      else {
        const r = res.reply
        toast.success(r && r.paused
          ? `Reply logged · ${r.paused} flow${r.paused === 1 ? '' : 's'} paused${r.respondTask ? ' · Respond task created' : ''}`
          : 'Reply logged')
      }
      load()
    } catch (err) {
      toast.error(err.message)
    }
  }

  // One of the list's bulk actions, applied to just this contact.
  async function one(action, value, message) {
    try {
      await api.bulkContacts({ ids: [contact._id], action, value })
      toast.success(message)
      setDialog(null)
      load()
    } catch (err) {
      toast.error(err.message)
    }
  }

  async function act(fn, message) {
    try {
      await fn()
      toast.success(message)
      load()
    } catch (err) {
      toast.error(err.message)
    }
  }

  return (
    <>
      <div className="topbar">
        <BackButton to="/contacts" />
        <div style={{ minWidth: 0 }}>
          <h1 className="truncate">{fullName(contact)}</h1>
          <div className="topbar-sub truncate">
            {[contact.title, contact.company?.name || contact.companyName].filter(Boolean).join(' · ') || 'No title or company recorded'}
          </div>
        </div>
        <div className="spacer" />
        <StatusPill value={contact.status} statusMap={statusMap} />
        <select
          className="select" style={{ maxWidth: 160 }} value={contact.status}
          onChange={(e) => {
            const status = e.target.value
            // Lost needs a reason first (G17).
            if (status && status === statusRoles.lost) setPendingLost(status)
            else act(() => api.updateContact(contact._id, { status }), 'Status updated')
          }}
        >
          {statuses.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
        </select>
        <button className="btn btn-sm" onClick={() => setDialog('edit')}>Edit</button>
      </div>

      <div className="page">
        {/* The same actions as the Contacts list, for this one contact. */}
        {(can('campaigns.enroll') || can('contacts.edit')) && (
          <div className="card contact-actions" style={{ marginBottom: 14 }}>
            <div className="row wrap" style={{ gap: 6, padding: '10px 14px' }}>
              {can('campaigns.enroll') && (
                <>
                  <button className="btn btn-sm btn-primary" onClick={() => setDialog('enroll')}>Add to campaign</button>
                  <button className="btn btn-sm" disabled={!enrollments.some((e) => ['active', 'paused'].includes(e.status))}
                    title={enrollments.some((e) => ['active', 'paused'].includes(e.status)) ? 'Move to another campaign' : 'Not in a campaign right now'}
                    onClick={() => setDialog('move')}>Move campaign</button>
                </>
              )}
              {can('contacts.edit') && (
                <>
                  <button className="btn btn-sm" onClick={() => setDialog('one-status')}>Set status</button>
                  <button className="btn btn-sm" onClick={() => setDialog('one-email')}>Email status</button>
                  <button className="btn btn-sm" onClick={() => setDialog('one-dnc')}>DNC status</button>
                  {can('contacts.viewAll') && <button className="btn btn-sm" onClick={() => setDialog('one-owner')}>Reassign</button>}
                  <button className="btn btn-sm" onClick={() => setDialog('one-tag')}>Tag</button>
                  <button className="btn btn-sm" onClick={() => setDialog('one-company')}>Set company</button>
                </>
              )}
            </div>
          </div>
        )}
        {contact.company?.locked && (
          <div className="banner banner-warn">
            <span>🔒</span>
            <div>
              <strong>{contact.company.name} is locked</strong> — {contact.company.lockReason || 'someone there replied or booked'}.
              Other contacts there are paused and no one new can be enrolled.{' '}
              <Link to={`/companies/${contact.company._id}`}>Open the company</Link> to clear it.
            </div>
          </div>
        )}
        {(contact.status === statusRoles.lost || contact.nurture) && (
          <div className="banner banner-info">
            <span>ℹ</span>
            <div>
              {contact.status === statusRoles.lost && (
                <><strong>Lost</strong>{contact.lostReason ? ` — ${contact.lostReason}` : ''}. </>
              )}
              {contact.nurture && <><strong>Nurture is on</strong> — kept on the monthly nurture emails.</>}
              {contact.restartDate && <> Check back on {new Date(contact.restartDate).toLocaleDateString()}.</>}
            </div>
          </div>
        )}
        {!contact.doNotContact && (contact.emailStatus && contact.emailStatus !== 'valid') && (
          <div className="banner banner-warn">
            <span>✉</span>
            <div>
              <strong>No email:</strong>{' '}
              {contact.emailStatus === 'bounced'
                ? 'this address bounced. Email steps are skipped; calls and LinkedIn carry on.'
                : `unsubscribed${contact.unsubscribedAt ? ` on ${dateTime(contact.unsubscribedAt)}` : ''}. Email steps are skipped; calls are still allowed unless DNC status says otherwise.`}
            </div>
          </div>
        )}
        {!contact.doNotContact && contact.dncStatus && contact.dncStatus !== 'clear' && (
          <div className="banner banner-warn">
            <span>☎</span>
            <div>
              <strong>No calls:</strong>{' '}
              {(dncStatuses.find((d) => d.value === contact.dncStatus) || {}).label || contact.dncStatus}.
              Call steps are skipped; email and LinkedIn carry on unless Email status says otherwise.
            </div>
          </div>
        )}
        {contact.doNotContact && (
          <div className="banner banner-danger">
            <span>⛔</span>
            <div>
              <strong>Do not contact.</strong>{' '}
              This contact is fully suppressed: no emails, calls or LinkedIn tasks are created for them.
            </div>
          </div>
        )}

        <div className="grid" style={{ gridTemplateColumns: 'minmax(0,1fr) 340px', alignItems: 'start' }}>
          {/* ---- Left column: work, campaigns, timeline ---- */}
          <div className="col" style={{ gap: 14 }}>
            {(pendingTasks.length > 0 || queuedMessages.length > 0) && (
              <div className="card">
                <div className="card-head"><h2>Open work</h2></div>
                <div className="card-body">
                  {pendingTasks.map((t) => (
                    <WorkItem key={t._id} task={{ ...t, contact }} onDone={load} />
                  ))}
                  {queuedMessages.map((m) => (
                    <div className="work-item" key={m._id}>
                      <div className="work-row" style={{ cursor: 'default' }}>
                        <Channel value="email" showLabel={false} />
                        <div className="work-main">
                          <div className="work-name truncate">{m.subject || '(no subject)'}</div>
                          <div className="work-meta">Draft waiting for approval · {m.stageName}</div>
                        </div>
                        <Link className="btn btn-sm" to="/outbox">Review →</Link>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="card">
              <div className="card-head">
                <h2 style={{ flex: 1 }}>Campaigns</h2>
                <span className="small faint">{active.length} active</span>
              </div>
              <div className="card-body">
                {enrollments.length === 0 ? (
                  <Empty icon="⚑" title="Not in any campaign"
                    action={can('campaigns.enroll') ? <button className="btn btn-primary btn-sm" onClick={() => setDialog('enroll')}>Add to a campaign</button> : null}>
                    Adding this contact to a campaign generates their first task or draft straight away.
                  </Empty>
                ) : (
                  enrollments.map((e) => (
                    <div key={e._id} className="work-item">
                      {/* Text keeps its width; the buttons drop below it when space is short. */}
                      <div className="work-row" style={{ cursor: 'default', flexWrap: 'wrap', rowGap: 8 }}>
                        <div className="work-main" style={{ flex: '1 1 240px', minWidth: 0 }}>
                          <div className="work-name">
                            {e.campaign
                              ? <Link to={`/campaigns/${e.campaign._id}`}>{e.campaign.name}</Link>
                              : <span className="faint">(deleted campaign)</span>}
                            {e.status !== 'active' && (
                              <span className="tag" style={{ marginLeft: 8 }}>
                                {e.status === 'paused'
                                  ? `paused — ${{ reply: 'they replied', company_lock: 'company locked', manual: 'by hand' }[e.pausedReason] || 'paused'}`
                                  : e.status}
                              </span>
                            )}
                          </div>
                          <div className="work-meta">
                            {e.currentStage ? (
                              <>
                                Stage {e.currentStageIndex + 1} of {e.totalStages} — {e.currentStage.name}
                                {' · '}<Channel value={e.currentStage.channel} />
                                {e.status === 'active' && e.dueAt && <> · moves on {relativeDate(e.dueAt)}</>}
                                {e.status === 'active' && !e.dueAt && e.heldForWork && (
                                  <span style={{ color: 'var(--warn)' }}> · waiting for this step’s task or email to be done</span>
                                )}
                              </>
                            ) : (
                              e.exitReason || 'Finished'
                            )}
                          </div>
                        </div>
                        {e.status === 'paused' && (
                          <div className="work-actions" style={{ flexWrap: 'wrap' }}>
                            <button className="btn btn-primary btn-sm"
                              onClick={() => act(() => api.resumeFlow(contact._id, e._id), 'Flow resumed')}>
                              Resume
                            </button>
                            <button className="btn btn-sm btn-ghost"
                              onClick={() => act(() => api.exitEnrollment(e._id, 'Removed from the contact page'), 'Removed from campaign')}>
                              Remove
                            </button>
                          </div>
                        )}
                        {e.status === 'active' && (
                          <div className="work-actions" style={{ flexWrap: 'wrap' }}>
                            <button className="btn btn-sm"
                              onClick={() => act(() => api.pauseFlow(contact._id, e._id), 'Flow paused')}>
                              Pause
                            </button>
                            <button className="btn btn-sm"
                              onClick={() => act(() => api.snoozeEnrollment(e._id, 7), 'Snoozed a week')}>
                              Snooze
                            </button>
                            {e.campaign?.stages?.length > 1 && (
                              <button className="btn btn-sm"
                                title="Jump to any stage of this campaign, skipping the ones in between (or going back)"
                                onClick={() => setMoveFor(e)}>
                                Move to stage
                              </button>
                            )}
                            <button className="btn btn-sm"
                              title="Skip this step for this contact: its open task or email is closed and they move to the next step now"
                              onClick={() => act(() => api.skipEnrollmentStep(e._id, 'Skipped from the contact page'),
                                e.currentStageIndex + 1 >= e.totalStages ? 'Step skipped — campaign finished' : 'Step skipped — moved to the next step')}>
                              Skip step →
                            </button>
                            <button className="btn btn-sm btn-ghost"
                              onClick={() => act(() => api.exitEnrollment(e._id, 'Removed from the contact page'), 'Removed from campaign')}>
                              Remove
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  ))
                )}
                {enrollments.length > 0 && can('campaigns.enroll') && (
                  <button className="btn btn-sm" style={{ marginTop: 6 }} onClick={() => setDialog('move')}>
                    Move to a different campaign
                  </button>
                )}
              </div>
            </div>

            <div className="card">
              <div className="card-head"><h2>Log something</h2></div>
              <div className="card-body">
                <div className="row" style={{ marginBottom: 8 }}>
                  <select className="select" style={{ maxWidth: 190 }} value={noteType}
                    onChange={(e) => setNoteType(e.target.value)}>
                    <option value="note">Note</option>
                    <option value="reply_logged">They replied</option>
                  </select>
                  {noteType === 'reply_logged' && (
                    <select className="select" style={{ maxWidth: 140 }} value={noteChannel}
                      onChange={(e) => changeReplyChannel(e.target.value)}>
                      <option value="email">Email</option>
                      <option value="linkedin">LinkedIn</option>
                      <option value="call">Call</option>
                    </select>
                  )}
                  {noteType === 'reply_logged' && (
                    <select className="select" style={{ maxWidth: 230 }} value={replyType}
                      onChange={(e) => setReplyType(e.target.value)}>
                      {replyOutcomes.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
                    </select>
                  )}
                </div>
                {noteType === 'reply_logged' && runningFlows.length > 1 && (
                  <div className="field" style={{ marginBottom: 8, maxWidth: 420 }}>
                    <label className="label">Which campaign is this reply about?</label>
                    <select className="select" value={replyEnrollment} onChange={(e) => setReplyEnrollment(e.target.value)}>
                      <option value="">Choose…</option>
                      {runningFlows.map((e) => (
                        <option key={e._id} value={e._id}>{e.campaign?.name || 'Campaign'}{e.status === 'paused' ? ' (paused)' : ''}</option>
                      ))}
                      <option value="none">None of these</option>
                    </select>
                    <div className="hint">The branch of that campaign's current stage decides what happens next.</div>
                  </div>
                )}
                <textarea
                  className="textarea" style={{ minHeight: 70 }} value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder={noteType === 'reply_logged'
                    ? 'Paste what they said. Logging a reply is what feeds the channel report.'
                    : 'Anything worth remembering.'}
                />
                <div className="row" style={{ marginTop: 8 }}>
                  <button className="btn btn-primary btn-sm" disabled={!note.trim() || needsCampaignPick}
                    onClick={() => saveNote(false)}>
                    Save
                  </button>
                  {needsCampaignPick && (
                    <span className="hint" style={{ margin: 0 }}>Pick which campaign the reply is about.</span>
                  )}
                </div>
                {noteType === 'reply_logged' && (
                  <>
                    <OutcomeFields def={replyDef} person={replyPerson} setPerson={setReplyPerson}
                      restartDate={restartDate} setRestartDate={setRestartDate} />
                    <NextStepBox preview={replyPreview} />
                  </>
                )}
                {confirmReply && (
                  <ConfirmNext
                    plan={replyPreview.plan}
                    onCancel={() => setConfirmReply(false)}
                    onConfirm={async () => { setConfirmReply(false); await saveNote(true) }}
                  />
                )}
              </div>
            </div>

            <div className="card">
              <div className="card-head">
                <h2 style={{ flex: 1 }}>Timeline</h2>
                <input className="input" style={{ maxWidth: 240, height: 32 }} type="search" aria-label="Search the timeline"
                  placeholder="Search notes and timeline…" value={tlSearch} onChange={(e) => setTlSearch(e.target.value)} />
                <span className="small faint" style={{ marginLeft: 8 }}>
                  {tlSearch.trim() ? `${shownActivities.length} of ${activities.length}` : activities.length} entries
                </span>
              </div>
              <div className="card-body">
                {activities.length === 0 ? (
                  <Empty icon="🕓" title="Nothing yet">Activity appears here as you work this contact.</Empty>
                ) : shownActivities.length === 0 ? (
                  <div className="small faint">Nothing on the timeline matches “{tlSearch.trim()}”.</div>
                ) : (
                  <div className="timeline">
                    {shownActivities.map((a) => (
                      <div className="tl-item" key={a._id}>
                        <span className={`tl-dot ${DOT_CLASS[a.type] || a.channel || ''}`} />
                        <div className="tl-title"><Mark text={a.title} q={tlSearch} /></div>
                        <div className="tl-meta">
                          {dateTime(a.createdAt)}
                          {a.user?.name && <> · {a.user.name}</>}
                          {a.campaign?.name && <> · {a.campaign.name}</>}
                          {!a.user && a.type === 'stage_advanced' && <> · automatic</>}
                        </div>
                        {a.body && <div className="tl-body"><Mark text={a.body} q={tlSearch} /></div>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* ---- Right column: the record ---- */}
          <div className="col" style={{ gap: 14 }}>
            <div className="card">
              <div className="card-head"><h2 style={{ flex: 1 }}>Details</h2></div>
              <div className="card-body" style={{ paddingTop: 8 }}>
                <Row label="Email">
                  {contact.email ? (
                    <div className="row" style={{ gap: 6 }}>
                      <a href={`mailto:${contact.email}`} className="truncate">{contact.email}</a>
                      <CopyButton text={contact.email} label="Copy" className="btn btn-ghost btn-sm" />
                    </div>
                  ) : null}
                </Row>
                <Row label="Phone">
                  {contact.phone ? (
                    <div className="row" style={{ gap: 6 }}>
                      <a href={`tel:${contact.phone}`}>{contact.phone}</a>
                      <CopyButton text={contact.phone} label="Copy" className="btn btn-ghost btn-sm" />
                    </div>
                  ) : null}
                </Row>
                <Row label="LinkedIn">
                  {contact.linkedinUrl ? (
                    <a href={linkedinUrl(contact.linkedinUrl)} target="_blank" rel="noreferrer noopener">Open profile ↗</a>
                  ) : null}
                </Row>
                <Row label="Company">
                  {contact.company ? (
                    <Link to={`/companies/${contact.company._id}`}>{contact.company.name}</Link>
                  ) : contact.companyName ? (
                    <span className="faint">{contact.companyName} (not linked)</span>
                  ) : null}
                </Row>
                <Row label="Location">{contact.location}</Row>
                <Row label="Timezone">{contact.timezone || <span className="faint">Not set</span>}</Row>
                <Row label="Owner">{contact.owner?.name}</Row>
                <Row label="Source">{contact.source}</Row>
                <Row label="Tags">
                  {contact.tags?.length ? (
                    <div className="row wrap" style={{ gap: 4 }}>
                      {contact.tags.map((t) => <span className="tag" key={t}>{t}</span>)}
                    </div>
                  ) : null}
                </Row>
                <Row label="Added">{dateTime(contact.createdAt)}</Row>
                <Row label="Last contacted">{contact.lastContactedAt ? relativeDate(contact.lastContactedAt) : <span className="faint">Never</span>}</Row>
              </div>
            </div>

            {contact.company ? (
              <div className="card">
                <div className="card-head">
                  <h2 style={{ flex: 1 }}>
                    <Link to={`/companies/${contact.company._id}`}>{contact.company.name}</Link>
                  </h2>
                </div>
                <div className="card-body" style={{ paddingTop: 8 }}>
                  <Row label="Industry">{contact.company.industry}</Row>
                  <Row label="Company size">{contact.company.employeeCount}</Row>
                  <Row label="Website">
                    {contact.company.website ? (
                      <a href={webUrl(contact.company.website)}
                        target="_blank" rel="noreferrer noopener" className="truncate">{contact.company.website}</a>
                    ) : null}
                  </Row>
                  <Row label="Company LinkedIn">
                    {contact.company.linkedinUrl ? (
                      <a href={linkedinUrl(contact.company.linkedinUrl, 'company')} target="_blank" rel="noreferrer noopener">Open ↗</a>
                    ) : null}
                  </Row>
                  <div className="divider" style={{ margin: '10px 0' }} />
                  <Row label="Current provider">{contact.company.currentProvider}</Row>
                  <Row label="Seats needed">{contact.company.seatsNeeded ?? null}</Row>
                  <Row label="Target roles">{contact.company.targetRoles}</Row>
                  <Row label="Contract timing">{contact.company.contractTiming}</Row>
                  <Row label="Budget">{contact.company.budgetRange}</Row>
                  <div className="hint" style={{ marginTop: 8 }}>
                    Qualification lives on the company, so everyone you know there shares it.{' '}
                    <Link to={`/companies/${contact.company._id}`}>Edit on the company →</Link>
                  </div>
                </div>
              </div>
            ) : (
              <div className="card">
                <div className="card-body">
                  <div className="small muted" style={{ marginBottom: 10 }}>
                    This contact is not linked to a company, so qualification details and the shared
                    timeline have nowhere to live.
                  </div>
                  <button className="btn btn-sm btn-block" onClick={() => setDialog('edit')}>
                    Link a company
                  </button>
                </div>
              </div>
            )}

            {customFields?.length > 0 && customFields.some((f) => f.active !== false) && (
              <div className="card">
                <div className="card-head"><h2>Additional details</h2></div>
                <div className="card-body" style={{ paddingTop: 8 }}>
                  {customFields.filter((f) => f.active !== false).map((f) => (
                    <Row key={f.key} label={f.label}>
                      <CustomFieldValue field={f} value={contact.customFields?.[f.key]} />
                    </Row>
                  ))}
                </div>
              </div>
            )}

            {contact.notes && (
              <div className="card">
                <div className="card-head"><h2>Notes</h2></div>
                <div className="card-body small" style={{ whiteSpace: 'pre-wrap' }}>{contact.notes}</div>
              </div>
            )}

            <div className="card">
              <div className="card-head"><h2>Outreach permissions</h2></div>
              <div className="card-body">
                <div className="field">
                  <label className="label">Email status</label>
                  <select className="select" value={contact.emailStatus || 'valid'}
                    onChange={(e) => act(() => api.updateContact(contact._id, { emailStatus: e.target.value }), 'Email status updated')}>
                    {emailStatuses.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                  <div className="hint">Unsubscribed stops emails only, and sets the contact to Lost.</div>
                </div>
                <div className="field">
                  <label className="label">DNC status</label>
                  <select className="select" value={contact.dncStatus || 'clear'}
                    onChange={(e) => act(() => api.updateContact(contact._id, { dncStatus: e.target.value }), 'DNC status updated')}>
                    {dncStatuses.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                  <div className="hint">Anything but Clear stops calls only. A do-not-call request also sets the contact to Lost.</div>
                </div>
                <label className="row small" style={{ gap: 8, marginBottom: 14, cursor: 'pointer' }}>
                  <input type="checkbox" className="checkbox" checked={!!contact.nurture}
                    onChange={(e) => act(() => api.updateContact(contact._id, { nurture: e.target.checked }),
                      e.target.checked ? 'Nurture on' : 'Nurture off')} />
                  Nurture (monthly nurture emails)
                </label>
                <button
                  className="btn btn-block btn-sm"
                  onClick={() =>
                    act(
                      () => api.updateContact(contact._id, { doNotContact: !contact.doNotContact }),
                      contact.doNotContact ? 'Flag cleared on the record' : 'Flagged do not contact'
                    )
                  }
                >
                  {contact.doNotContact ? 'Clear do-not-contact flag' : 'Flag do not contact (stops everything)'}
                </button>
                {contact.doNotContact && (
                  <div className="hint">
                    Clearing the flag here does not remove them from the global suppression list — do that in
                    Settings → Do Not Contact.
                  </div>
                )}
                {isAdmin && (
                  <button className="btn btn-danger btn-block btn-sm" style={{ marginTop: 8 }}
                    onClick={() => setDialog('delete')}>
                    Delete contact
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {dialog === 'edit' && (
        <Modal title="Edit contact" width="wide" onClose={() => setDialog(null)}>
          <ContactForm
            initial={contact} submitLabel="Save changes" onCancel={() => setDialog(null)}
            onSubmit={async (values) => {
              await api.updateContact(contact._id, values)
              toast.success('Contact updated')
              setDialog(null)
              load()
            }}
          />
        </Modal>
      )}

      {moveFor && (
        <MoveStageDialog enrollment={moveFor} onClose={() => setMoveFor(null)}
          onMove={(stageIndex, reason) => act(async () => {
            await api.setEnrollmentStage(moveFor._id, stageIndex, reason)
            setMoveFor(null)
          }, `Moved to stage ${stageIndex + 1}`)} />
      )}
      {(dialog === 'enroll' || dialog === 'move') && (
        <EnrollDialog
          mode={dialog} campaigns={campaigns} contactId={contact._id}
          onClose={() => setDialog(null)}
          onDone={(msg) => { toast.success(msg); setDialog(null); load() }}
        />
      )}

      {dialog === 'one-status' && (
        <PickOne
          title="Set status" initial={contact.status} options={statuses.map((s) => ({ value: s.value, label: s.label }))}
          onClose={() => setDialog(null)}
          onConfirm={(v) => {
            setDialog(null)
            // Lost needs a reason first (G17).
            if (v === statusRoles.lost) setPendingLost(v)
            else act(() => api.updateContact(contact._id, { status: v }), 'Status updated')
          }}
        />
      )}
      {dialog === 'one-email' && (
        <PickOne title="Set email status" initial={contact.emailStatus} options={emailStatuses}
          onClose={() => setDialog(null)} onConfirm={(v) => one('emailStatus', v, 'Email status updated')} />
      )}
      {dialog === 'one-dnc' && (
        <PickOne title="Set DNC status" initial={contact.dncStatus} options={dncStatuses}
          onClose={() => setDialog(null)} onConfirm={(v) => one('dncStatus', v, 'DNC status updated')} />
      )}
      {dialog === 'one-owner' && (
        <PickOne title="Reassign owner" initial={contact.owner?._id || contact.owner || ''}
          options={users.map((u) => ({ value: u.id, label: u.name }))}
          hint="Their open tasks and email drafts move to the new owner. Shared-queue work and steps given to a named person stay where they are."
          onClose={() => setDialog(null)} onConfirm={(v) => one('owner', v, 'Reassigned')} />
      )}
      {dialog === 'one-tag' && (
        <TagDialog existing={contact.tags || []} onClose={() => setDialog(null)}
          onConfirm={(tag, remove) => one(remove ? 'removeTag' : 'addTag', tag, remove ? 'Tag removed' : 'Tag added')} />
      )}
      {dialog === 'one-company' && (
        <SetCompanyDialog count={1} onClose={() => setDialog(null)}
          onConfirm={(companyId) => one('company', companyId, 'Company set')} />
      )}

      {pendingLost && (
        <LostReasonDialog
          initialReason={contact.lostReason} initialNurture={contact.nurture}
          onClose={() => setPendingLost(null)}
          onConfirm={async ({ lostReason, nurture }) => {
            await api.updateContact(contact._id, { status: pendingLost, lostReason, nurture })
            toast.success('Set to Lost')
            setPendingLost(null)
            load()
          }}
        />
      )}

      {dialog === 'delete' && (
        <Confirm
          danger title="Delete this contact" confirmLabel="Delete permanently"
          message="The contact, their whole timeline, tasks and queued emails are removed. This cannot be undone."
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            await api.deleteContact(contact._id)
            toast.success('Contact deleted')
            navigate('/contacts')
          }}
        />
      )}
    </>
  )
}

function EnrollDialog({ mode, campaigns, contactId, onClose, onDone }) {
  const [id, setId] = useState('')
  const [busy, setBusy] = useState(false)
  const toast = useToast()
  const chosen = campaigns.find((c) => c._id === id)

  async function go() {
    setBusy(true)
    try {
      if (mode === 'move') {
        const res = await api.moveContacts({ contactIds: [contactId], toCampaign: id })
        onDone(`Moved · ${res.cancelledTasks} task${res.cancelledTasks === 1 ? '' : 's'} and ${res.cancelledMessages} draft${res.cancelledMessages === 1 ? '' : 's'} cancelled`)
      } else {
        await api.enrollContacts(id, [contactId])
        onDone('Added to the campaign')
      }
    } catch (err) {
      toast.error(err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={mode === 'move' ? 'Move to another campaign' : 'Add to a campaign'}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button className={`btn ${mode === 'move' ? 'btn-danger' : 'btn-primary'}`} disabled={!id || busy} onClick={go}>
            {busy ? 'Working…' : mode === 'move' ? 'Move' : 'Add'}
          </button>
        </>
      }
    >
      {campaigns.length === 0 ? (
        <Empty icon="⚑" title="No campaigns yet">Create a campaign first.</Empty>
      ) : (
        <>
          <div className="field">
            <label className="label">Campaign</label>
            <CampaignSelect campaigns={campaigns} value={id} onChange={setId} autoFocus />
          </div>
          <div className="hint">
            {mode === 'move'
              ? 'Exits every campaign this contact is currently in, cancels their pending work, and starts them at stage 1 of the new one. The timeline keeps everything.'
              : 'The contact enters at stage 1 and their first task or draft is created immediately. Existing campaigns are left alone.'}
          </div>
          <CampaignChoiceHint campaign={chosen} />
        </>
      )}
    </Modal>
  )
}

/* Highlight the searched words inside a timeline entry. */
function Mark({ text, q }) {
  const words = String(q || '').trim().split(/\s+/).filter(Boolean)
  if (!words.length || !text) return text || null
  const rx = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi')
  return String(text).split(rx).map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part))
}

/* Jump this contact to any stage of the campaign — same as dragging the card
 * on the Outreach board. The open task/email of the current stage closes, the
 * chosen stage's work is created, and the move (with reason) is on the timeline. */
function MoveStageDialog({ enrollment, onClose, onMove }) {
  const stages = enrollment.campaign?.stages || []
  const current = enrollment.currentStageIndex
  const [to, setTo] = useState(current + 1 < stages.length ? current + 1 : 0)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const skipped = to > current + 1 ? to - current - 1 : 0
  return (
    <Modal title={`Move to stage — ${enrollment.campaign?.name || 'campaign'}`} onClose={onClose}
      footer={(
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || to === current}
            onClick={async () => { setBusy(true); await onMove(to, reason.trim()); setBusy(false) }}>
            {busy ? 'Moving…' : `Move to stage ${to + 1}`}
          </button>
        </>
      )}>
      <div className="small faint" style={{ marginBottom: 10 }}>
        Now on stage {current + 1} of {stages.length} — {stages[current]?.name || '(removed stage)'}
      </div>
      <div className="field">
        <label className="label">Move to</label>
        <select className="select" value={to} aria-label="Move to stage" onChange={(e) => setTo(Number(e.target.value))}>
          {stages.map((st, i) => (
            <option key={i} value={i} disabled={i === current}>
              Stage {i + 1} — {st.name} ({st.channel}){i === current ? ' · current' : ''}
            </option>
          ))}
        </select>
        <div className="hint">
          {to === current ? 'Pick a different stage.'
            : to < current ? `Goes back ${current - to} stage${current - to === 1 ? '' : 's'}.`
              : skipped ? `Skips ${skipped} stage${skipped === 1 ? '' : 's'} (${stages.slice(current + 1, to).map((x) => x.name).join(', ')}).`
                : 'Moves to the next stage now.'}
          {' '}The open task or email of the current stage is closed, and stage {to + 1}’s work is created.
        </div>
      </div>
      <div className="field">
        <label className="label">Reason (optional, saved to the timeline)</label>
        <textarea className="textarea" style={{ minHeight: 62 }} value={reason} onChange={(e) => setReason(e.target.value)}
          placeholder="e.g. Connection request has been pending for almost a month" />
      </div>
    </Modal>
  )
}
