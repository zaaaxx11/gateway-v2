import { Fragment, useState, useEffect, useCallback } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  RefreshCw,
  SearchIcon,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import api, { errMessage, num } from '@/lib/api'

/* ─── tipus ────────────────────────────────────────────────────────────── */

type AliveState = 'live' | 'unknown' | 'dead'

interface UnifiedModel {
  id: string
  canonical?: string
  display_name?: string
  enabled?: boolean
  curated?: boolean
  providers?: string[]
  provider_count?: number
  routes?: number
  upstream_ids?: Record<string, string>
  alive?: boolean | null
  latency_ms?: number | null
  price_in?: number | null
  price_out?: number | null
}

interface RawModel {
  id: string
  canonical?: string
  curated?: boolean
  alive?: boolean | null
  latency_ms?: number | null
  price_in?: number | null
  price_out?: number | null
  mismatch?: boolean
}

interface RawProvider {
  name: string
  base_url?: string
  enabled?: boolean
  strategy?: string
  priority?: number
  alive?: boolean | null
  status?: string | null
  latency_ms?: number | null
  model_count?: number
  keys_total?: number
  models?: RawModel[]
}

/* ─── helper presentasi (null-safe) ────────────────────────────────────── */

const fmtInt = (v: unknown) => {
  const n = Number(v)
  return Number.isFinite(n) ? n.toLocaleString('id-ID') : '—'
}

const fmtMs = (v: unknown) => {
  const n = Number(v)
  return Number.isFinite(n) ? `${Math.round(n).toLocaleString('id-ID')}ms` : '—'
}

const fmtPrice = (pin: unknown, pout: unknown) => {
  const a = Number(pin)
  const b = Number(pout)
  return `$${Number.isFinite(a) ? a.toFixed(2) : '0.00'} / $${
    Number.isFinite(b) ? b.toFixed(2) : '0.00'
  }`
}

