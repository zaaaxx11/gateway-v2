import { useState, useEffect, useCallback } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import api from '@/lib/api'
import { RefreshCw, SearchIcon, AlertTriangle, X } from 'lucide-react'

interface AuditRow {
  id: number
  actor: string
  action: string
  target: string | null
  detail: any
  ip: string
  created_at: number
}

export function AuditPage() {
  const [logs, setLogs] = useState<AuditRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [searchAction, setSearchAction] = useState('')

  const fetch = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const r = await api.get('/admin/audit')
      setLogs(r.data?.audit ?? [])
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e.message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { fetch() }, [])

  const filteredLogs = logs.filter(l => {
    if (!searchAction) return true
    const q = searchAction.toLowerCase()
    return (
      l.action?.toLowerCase().includes(q) ||
      (l.target && l.target.toLowerCase().includes(q)) ||
      (typeof l.detail === 'string' && l.detail.toLowerCase().includes(q))
    )
  })

  const formatTime = (ts: number) => {
    const d = new Date(ts * 1000)
    return d.toLocaleString()
  }

  const formatDetail = (detail: any): string => {
    if (!detail) return ''
    if (typeof detail === 'string') return detail
    try {
      // Show preview of object details
      if (typeof detail === 'object') {
        const d = { ...detail }
        // Truncate long fields
        for (const k of Object.keys(d)) {
          if (typeof d[k] === 'string' && d[k].length > 80) d[k] = d[k].slice(0, 77) + '...'
        }
        return JSON.stringify(d)
      }
      return JSON.stringify(detail)
    } catch {
      return String(detail)
    }
  }

  const actionVariant = (action: string): 'default' | 'secondary' | 'destructive' | 'outline' => {
    if (action.includes('delete') || action.includes('revoke')) return 'destructive'
    if (action.includes('create') || action.includes('add')) return 'default'
    if (action.includes('toggle') || action.includes('update') || action.includes('edit')) return 'secondary'
    return 'outline'
  }

  return (
    <>
      <Header>
        <div className="flex-1" />
        <ThemeSwitch />
        <ProfileDropdown />
      </Header>
      <Main>
        <div className="flex items-center justify-between mb-4">
          <h1 className="text-2xl font-bold tracking-tight">Audit Trail</h1>
          <Button size="sm" variant="outline" onClick={fetch} disabled={loading}>
            <RefreshCw className={`h-4 w-4 mr-1 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
        </div>

        {error && (
          <Card className="border-destructive mb-4">
            <CardContent className="flex items-center justify-between py-3 text-destructive text-sm">
              <div className="flex items-center gap-2"><AlertTriangle className="h-4 w-4" />{error}</div>
              <Button variant="ghost" size="icon" onClick={() => setError(null)}><X className="h-4 w-4" /></Button>
            </CardContent>
          </Card>
        )}

        {/* Search filter */}
        <div className="flex items-center gap-3 mb-3">
          <div className="relative flex-1 max-w-xs">
            <SearchIcon className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input
              placeholder="Filter by action/target..."
              value={searchAction}
              onChange={e => setSearchAction(e.target.value)}
              className="pl-8 h-8 text-xs"
            />
          </div>
          <span className="text-xs text-muted-foreground">{filteredLogs.length} entries</span>
        </div>

        {loading ? (
          <p className="text-muted-foreground text-sm">Loading…</p>
        ) : filteredLogs.length === 0 ? (
          <p className="text-muted-foreground text-sm">No audit entries found.</p>
        ) : (
          <div className="space-y-1">
            {filteredLogs.map((l) => (
              <Card key={l.id}>
                <CardContent className="py-2 px-3 text-xs">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <Badge variant={actionVariant(l.action)} className="text-[10px] flex-shrink-0">
                        {l.action}
                      </Badge>
                      {l.target && (
                        <span className="font-mono text-[11px] flex-shrink-0">#{l.target}</span>
                      )}
                      <span className="text-muted-foreground truncate" title={formatDetail(l.detail)}>
                        {formatDetail(l.detail)}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 flex-shrink-0 ml-3">
                      <span className="text-muted-foreground text-[10px]">{l.actor}</span>
                      <span className="text-muted-foreground text-[10px]">{l.ip}</span>
                      <span className="text-muted-foreground text-[10px] w-[130px] text-right">{formatTime(l.created_at)}</span>
                    </div>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </Main>
    </>
  )
}