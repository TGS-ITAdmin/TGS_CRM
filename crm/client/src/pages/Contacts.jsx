import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api, getToken } from '../api'
import { useAuth } from '../contexts/AuthContext.jsx'
import { useToast } from '../components/Toast.jsx'
import ContactForm from '../components/ContactForm.jsx'
import LostReasonDialog from '../components/LostReasonDialog.jsx'
import CampaignSelect, { CampaignChoiceHint } from '../components/CampaignSelect.jsx'
import { PickOne, SetCompanyDialog, TagDialog } from '../components/ContactBulkDialogs.jsx'
import SavedViews from '../components/SavedViews.jsx'
import { Channel, Confirm, Empty, Loading, Modal, Pager, StatusPill } from '../components/ui.jsx'
import { fullName, relativeDate, num, shortDate } from '../components/format.js'

const SNOOZE_LENGTHS = [[1, '1 day'], [2, '2 days'], [3, '3 days'], [7, '1 week'], [14, '2 weeks'], [30, '1 month']]
const SNOOZE_NAME = Object.fromEntries(SNOOZE_LENGTHS)

export default function Contacts() {
  const { statuses, statusMap, users, isAdmin, can, statusRoles, emailStatuses, dncStatuses } = useAuth()
  const toast = useToast()
  const [params, setParams] = useSearchParams()

  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [selected, setSelected] = useState(new Set())
  const [campaigns, setCampaigns] = useState([])
  const [dialog, setDialog] = useState(null) // 'new' | 'enroll' | 'move' | 'bulk-status' | 'bulk-owner' | 'tag' | 'delete'

  const query = useMemo(() => ({
    q: params.get('q') || '',
    status: params.get('status') || '',
    owner: params.get('owner') || '',
    campaign: params.get('campaign') || '',
    tag: params.get('tag') || '',
    snoozed: params.get('snoozed') || '',
    page: Number(params.get('page')) || 1,
    sort: params.get('sort') || 'lastActivityAt',
    dir: params.get('dir') || 'desc',
    limit: 50,
  }), [params])

  const setQuery = (patch) => {
    const next = new URLSearchParams(params)
    for (const [k, v] of Object.entries(patch)) {
      if (v === '' || v === null || v === undefined) next.delete(k)
      else next.set(k, String(v))
    }
    if (!('page' in patch)) next.delete('page')
    setParams(next)
  }

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setData(await api.listContacts(query))
    } catch (err) {
      toast.error(err.message)
    } finally {
      setLoading(false)
    }
  }, [query]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { load() }, [load])
  useEffect(() => {
    // All campaigns, paused included: the picker marks paused ones and greys out unusable ones.
    api.listCampaigns().then((d) => setCampaigns(d.campaigns)).catch(() => {})
  }, [])
  useEffect(() => { setSelected(new Set()) }, [query])

  const items = data?.items || []
  const allChecked = items.length > 0 && items.every((l) => selected.has(l._id))

  function toggle(id) {
    setSelected((s) => {
      const next = new Set(s)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  async function bulk(action, value, message, extra = {}) {
    try {
      const res = await api.bulkContacts({ ids: [...selected], action, value, ...extra })
      toast.success(`${message} — ${res.affected} contact${res.affected === 1 ? '' : 's'}`)
      setSelected(new Set())
      setDialog(null)
      load()
    } catch (err) {
      toast.error(err.message)
    }
  }

  function exportCsv() {
    // The export endpoint needs the bearer token, so fetch it and hand the
    // browser a blob rather than linking straight at the URL.
    fetch(`/api/contacts/export/csv${query.status ? `?status=${query.status}` : ''}`, {
      headers: { Authorization: `Bearer ${getToken()}` },
    })
      .then((r) => r.blob())
      .then((blob) => {
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = 'contacts.csv'
        a.click()
        URL.revokeObjectURL(url)
      })
      .catch(() => toast.error('Export failed'))
  }

  return (
    <>
      <div className="topbar">
        <div>
          <h1>Contacts</h1>
          <div className="topbar-sub">{data ? `${num(data.total)} in view` : 'Loading…'}</div>
        </div>
        <div className="spacer" />
        {can('contacts.import') && <Link className="btn btn-sm" to="/contacts/import">Import contacts</Link>}
        {can('contacts.export') && <button className="btn btn-sm" onClick={exportCsv}>Export</button>}
        {can('contacts.edit') && (
          <button className="btn btn-primary btn-sm" onClick={() => setDialog('new')}>+ New contact</button>
        )}
      </div>

      <div className="page">
        <SavedViews
          object="contact"
          activeViewId={params.get('view') || null}
          currentFilters={{ q: query.q, status: query.status, owner: query.owner, campaign: query.campaign, tag: query.tag, snoozed: query.snoozed }}
          currentSort={query.sort} currentDir={query.dir}
          onApply={(view) => {
            const next = new URLSearchParams()
            if (view) {
              for (const [k, v] of Object.entries(view.filters || {})) {
                if (v !== '' && v != null) next.set(k, String(v))
              }
              if (view.sort) next.set('sort', view.sort)
              if (view.dir) next.set('dir', view.dir)
              next.set('view', view._id)
            }
            setParams(next)
          }}
        />

        <div className="card" style={{ marginBottom: 14 }}>
          <div className="card-body tight">
            <div className="row wrap" style={{ padding: '6px 0' }}>
              <input
                className="input" style={{ maxWidth: 280 }} placeholder="Search name, company, email, phone…"
                defaultValue={query.q}
                onKeyDown={(e) => { if (e.key === 'Enter') setQuery({ q: e.target.value }) }}
              />
              <select className="select" style={{ maxWidth: 170 }} value={query.status}
                onChange={(e) => setQuery({ status: e.target.value })}>
                <option value="">All statuses</option>
                {statuses.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
              </select>
              <select className="select" style={{ maxWidth: 200 }} value={query.campaign}
                onChange={(e) => setQuery({ campaign: e.target.value })}>
                <option value="">Any campaign</option>
                {campaigns.map((c) => <option key={c._id} value={c._id}>{c.name}</option>)}
              </select>
              {can('contacts.viewAll') && (
                <select className="select" style={{ maxWidth: 170 }} value={query.owner}
                  onChange={(e) => setQuery({ owner: e.target.value })}>
                  <option value="">Any owner</option>
                  {users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                </select>
              )}
              <select className="select" style={{ maxWidth: 170 }} value={query.snoozed} aria-label="Snoozed"
                title="Contacts with an open task that is snoozed right now"
                onChange={(e) => setQuery({ snoozed: e.target.value })}>
                <option value="">Snoozed: any</option>
                <option value="all">Snoozed: all lengths</option>
                {SNOOZE_LENGTHS.map(([d, l]) => <option key={d} value={d}>Snoozed {l}</option>)}
              </select>
              {(query.q || query.status || query.campaign || query.owner || query.tag || query.snoozed) && (
                <button className="btn btn-ghost btn-sm" onClick={() => setParams(new URLSearchParams())}>
                  Clear filters
                </button>
              )}
            </div>
          </div>
        </div>

        {selected.size > 0 && (
          <div className="banner banner-info" style={{ alignItems: 'center' }}>
            <strong>{selected.size} selected</strong>
            <div className="row wrap" style={{ flex: 1 }}>
              {can('campaigns.enroll') && (
                <>
                  <button className="btn btn-sm" onClick={() => setDialog('enroll')}>Add to campaign</button>
                  <button className="btn btn-sm" onClick={() => setDialog('move')}>Move campaign</button>
                </>
              )}
              {can('contacts.edit') && (
                <>
                  <button className="btn btn-sm" onClick={() => setDialog('bulk-status')}>Set status</button>
                  <button className="btn btn-sm" onClick={() => setDialog('bulk-email')}>Email status</button>
                  <button className="btn btn-sm" onClick={() => setDialog('bulk-dnc')}>DNC status</button>
                  {can('contacts.viewAll') && <button className="btn btn-sm" onClick={() => setDialog('bulk-owner')}>Reassign</button>}
                  {can('contacts.viewAll') && (
                    <button className="btn btn-sm" onClick={() => setDialog('bulk-work')}
                      title="Move these contacts' open tasks and emails to someone else, or back to the shared queue, without changing the owner">
                      Hand over open work
                    </button>
                  )}
                  <button className="btn btn-sm" onClick={() => setDialog('tag')}>Tag</button>
                  <button className="btn btn-sm" onClick={() => setDialog('set-company')}>Set company</button>
                </>
              )}
              {can('contacts.delete') && <button className="btn btn-sm btn-danger" onClick={() => setDialog('delete')}>Delete</button>}
              <button className="btn btn-ghost btn-sm" onClick={() => setSelected(new Set())}>Clear</button>
            </div>
          </div>
        )}

        <div className="card">
          {loading ? (
            <Loading />
          ) : items.length === 0 ? (
            <Empty
              icon="👤" title="No contacts match"
              action={can('contacts.import')
                ? <Link className="btn btn-primary btn-sm" to="/contacts/import">Import a list</Link>
                : null}
            >
              {can('contacts.edit')
                ? 'Adjust the filters, add a contact by hand, or import a CSV.'
                : 'Adjust the filters — nothing here matches them right now.'}
            </Empty>
          ) : (
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th className="checkcol">
                      <input
                        type="checkbox" className="checkbox" checked={allChecked}
                        onChange={() =>
                          setSelected(allChecked ? new Set() : new Set(items.map((l) => l._id)))
                        }
                      />
                    </th>
                    <th>Name</th>
                    <th>Company</th>
                    <th>Status</th>
                    <th>Campaign / stage</th>
                    <th>Channels</th>
                    {can('contacts.viewAll') && <th>Owner</th>}
                    <th>Last activity</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((contact) => (
                    <tr key={contact._id} className={selected.has(contact._id) ? 'selected' : ''}>
                      <td className="checkcol">
                        <input type="checkbox" className="checkbox"
                          checked={selected.has(contact._id)} onChange={() => toggle(contact._id)} />
                      </td>
                      <td>
                        <Link to={`/contacts/${contact._id}`} className="strong">{fullName(contact)}</Link>
                        {contact.doNotContact && <span className="tag" style={{ marginLeft: 6, color: 'var(--danger)' }}>DNC</span>}
                        <div className="small faint truncate" style={{ maxWidth: 260 }}>
                          {contact.title || contact.email || '—'}
                        </div>
                      </td>
                      <td>
                        {contact.company ? (
                          <Link to={`/companies/${contact.company._id}`} className="truncate" style={{ display: 'block', maxWidth: 180 }}>
                            {contact.company.name}
                          </Link>
                        ) : (
                          <div className="truncate faint" style={{ maxWidth: 180 }}>{contact.companyName || '—'}</div>
                        )}
                        {contact.company?.seatsNeeded ? (
                          <div className="small faint">{contact.company.seatsNeeded} seats</div>
                        ) : null}
                      </td>
                      <td><StatusPill value={contact.status} statusMap={statusMap} /></td>
                      <td>
                        {contact.enrollments.length === 0 ? (
                          <span className="faint small">—</span>
                        ) : (
                          contact.enrollments.slice(0, 2).map((e) => (
                            <div key={e.id} className="small truncate" style={{ maxWidth: 220 }}>
                              <Link to={`/campaigns/${e.campaignId}`}>{e.campaignName}</Link>
                              <span className="faint"> · {e.stageName}</span>
                            </div>
                          ))
                        )}
                        {contact.enrollments.length > 2 && (
                          <div className="small faint">+{contact.enrollments.length - 2} more</div>
                        )}
                        {contact.snooze && (
                          <div className="small" style={{ color: 'var(--warn)' }} title={contact.snooze.reason || ''}>
                            ⏸ Snoozed {SNOOZE_NAME[contact.snooze.days] || (contact.snooze.days ? `${contact.snooze.days} days` : '')} · until {shortDate(contact.snooze.until)}
                          </div>
                        )}
                      </td>
                      <td>
                        <div className="row" style={{ gap: 4 }}>
                          {contact.linkedinUrl && <Channel value="linkedin" showLabel={false} />}
                          {contact.email && <Channel value="email" showLabel={false} />}
                          {contact.phone && <Channel value="call" showLabel={false} />}
                        </div>
                      </td>
                      {can('contacts.viewAll') && <td className="small">{contact.owner?.name || <span className="faint">—</span>}</td>}
                      <td className="small faint nowrap">{relativeDate(contact.lastActivityAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {data && (
            <div className="sticky-actions">
              <Pager page={data.page} pages={data.pages} total={data.total}
                onPage={(p) => setQuery({ page: p })} />
            </div>
          )}
        </div>
      </div>

      {dialog === 'new' && (
        <Modal title="New contact" width="wide" onClose={() => setDialog(null)}>
          <ContactForm
            submitLabel="Create contact"
            onCancel={() => setDialog(null)}
            onSubmit={async (values) => {
              await api.createContact(values)
              toast.success('Contact created')
              setDialog(null)
              load()
            }}
          />
        </Modal>
      )}

      {dialog === 'enroll' && (
        <CampaignPicker
          title={`Add ${selected.size} contact${selected.size === 1 ? '' : 's'} to a campaign`}
          campaigns={campaigns}
          confirmLabel="Add to campaign"
          note="Each contact enters at stage 1. A contact can run in several campaigns at once, so this does not remove them from anything they are already in."
          onClose={() => setDialog(null)}
          onConfirm={async (campaignId) => {
            const res = await api.enrollContacts(campaignId, [...selected])
            toast.success(`${res.enrolled} added${res.alreadyIn ? `, ${res.alreadyIn} already in it` : ''}`)
            setSelected(new Set())
            setDialog(null)
            load()
          }}
        />
      )}

      {dialog === 'move' && (
        <CampaignPicker
          title={`Move ${selected.size} contact${selected.size === 1 ? '' : 's'} to another campaign`}
          campaigns={campaigns}
          confirmLabel="Move contacts"
          danger
          note="This exits every campaign these contacts are currently in, cancels their pending tasks and queued emails, and enters them into the new campaign at stage 1. All history stays on the timeline."
          onClose={() => setDialog(null)}
          onConfirm={async (campaignId) => {
            const res = await api.moveContacts({ contactIds: [...selected], toCampaign: campaignId })
            toast.success(
              `${res.moved} moved · ${res.cancelledTasks} task${res.cancelledTasks === 1 ? '' : 's'} and ${res.cancelledMessages} draft${res.cancelledMessages === 1 ? '' : 's'} cancelled`
            )
            setSelected(new Set())
            setDialog(null)
            load()
          }}
        />
      )}

      {dialog === 'bulk-status' && (
        <PickOne
          title="Set status" options={statuses.map((s) => ({ value: s.value, label: s.label }))}
          onClose={() => setDialog(null)}
          onConfirm={(v) => {
            // Lost needs a reason for the batch (G17).
            if (v && v === statusRoles.lost) setDialog({ lostFor: v })
            else bulk('status', v, 'Status updated')
          }}
        />
      )}
      {dialog?.lostFor && (
        <LostReasonDialog
          count={selected.size}
          onClose={() => setDialog(null)}
          onConfirm={({ lostReason, nurture }) => bulk('status', dialog.lostFor, 'Set to Lost', { lostReason, nurture })}
        />
      )}
      {dialog === 'bulk-email' && (
        <PickOne
          title="Set email status" options={emailStatuses}
          onClose={() => setDialog(null)}
          onConfirm={(v) => bulk('emailStatus', v, 'Email status updated')}
        />
      )}
      {dialog === 'bulk-dnc' && (
        <PickOne
          title="Set DNC status" options={dncStatuses}
          onClose={() => setDialog(null)}
          onConfirm={(v) => bulk('dncStatus', v, 'DNC status updated')}
        />
      )}
      {dialog === 'bulk-owner' && (
        <PickOne
          title="Reassign owner" options={users.map((u) => ({ value: u.id, label: u.name }))}
          onClose={() => setDialog(null)}
          onConfirm={(v) => bulk('owner', v, 'Reassigned')}
        />
      )}
      {dialog === 'bulk-work' && (
        <HandOverDialog count={selected.size} users={users} onClose={() => setDialog(null)}
          onConfirm={async (action, userId) => {
            try {
              const res = await api.bulkWork({ action, contactIds: [...selected], userId })
              toast.success(action === 'reassign'
                ? `${res.moved} open item${res.moved === 1 ? '' : 's'} moved to ${res.to}. Owners unchanged.`
                : `${res.moved} open item${res.moved === 1 ? '' : 's'} put back in the queue${res.skipped ? ` (${res.skipped} have no queue)` : ''}.${res.emptyQueues?.length ? ` Nobody active is in: ${res.emptyQueues.join(', ')}.` : ''}`)
              setDialog(null)
              load()
            } catch (e) { toast.error(e.message) }
          }} />
      )}
      {dialog === 'set-company' && (
        <SetCompanyDialog
          count={selected.size}
          onClose={() => setDialog(null)}
          onConfirm={(companyId) => bulk('company', companyId, 'Company set')}
        />
      )}
      {dialog === 'tag' && (
        <TagDialog
          onClose={() => setDialog(null)}
          onConfirm={(tag, remove) => bulk(remove ? 'removeTag' : 'addTag', tag, remove ? 'Tag removed' : 'Tag added')}
        />
      )}
      {dialog === 'delete' && (
        <Confirm
          danger title="Delete contacts" confirmLabel={`Delete ${selected.size}`}
          message={`This permanently removes ${selected.size} contact${selected.size === 1 ? '' : 's'} along with their timeline, tasks and queued emails. It cannot be undone.`}
          onClose={() => setDialog(null)}
          onConfirm={() => bulk('delete', null, 'Deleted')}
        />
      )}
    </>
  )
}

function CampaignPicker({ title, campaigns, note, confirmLabel, danger, onConfirm, onClose }) {
  const [id, setId] = useState('')
  const [busy, setBusy] = useState(false)
  const toast = useToast()
  const chosen = campaigns.find((c) => c._id === id)

  return (
    <Modal
      title={title} onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button
            className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`} disabled={!id || busy}
            onClick={async () => {
              setBusy(true)
              try { await onConfirm(id) } catch (e) { toast.error(e.message) } finally { setBusy(false) }
            }}
          >
            {busy ? 'Working…' : confirmLabel}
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
            <CampaignSelect campaigns={campaigns} value={id} onChange={setId} />
          </div>
          <div className="hint">{note}</div>
          <CampaignChoiceHint campaign={chosen} />
        </>
      )}
    </Modal>
  )
}

/* Hand over the selected contacts' open tasks/emails without changing the owner. */
function HandOverDialog({ count, users, onClose, onConfirm }) {
  const [to, setTo] = useState('')
  const [busy, setBusy] = useState(false)
  const go = async (action) => { setBusy(true); await onConfirm(action, to); setBusy(false) }
  return (
    <Modal title={`Hand over open work — ${count} contact${count === 1 ? '' : 's'}`} onClose={onClose}
      footer={(
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn" disabled={busy} onClick={() => go('queue')}
            title="Calls → cold caller queue, LinkedIn → LinkedIn lead gen queue, email → Email lead gen queue">
            Put back in queue
          </button>
          <button className="btn btn-primary" disabled={busy || !to} onClick={() => go('reassign')}>Reassign tasks only</button>
        </>
      )}>
      <p className="small" style={{ marginTop: 0 }}>
        Moves the open tasks and unsent emails of these contacts. The contact owner stays the same; use
        <strong> Reassign</strong> to change the owner as well. Done and sent work is never touched.
      </p>
      <div className="field">
        <label className="label">Reassign to</label>
        <select className="select" value={to} aria-label="Hand over to" onChange={(e) => setTo(e.target.value)}>
          <option value="">Pick a person…</option>
          {users.filter((u) => u.active !== false).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
        </select>
        <div className="hint">Or click <strong>Put back in queue</strong> so anyone in that channel's role can claim them.</div>
      </div>
    </Modal>
  )
}