/** null/unknown TIDAK boleh dirender "dead". */
function aliveStateOf(alive: unknown, status?: string | null): AliveState {
  if (alive === true) return 'live'
  const s = String(status ?? '').toLowerCase()
  if (alive === false && s !== '' && s !== 'unknown') return 'dead'
  return 'unknown'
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

/** Pencarian all-field client-side (AND antar token, case-insensitive). */
function matchesQuery(haystack: string[], q: string): boolean {
  const tokens = q.toLowerCase().split(/\s+/).filter(Boolean)
  if (!tokens.length) return true
  const lows = haystack.map((h) => String(h ?? '').toLowerCase())
  return tokens.every((t) => lows.some((h) => h.includes(t)))
}

function unifiedHaystack(m: UnifiedModel): string[] {
  return [
    String(m.id ?? ''),
    String(m.canonical ?? ''),
    String(m.display_name ?? ''),
    ...(m.providers ?? []).map(String),
    ...Object.values(m.upstream_ids ?? {}).map(String),
  ]
}

function rawHaystack(p: RawProvider, m: RawModel): string[] {
  return [String(p.name ?? ''), String(m.id ?? ''), String(m.canonical ?? '')]
}

/* ─── halaman ──────────────────────────────────────────────────────────── */

export function ModelsPage() {
  const [tab, setTab] = useState('unified')
  const [unified, setUnified] = useState<UnifiedModel[]>([])
  const [raw, setRaw] = useState<RawProvider[]>([])
  const [version, setVersion] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [searchQ, setSearchQ] = useState('')
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [toggling, setToggling] = useState<Record<string, boolean>>({})

  const fetchUnified = useCallback(async () => {
    const r = await api.get('/admin/models/unified?sort=providers')
    setUnified(Array.isArray(r.data?.models) ? r.data.models : [])
    setVersion(Number.isFinite(Number(r.data?.version)) ? Number(r.data.version) : null)
  }, [])

  const fetchRaw = useCallback(async () => {
    const r = await api.get('/admin/models/raw')
    setRaw(Array.isArray(r.data?.providers) ? r.data.providers : [])
  }, [])

  const fetchAll = useCallback(async () => {
    setRefreshing(true)
    setError(null)
    try {
      await Promise.all([fetchUnified(), fetchRaw()])
    } catch (e) {
      setError(errMessage(e, 'Gagal memuat model dari gateway.'))
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [fetchUnified, fetchRaw])

  useEffect(() => {
    fetchAll()
  }, [fetchAll])

  /**
   * Toggle ON/OFF model:
   * 1. optimistic — switch langsung pindah
   * 2. PUT /admin/models/display dengan boolean EKSPLISIT (toggles[id] = true/false,
   *    JSON.stringify aman — nilai tidak pernah undefined)
   * 3. re-read dari server (sumber kebenaran)
   * 4. gagal → rollback via refetch + pesan error
   */
  const toggleModel = async (modelId: string, currentEnabled: boolean) => {
    const nextEnabled: boolean = currentEnabled !== true // eksplisit true/false
    setToggling((prev) => ({ ...prev, [modelId]: true }))
    // optimistic
    setUnified((prev) =>
      prev.map((m) => (m.id === modelId ? { ...m, enabled: nextEnabled } : m)),
    )
    try {
      await api.put('/admin/models/display', {
        expected_version: num(version, 0),
        toggles: { [modelId]: nextEnabled },
      })
      // re-read dari server
      await fetchUnified()
      setError(null)
    } catch (e) {
      // rollback: muat ulang state asli dari server
      await fetchUnified()
      setError(
        errMessage(e, 'Toggle gagal — state dimuat ulang dari server.'),
      )
    } finally {
      setToggling((prev) => {
        const n = { ...prev }
        delete n[modelId]
        return n
      })
    }
  }

  const filteredUnified = (unified ?? []).filter((m) =>
    matchesQuery(unifiedHaystack(m), searchQ),
  )
  const filteredRaw = (raw ?? [])
    .map((p) => ({
      ...p,
      models: (p.models ?? []).filter((m) => matchesQuery(rawHaystack(p, m), searchQ)),
    }))
    .filter((p) => (p.models ?? []).length > 0 || !searchQ.trim())

  return (
    <>
      <Header>
        <div className='flex-1' />
        <ThemeSwitch />
        <ProfileDropdown />
      </Header>
      <Main>
        <div className='mb-4 flex items-center justify-between'>
          <h1 className='text-2xl font-bold tracking-tight'>Models</h1>
          <Button size='sm' variant='outline' onClick={fetchAll} disabled={refreshing}>
            <RefreshCw className={`mr-1 h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
        </div>

        {error && (
          <Card className='mb-4 border-destructive'>
            <CardContent className='flex items-center gap-2 py-3 text-sm text-destructive'>
              <AlertTriangle className='h-4 w-4' /> {error}
            </CardContent>
          </Card>
        )}

        <Tabs value={tab} onValueChange={setTab}>
          <div className='mb-4 flex items-center gap-4'>
            <TabsList>
              <TabsTrigger value='unified'>Unified</TabsTrigger>
              <TabsTrigger value='raw'>Raw per-provider</TabsTrigger>
            </TabsList>
            <div className='relative max-w-sm flex-1'>
              <SearchIcon className='absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground' />
              <Input
                placeholder='Cari model / provider / upstream id…'
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                className='h-9 pl-8'
              />
            </div>
            <span className='text-xs text-muted-foreground'>
              {tab === 'unified'
                ? `${filteredUnified.length} model`
                : `${filteredRaw.length} provider`}
            </span>
          </div>

          <TabsContent value='unified'>
            {loading ? (
              <p className='text-sm text-muted-foreground'>Loading…</p>
            ) : filteredUnified.length === 0 ? (
              <p className='text-sm text-muted-foreground'>Tidak ada model cocok.</p>
            ) : (
              <div className='rounded-md border'>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className='w-[30%]'>Model</TableHead>
                      <TableHead>Alive</TableHead>
                      <TableHead>Providers</TableHead>
                      <TableHead className='text-right'>Latency</TableHead>
                      <TableHead className='text-right'>Price (in/out 1M)</TableHead>
                      <TableHead className='text-right'>ON/OFF</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredUnified.map((m) => {
                      const enabled = m.enabled !== false
                      const state = aliveStateOf(m.alive)
                      const isOpen = expanded[m.id] ?? false
                      return (
                        <Fragment key={m.id}>
                          <TableRow className={enabled ? '' : 'opacity-60'}>
                            <TableCell className='font-mono text-xs'>
                              <button
                                type='button'
                                className='flex items-center gap-1 text-left hover:underline'
                                onClick={() =>
                                  setExpanded((prev) => ({ ...prev, [m.id]: !prev[m.id] }))
                                }
                              >
                                {isOpen ? (
                                  <ChevronDown className='h-3.5 w-3.5 flex-shrink-0' />
                                ) : (
                                  <ChevronRight className='h-3.5 w-3.5 flex-shrink-0' />
                                )}
                                <span className='truncate' title={m.id}>
                                  {m.display_name || m.id}
                                </span>
                              </button>
                              {m.curated && (
                                <Badge variant='secondary' className='ml-1 text-[10px]'>
                                  curated
                                </Badge>
                              )}
                            </TableCell>
                            <TableCell>
                              <AliveDot state={state} />
                            </TableCell>
                            <TableCell className='text-xs text-muted-foreground'>
                              {fmtInt(m.provider_count)} provider · {fmtInt(m.routes)} route
                            </TableCell>
                            <TableCell className='text-right text-xs tabular-nums'>
                              {fmtMs(m.latency_ms)}
                            </TableCell>
                            <TableCell className='text-right text-xs tabular-nums'>
                              {fmtPrice(m.price_in, m.price_out)}
                            </TableCell>
                            <TableCell className='text-right'>
                              <Switch
                                checked={enabled}
                                disabled={toggling[m.id] === true}
                                onCheckedChange={() => toggleModel(m.id, enabled)}
                              />
                            </TableCell>
                          </TableRow>
                          {isOpen && (
                            <TableRow>
                              <TableCell colSpan={6} className='bg-muted/40'>
                                <div className='space-y-1 py-1'>
                                  <div className='text-xs text-muted-foreground'>
                                    Upstream ids:
                                  </div>
                                  {Object.entries(m.upstream_ids ?? {}).map(([prov, upId]) => (
                                    <div key={prov} className='flex items-center gap-2 text-xs'>
                                      <Badge variant='outline' className='text-[10px]'>
                                        {prov}
                                      </Badge>
                                      <span className='font-mono'>{String(upId)}</span>
                                    </div>
                                  ))}
                                  {Object.keys(m.upstream_ids ?? {}).length === 0 && (
                                    <span className='text-xs text-muted-foreground'>—</span>
                                  )}
                                </div>
                              </TableCell>
                            </TableRow>
                          )}
                        </Fragment>
                      )
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </TabsContent>

          <TabsContent value='raw'>
            {loading ? (
              <p className='text-sm text-muted-foreground'>Loading…</p>
            ) : filteredRaw.length === 0 ? (
              <p className='text-sm text-muted-foreground'>Tidak ada provider cocok.</p>
            ) : (
              <div className='space-y-4'>
                {filteredRaw.map((p) => (
                  <Card key={p.name}>
                    <CardContent className='pt-4 pb-2'>
                      <div className='mb-2 flex items-center justify-between'>
                        <div className='flex items-center gap-2'>
                          <span className='text-sm font-medium'>{p.name}</span>
                          <Badge variant={p.enabled !== false ? 'default' : 'secondary'} className='text-[10px]'>
                            {p.enabled !== false ? 'on' : 'off'}
                          </Badge>
                          <AliveDot state={aliveStateOf(p.alive, p.status)} />
                        </div>
                        <span className='text-xs text-muted-foreground'>
                          {fmtInt(p.model_count)} models · {fmtInt(p.keys_total)} keys ·{' '}
                          {fmtMs(p.latency_ms)} · {p.strategy ?? '—'}
                        </span>
                      </div>
                      {(p.models ?? []).length === 0 ? (
                        <p className='py-1 text-xs text-muted-foreground'>
                          {searchQ.trim() ? 'Tidak ada model cocok filter.' : 'Tidak ada model terdaftar.'}
                        </p>
                      ) : (
                        <div className='max-h-[400px] overflow-y-auto rounded border'>
                          <Table>
                            <TableHeader>
                              <TableRow>
                                <TableHead>Model</TableHead>
                                <TableHead>Alive</TableHead>
                                <TableHead className='text-right'>Latency</TableHead>
                                <TableHead className='text-right'>Price (in/out 1M)</TableHead>
                              </TableRow>
                            </TableHeader>
                            <TableBody>
                              {(p.models ?? []).map((m) => (
                                <TableRow key={m.id}>
                                  <TableCell className='font-mono text-xs'>
                                    {m.id}
                                    {m.mismatch && (
                                      <Badge variant='destructive' className='ml-1 text-[9px]'>
                                        mismatch
                                      </Badge>
                                    )}
                                    {m.curated && (
                                      <Badge variant='secondary' className='ml-1 text-[9px]'>
                                        curated
                                      </Badge>
                                    )}
                                  </TableCell>
                                  <TableCell>
                                    <AliveDot state={aliveStateOf(m.alive)} />
                                  </TableCell>
                                  <TableCell className='text-right text-xs tabular-nums'>
                                    {fmtMs(m.latency_ms)}
                                  </TableCell>
                                  <TableCell className='text-right text-xs tabular-nums'>
                                    {fmtPrice(m.price_in, m.price_out)}
                                  </TableCell>
                                </TableRow>
                              ))}
                            </TableBody>
                          </Table>
                        </div>
                      )}
                    </CardContent>
                  </Card>
                ))}
              </div>
            )}
          </TabsContent>
        </Tabs>
      </Main>
    </>
  )
}