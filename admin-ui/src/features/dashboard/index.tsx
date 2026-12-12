import { useState, useEffect, useCallback } from 'react'
import {
  Activity,
  AlertTriangle,
  Cpu,
  DollarSign,
  Gauge,
  RefreshCw,
  Server,
  Timer,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'
import api, { num } from '@/lib/api'

/* ─── tipus (null-guard: semua field opsional) ─────────────────────────── */

type AliveState = 'live' | 'unknown' | 'dead'

interface StatusProvider {
  name: string
  alive?: boolean | null
  status?: string | null
  latency_ms?: number | null
  model_count?: number | null
}

interface UnifiedModel {
  id: string
  display_name?: string
  enabled?: boolean
  providers?: string[]
  provider_count?: number
  alive?: boolean | null
  latency_ms?: number | null
  price_in?: number | null
  price_out?: number | null
}

interface StatsWindow {
  requests?: number
  tokens_in?: number
  tokens_out?: number
  total_tokens?: number
  cost_usd?: number | null
  cost_idr?: number | null
}

interface StatsSummary {
  windows?: Record<string, StatsWindow>
  usage_rows?: number
}

/* ─── helper presentasi (null-safe) ────────────────────────────────────── */

const dash = (v: unknown) => (v == null || Number.isNaN(Number(v)) ? '—' : String(v))

const fmtInt = (v: unknown) => {
  const n = Number(v)
  return Number.isFinite(n) ? n.toLocaleString('id-ID') : '—'
}

const fmtUsd = (v: unknown) => {
  const n = Number(v)
  return Number.isFinite(n) ? `$${n.toFixed(2)}` : '—'
}

const fmtMs = (v: unknown) => {
  const n = Number(v)
  return Number.isFinite(n) ? `${Math.round(n).toLocaleString('id-ID')}ms` : '—'
}

const fmtPrice = (pin: unknown, pout: unknown) => {
  const a = Number(pin)
  const b = Number(pout)
  if (!Number.isFinite(a) && !Number.isFinite(b)) return '—'
  return `$${Number.isFinite(a) ? a.toFixed(2) : '0.00'} / $${
    Number.isFinite(b) ? b.toFixed(2) : '0.00'
  }`
}

/** Status ALIVE dari data asli — null/unknown TIDAK dirender "dead". */
function aliveStateOf(model: UnifiedModel, provStatus: Map<string, StatusProvider>): AliveState {
  const names = model.providers ?? []
  if (names.length === 0) return 'unknown'
  const states = names.map((n) => {
    const st = provStatus.get(n)
    const status = String(st?.status ?? '').toLowerCase()
    if (st?.alive === true || status === 'alive') return 'live' as AliveState
    if (status === '' || status === 'unknown' || status == null) return 'unknown' as AliveState
    return 'dead' as AliveState
  })
  if (states.includes('live')) return 'live'
  if (states.every((s) => s === 'unknown')) return 'unknown'
  return 'dead'
}

function AliveDot({ state }: { state: AliveState }) {
  const color =
    state === 'live'
      ? 'bg-emerald-500'
      : state === 'unknown'
        ? 'bg-muted-foreground/50'
        : 'bg-red-500'
  const label = state === 'live' ? 'live' : state === 'unknown' ? 'unknown' : 'dead'
  return (
    <span className='inline-flex items-center gap-1.5 text-xs'>
      <span className={`inline-block h-2.5 w-2.5 rounded-full ${color}`} />
      {label}
    </span>
  )
}

/* ─── halaman ──────────────────────────────────────────────────────────── */

function StatCard({
  title,
  value,
  sub,
  icon: Icon,
}: {
  title: string
  value: string
  sub?: string
  icon: React.ComponentType<{ className?: string }>
}) {
  return (
    <Card>
      <CardHeader className='flex flex-row items-center justify-between pb-2 space-y-0'>
        <CardTitle className='text-sm font-medium'>{title}</CardTitle>
        <Icon className='h-4 w-4 text-muted-foreground' />
      </CardHeader>
      <CardContent>
        <div className='text-2xl font-bold tabular-nums'>{value}</div>
        {sub && <p className='mt-1 text-xs text-muted-foreground'>{sub}</p>}
      </CardContent>
    </Card>
  )
}

export function Dashboard() {
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [status, setStatus] = useState<{
    providers: StatusProvider[]
    total_models?: number
    uptime_s?: number
    db?: { keys?: number; usage_rows?: number }
  }>({ providers: [] })
  const [stats, setStats] = useState<StatsSummary>({})
  const [models, setModels] = useState<UnifiedModel[]>([])

  /** Fetch dengan AbortController 30s + Promise.allSettled (health best-effort). */
  const fetchAll = useCallback(async () => {
    setRefreshing(true)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30_000)
    try {
      const [statusR, statsR, unifiedR] = await Promise.allSettled([
        api.get('/admin/status', { signal: controller.signal }),
        api.get('/admin/stats/summary', { signal: controller.signal }),
        api.get('/admin/models/unified?sort=name', { signal: controller.signal }),
      ])
      if (statusR.status === 'fulfilled') {
        setStatus({
          providers: Array.isArray(statusR.value.data?.providers) ? statusR.value.data.providers : [],
          total_models: statusR.value.data?.total_models ?? undefined,
          uptime_s: statusR.value.data?.uptime_s ?? undefined,
          db: statusR.value.data?.db ?? undefined,
        })
      }
      if (statsR.status === 'fulfilled') setStats(statsR.value.data ?? {})
      if (unifiedR.status === 'fulfilled') {
        setModels(Array.isArray(unifiedR.value.data?.models) ? unifiedR.value.data.models : [])
      }
      const failures = [statusR, statsR, unifiedR].filter((r) => r.status === 'rejected')
      if (failures.length === 3) {
        setError('Semua endpoint gagal dimuat — periksa koneksi gateway / admin key.')
      } else if (failures.length > 0) {
        setError('Sebagian data gagal dimuat (ditampilkan apa adanya).')
      } else {
        setError(null)
      }
    } finally {
      clearTimeout(timer)
      setLoading(false)
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    fetchAll()
    const t = setInterval(fetchAll, 30_000)
    return () => clearInterval(t)
  }, [fetchAll])

  /* ─── turunan (null-guard penuh) ─── */
  const provStatus = new Map<string, StatusProvider>()
  for (const p of status.providers ?? []) if (p?.name) provStatus.set(p.name, p)

  const today: StatsWindow = stats?.windows?.today ?? {}
  const latencies = (status.providers ?? [])
    .map((p) => Number(p?.latency_ms))
    .filter((n) => Number.isFinite(n) && n > 0)
  const avgLatency = latencies.length
    ? latencies.reduce((a, b) => a + b, 0) / latencies.length
    : null

  const enabledModels = (models ?? []).filter((m) => m?.enabled !== false)
  const tableRows = enabledModels
    .map((m) => ({ m, state: aliveStateOf(m, provStatus) }))
    .sort((a, b) => {
      const order: Record<AliveState, number> = { live: 0, unknown: 1, dead: 2 }
      return order[a.state] - order[b.state] || String(a.m.id).localeCompare(String(b.m.id))
    })
    .slice(0, 50)

  return (
    <>
      <Header>
        <Search />
        <div className='ml-auto flex items-center gap-3'>
          <Button size='sm' variant='outline' onClick={fetchAll} disabled={refreshing}>
            <RefreshCw className={`mr-1 h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
          <ThemeSwitch />
          <ProfileDropdown />
        </div>
      </Header>
      <Main>
        <div className='mb-4 flex items-center justify-between'>
          <h1 className='text-2xl font-bold tracking-tight'>Dashboard</h1>
          <span className='text-xs text-muted-foreground'>poll 30s · refresh manual tersedia</span>
        </div>

        {error && (
          <Card className='mb-4 border-destructive'>
            <CardContent className='flex items-center gap-2 py-3 text-sm text-destructive'>
              <AlertTriangle className='h-4 w-4' /> {error}
            </CardContent>
          </Card>
        )}

        <div className='mb-6 grid gap-4 md:grid-cols-2 lg:grid-cols-4'>
          <StatCard
            title='Requests (hari ini)'
            value={loading ? '—' : fmtInt(today?.requests)}
            sub={`${fmtInt(stats?.windows?.all?.requests)} all-time`}
            icon={Activity}
          />
          <StatCard
            title='Cost (hari ini)'
            value={loading ? '—' : fmtUsd(today?.cost_usd)}
            sub={`${fmtInt(today?.total_tokens)} token`}
            icon={DollarSign}
          />
          <StatCard
            title='Avg Latency (provider alive)'
            value={loading ? '—' : fmtMs(avgLatency)}
            sub={`${provStatus.size} provider terdaftar`}
            icon={Timer}
          />
          <StatCard
            title='Uptime Gateway'
            value={loading ? '—' : dash(status.uptime_s != null ? `${Math.floor(num(status.uptime_s) / 3600)}j ${Math.floor((num(status.uptime_s) % 3600) / 60)}m` : null)}
            sub={`${fmtInt(status?.db?.keys)} API key · ${fmtInt(status?.db?.usage_rows)} log usage`}
            icon={Gauge}
          />
        </div>

        <Card>
          <CardHeader>
            <CardTitle className='flex items-center gap-2 text-base'>
              <Cpu className='h-4 w-4' /> Status Model
              <Badge variant='secondary' className='ml-1 text-xs'>
                {tableRows.length} ditampilkan / {enabledModels.length} aktif
              </Badge>
            </CardTitle>
          </CardHeader>
          <CardContent>
            {loading ? (
              <p className='text-sm text-muted-foreground'>Loading…</p>
            ) : tableRows.length === 0 ? (
              <p className='text-sm text-muted-foreground'>Tidak ada model aktif.</p>
            ) : (
              <div className='max-h-[60vh] overflow-y-auto'>
                <table className='w-full text-sm'>
                  <thead className='sticky top-0 bg-background text-xs text-muted-foreground'>
                    <tr className='border-b'>
                      <th className='py-2 text-left font-medium'>Model</th>
                      <th className='py-2 text-left font-medium'>Alive</th>
                      <th className='py-2 text-left font-medium'>Providers</th>
                      <th className='py-2 text-right font-medium'>Latency</th>
                      <th className='py-2 text-right font-medium'>Price (in/out per 1M)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tableRows.map(({ m, state }) => (
                      <tr key={m.id} className='border-b last:border-0'>
                        <td className='py-1.5 pr-2 font-mono text-xs'>
                          {m.display_name || m.id}
                        </td>
                        <td className='py-1.5 pr-2'>
                          <AliveDot state={state} />
                        </td>
                        <td className='py-1.5 pr-2'>
                          <span className='text-xs text-muted-foreground'>
                            {(m.providers ?? []).join(', ') || '—'}
                          </span>
                        </td>
                        <td className='py-1.5 text-right tabular-nums text-xs'>
                          {fmtMs(m.latency_ms)}
                        </td>
                        <td className='py-1.5 text-right tabular-nums text-xs'>
                          {fmtPrice(m.price_in, m.price_out)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>

        <div className='mt-4 grid gap-4 md:grid-cols-3'>
          <Card>
            <CardHeader className='flex flex-row items-center justify-between pb-2 space-y-0'>
              <CardTitle className='text-sm font-medium'>Provider Alive</CardTitle>
              <Server className='h-4 w-4 text-muted-foreground' />
            </CardHeader>
            <CardContent className='text-2xl font-bold tabular-nums'>
              {(status.providers ?? []).filter((p) => p?.alive === true).length}
              <span className='text-base text-muted-foreground'>
                {' '}/ {(status.providers ?? []).length}
              </span>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className='pb-2'>
              <CardTitle className='text-sm font-medium'>Total Model (katalog)</CardTitle>
            </CardHeader>
            <CardContent className='text-2xl font-bold tabular-nums'>
              {loading ? '—' : fmtInt(status.total_models)}
            </CardContent>
          </Card>
          <Card>
            <CardHeader className='pb-2'>
              <CardTitle className='text-sm font-medium'>Rate USD/IDR</CardTitle>
            </CardHeader>
            <CardContent className='text-2xl font-bold tabular-nums'>
              {fmtInt((status as { rate?: { usd_idr?: number } }).rate?.usd_idr)}
            </CardContent>
          </Card>
        </div>
      </Main>
    </>
  )
}