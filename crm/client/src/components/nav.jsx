import { useCallback, useEffect } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'

/* Lists keep their filters in the page address (?owner=…&status=…), so the
 * browser's own Back button brings them back. The ← button on a record does
 * the same: it goes back to wherever you came from, filters and all. When
 * there is nothing to go back to (a link opened in a new tab), it opens the
 * list with the filters you last used on it in this tab. */

const LISTS = ['/contacts', '/companies', '/deals', '/quotes', '/campaigns', '/calls', '/outbox', '/duplicates', '/products', '/activity-log', '/reports', '/board']
const KEY = 'crm_last_list:'

function store(path, value) {
  try { sessionStorage.setItem(KEY + path, value) } catch { /* private mode: fine */ }
}
function lastUrl(path) {
  try { return sessionStorage.getItem(KEY + path) || path } catch { return path }
}

// Called once in the app shell: remembers the last address of each list.
export function useRememberLists() {
  const location = useLocation()
  useEffect(() => {
    const list = LISTS.find((p) => location.pathname === p || (p === '/board' && location.pathname.startsWith('/board/')))
    if (list) store(list, location.pathname + location.search)
  }, [location.pathname, location.search])
}

export function BackButton({ to, label = 'Back' }) {
  const navigate = useNavigate()
  const location = useLocation()
  const canGoBack = location.key !== 'default' && (window.history.state?.idx ?? 0) > 0
  return (
    <button
      type="button"
      className="back-btn"
      title={label}
      aria-label={label}
      onClick={() => (canGoBack ? navigate(-1) : navigate(lastUrl(to)))}
    >
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M19 12H5" />
        <path d="M12 19l-7-7 7-7" />
      </svg>
    </button>
  )
}

/* A filter kept in the page address instead of memory. Changing it replaces
 * the current address (no extra Back steps), and the default is left out. */
export function useUrlState(name, fallback = '') {
  const [params, setParams] = useSearchParams()
  const raw = params.get(name)
  const value = raw === null ? fallback
    : typeof fallback === 'boolean' ? raw === '1'
      : typeof fallback === 'number' ? Number(raw) || fallback
        : raw
  const set = useCallback((v) => {
    setParams((prev) => {
      const next = new URLSearchParams(prev)
      const val = typeof v === 'function' ? v(value) : v
      if (val === fallback || val === '' || val === null || val === undefined) next.delete(name)
      else next.set(name, typeof val === 'boolean' ? (val ? '1' : '0') : String(val))
      // A new filter starts again at page 1.
      if (name !== 'page') next.delete('page')
      return next
    }, { replace: true })
  }, [name, fallback, value, setParams])
  return [value, set]
}
