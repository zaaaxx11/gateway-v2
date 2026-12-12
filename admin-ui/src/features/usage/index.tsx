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
import {
  RefreshCw, AlertTriangle, X, SearchIcon,
} from 'lucide-react'

interface UsageRow {
  model: string
  provider: string
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  cost_usd: number
  cost_idr: number
  latency_ms: number
  status: string
  created_at: number
  key_preview: string
}

interface StatsSummary {
  windows: {
    today: { requests: number; tokens_in: number; tokens_out: number; total_tokens: number; cost_usd: number }
    d7: { requests: number; tokens_in: number; tokens_out: number; total_tokens: number; cost_usd: number }
    d30: { requests: number; tokens_in: number; tokens_out: number; total_tokens: number; cost_usd: number }
    all: { requests: number; tokens_in: number; tokens_out: number; total_tokens: number; cost_usd: number }
  }
}

export function UsagePage() {
  const [rows, setRows] = useState<UsageRow[]>([])
  const [stats, setStats] = useState<StatsSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  // Filters
  const [searchModel, setSearchModel] = useState('')
  const [filterStatus, setFilterStatus] = useState<'all' | 'ok' | 'error'>('all')
  const [autoRefresh, setAutoRefresh] = useState(true)

  const fetch = useCallback(async () => {
    setError(null)
    try {
      const [usageR, statsR] = await Promise.all([
        api.get('/admin/usage?recent=500'),
        api.get('/admin/stats/summary'),
      ])
      setRows(usageR.data?.recent ?? [])
      setStats(statsR.data)
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e.message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetch()
    if (!autoRefresh) return
    const t = setInterval(fetch, 30000)
    return () => clearInterval(t)
  }, [autoRefresh])

  const filteredRows = rows.filter(r => {
    if (filterStatus !== 'all' && r.status !== filterStatus) return false
    if (searchModel) {
      const q = searchModel.toLowerCase()
      if (!r.model?.toLowerCase().includes(q) && !r.provider?.toLowerCase().includes(q)) return false
    }
    return true
  })

  const formatTime = (ts: number) => {
    const d = new Date(ts * 1000)
    return d.toLocaleString()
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
          <h1 className="text-2xl font-bold tracking-tight">Usage Logs</h1>
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1 text-xs text-muted-foreground">
              <input type="checkbox" checked={autoRefresh} onChange={e => setAutoRefresh(e.target.checked)} />
              Auto (30s)
            </label>
            <Button size="sm" variant="outline" onClick={fetch} disabled={loading}>
              <RefreshCw className={`h-4 w-4 mr-1 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </Button>
          </div>
        </div>

        {error && (
          <Card className="border-destructive mb-4">
            <CardContent className="flex items-center justify-between py-3 text-destructive text-sm">
              <div className="flex items-center gap-2"><AlertTriangle className="h-4 w-4" />{error}</div>
              <Button variant="ghost" size="icon" onClick={() => setError(null)}><X className="h-4 w-4" /></Button>
            </CardContent>
          </Card>
        )}

        {/* Stats Cards */}
        {stats && (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
            {(['today', 'd7', 'd30', 'all'] as const).map(window => (
              <Card key={window}>
                <CardContent className="py-3 px-4">
                  <div className="text-xs text-muted-foreground mb-1 capitalize">{window}</div>
                  <div className="text-lg font-bold">{stats.windows[window].requests.toLocaleString()}</div>
                  <div className="text-xs text-muted-foreground">
                    <span className="tabular-nums">{stats.windows[window].tokens_in.toLocaleString()} in</span>
                    {' · '}
                    <span className="tabular-nums">{stats.windows[window].tokens_out.toLocaleString()} out</span>
                    {' · '}
                    <span className="tabular-nums">{stats.windows[window].total_tokens.toLocaleString()} tok</span>
                    {' · '}${stats.windows[window].cost_usd.toFixed(4)}
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}

        {/* Filters */}
        <div className="flex items-center gap-3 mb-3">
          <div className="relative flex-1 max-w-xs">
            <SearchIcon className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input
              placeholder="Filter by model/provider..."
              value={searchModel}
              onChange={e => setSearchModel(e.target.value)}
              className="pl-8 h-8 text-xs"
            />
          </div>
          <div className="flex gap-1">
            {(['all', 'ok', 'error'] as const).map(s => (
              <Badge
                key={s}
                variant={filterStatus === s ? 'default' : 'outline'}
                className="cursor-pointer text-[11px]"
                onClick={() => setFilterStatus(s)}
              >
                {s === 'all' ? 'All' : s === 'ok' ? 'OK' : 'Error'}
              </Badge>
            ))}
          </div>
          <span className="text-xs text-muted-foreground">{filteredRows.length} entries</span>
        </div>

        {loading && rows.length === 0 ? (
          <p className="text-muted-foreground text-sm">Loading…</p>
        ) : filteredRows.length === 0 ? (
          <p className="text-muted-foreground text-sm">No usage logs found.</p>
        ) : (
          <div className="space-y-1">
            {filteredRows.map((r, i) => (
              <Card key={`${r.created_at}-${i}`} className={r.status === 'error' ? 'border-destructive/50' : ''}>
                <CardContent className="py-2 px-3">
                  <div className="flex items-center justify-between text-xs">
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="font-mono truncate max-w-[180px]" title={r.model}>{r.model}</span>
                      <Badge variant="outline" className="text-[10px]">{r.provider}</Badge>
                      <Badge variant={r.status === 'ok' ? 'default' : 'destructive'} className="text-[10px]">
                        {r.status}
                      </Badge>
                    </div>
                    <div className="flex items-center gap-4 text-muted-foreground flex-shrink-0">
                      <span>{r.prompt_tokens?.toLocaleString()} in / {r.completion_tokens?.toLocaleString()} out</span>
                      <span>{r.latency_ms?.toLocaleString()}ms</span>
                      <span className="tabular-nums">${Number(r.cost_usd || 0).toFixed(6)}</span>
                      <span className="text-[10px] w-[120px] text-right">{formatTime(r.created_at)}</span>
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