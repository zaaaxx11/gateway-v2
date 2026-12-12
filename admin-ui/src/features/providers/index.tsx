import { useState, useEffect, useCallback } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogClose } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import api from '@/lib/api'
import {
  RefreshCw, Key, Trash2, Settings, AlertTriangle, X,
  Activity, Wifi, Clock, SearchIcon, Search, Plus,
} from 'lucide-react'

interface ProviderKey {
  preview: string
  status: string
  fails: number
  cooldown_until: number
  last_error: string | null
}

interface Provider {
  name: string
  base_url: string
  enabled: boolean
  strategy: string
  priority: number
  proxy?: string | null
  keys_total: number
  keys_working: number
  keys_cooldown: number
  keys_failed: number
  keys: ProviderKey[]
}

interface HealthProvider {
  name: string
  enabled: boolean
  base_url: string
  model_count: number
  key_count: number
  status: string
  latency_ms: number | null
}

interface ModelStatus {
  provider: string
  status: string
  latency_ms: number
  last_checked: number
  error_msg?: string
}

interface ScanResult {
  ok: boolean
  provider: string
  discovered: number
  total_models: number
  models: string[]
}

const STRATEGY_OPTIONS = ['round_robin', 'failover'] as const

function statusBadge(status: string) {
  if (status === 'alive') return <Badge className="bg-green-600 hover:bg-green-700 text-[10px]">alive</Badge>
  if (status === 'degraded') return <Badge variant="secondary" className="text-[10px] bg-yellow-600 hover:bg-yellow-700">degraded</Badge>
  if (status === 'down' || status === 'dead') return <Badge variant="destructive" className="text-[10px]">down</Badge>
  return <Badge variant="outline" className="text-[10px]">{status || 'unknown'}</Badge>
}

function HealthTab() {
  const [healthProviders, setHealthProviders] = useState<HealthProvider[]>([])
  const [modelStatuses, setModelStatuses] = useState<ModelStatus[]>([])
  const [totalAlive, setTotalAlive] = useState(0)
  const [totalModels, setTotalModels] = useState(0)
  const [loading, setLoading] = useState(true)
  const [healthSearch, setHealthSearch] = useState('')
  const [error, setError] = useState<string | null>(null)

  const fetchHealth = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [hpR, msR] = await Promise.all([
        api.get('/admin/health/providers'),
        api.get('/admin/models/status'),
      ])
      setHealthProviders(hpR.data?.providers ?? [])
      setModelStatuses(msR.data?.models ?? [])
      setTotalAlive(msR.data?.alive ?? 0)
      setTotalModels(msR.data?.total ?? 0)
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e.message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { fetchHealth() }, [])
  useEffect(() => {
    const t = setInterval(fetchHealth, 30000)
    return () => clearInterval(t)
  }, [fetchHealth])

  const filteredModels = healthSearch
    ? modelStatuses.filter(m => m.provider.toLowerCase().includes(healthSearch.toLowerCase()))
    : modelStatuses

  function fmtTime(ts: number | null) {
    if (!ts) return '—'
    const d = new Date(ts * 1000)
    return d.toLocaleTimeString()
  }

  return (
    <div className="space-y-6">
      {error && (
        <Card className="border-destructive">
          <CardContent className="flex items-center justify-between py-3 text-destructive text-sm">
            <div className="flex items-center gap-2"><AlertTriangle className="h-4 w-4" />{error}</div>
            <Button variant="ghost" size="icon" onClick={() => setError(null)}><X className="h-4 w-4" /></Button>
          </CardContent>
        </Card>
      )}

      {loading ? (
        <p className="text-muted-foreground text-sm">Loading health data…</p>
      ) : (
        <>
          {/* Provider Latency Cards */}
          <div>
            <h2 className="text-lg font-semibold mb-3 flex items-center gap-2">
              <Wifi className="h-4 w-4" /> Provider Latency
            </h2>
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3">
              {healthProviders.map(p => (
                <Card key={p.name} className={!p.enabled ? 'opacity-50' : ''}>
                  <CardContent className="p-3">
                    <div className="flex items-center justify-between mb-1">
                      <span className="font-medium text-xs truncate">{p.name}</span>
                      {statusBadge(p.status)}
                    </div>
                    <div className="text-2xl font-mono font-bold">
                      {p.latency_ms != null ? <>{p.latency_ms.toFixed(0)}<span className="text-xs font-normal text-muted-foreground">ms</span></> : <span className="text-muted-foreground text-sm">—</span>}
                    </div>
                    <div className="flex items-center gap-2 mt-2 text-[10px] text-muted-foreground">
                      <span>{p.model_count} models</span>
                      <span>·</span>
                      <span>{p.key_count} keys</span>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          </div>

          {/* Model Reachability */}
          <div>
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-lg font-semibold flex items-center gap-2">
                <Activity className="h-4 w-4" /> Model Reachability
              </h2>
              <div className="flex items-center gap-2">
                <Badge variant="outline" className="text-xs">{totalAlive}/{totalModels} alive</Badge>
                <div className="relative w-48">
                  <SearchIcon className="absolute left-2 top-1/2 -translate-y-1/2 h-3 w-3 text-muted-foreground" />
                  <Input
                    placeholder="Filter by provider..."
                    value={healthSearch}
                    onChange={e => setHealthSearch(e.target.value)}
                    className="pl-7 h-7 text-xs"
                  />
                </div>
              </div>
            </div>
            {filteredModels.length === 0 ? (
              <p className="text-muted-foreground text-xs">No results.</p>
            ) : (
              <div className="border rounded-md max-h-[400px] overflow-y-auto">
                <table className="w-full text-xs">
                  <thead className="bg-muted/50 sticky top-0">
                    <tr>
                      <th className="text-left px-3 py-2 font-medium text-muted-foreground">Provider</th>
                      <th className="text-left px-3 py-2 font-medium text-muted-foreground">Status</th>
                      <th className="text-right px-3 py-2 font-medium text-muted-foreground">Latency</th>
                      <th className="text-right px-3 py-2 font-medium text-muted-foreground">Last Check</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredModels.map((m, i) => (
                      <tr key={`${m.provider}-${i}`} className="border-t hover:bg-muted/30">
                        <td className="px-3 py-2 font-mono">{m.provider}</td>
                        <td className="px-3 py-2">{statusBadge(m.status)}</td>
                        <td className="px-3 py-2 text-right font-mono">{m.latency_ms > 0 ? <>{m.latency_ms.toFixed(0)}ms</> : '—'}</td>
                        <td className="px-3 py-2 text-right text-muted-foreground flex items-center justify-end gap-1">
                          <Clock className="h-3 w-3" />{fmtTime(m.last_checked)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}

export function ProvidersPage() {
  const [providers, setProviders] = useState<Provider[]>([])
  const [providerVersion, setProviderVersion] = useState<number>(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [toggling, setToggling] = useState<Record<string, boolean>>({})
  const [tab, setTab] = useState('providers')

  // Key management state
  const [keysProvider, setKeysProvider] = useState<string | null>(null)
  const [newKeys, setNewKeys] = useState('')
  const [keysDialogOpen, setKeysDialogOpen] = useState(false)

  // Strategy state
  const [strategyProvider, setStrategyProvider] = useState<string | null>(null)
  const [strategy, setStrategy] = useState('round_robin')
  const [strategyPriority, setStrategyPriority] = useState(10)
  const [strategyDialogOpen, setStrategyDialogOpen] = useState(false)

  // Delete confirm
  const [deleteProvider, setDeleteProvider] = useState<string | null>(null)

  // Add provider state
  const [addOpen, setAddOpen] = useState(false)
  const [addName, setAddName] = useState('')
  const [addBaseUrl, setAddBaseUrl] = useState('')
  const [addApiKey, setAddApiKey] = useState('')
  const [addPriority, setAddPriority] = useState(50)
  const [adding, setAdding] = useState(false)

  const handleAddProvider = async () => {
    if (!addName.trim() || !addBaseUrl.trim()) return
    setAdding(true)
    try {
      await api.post('/admin/providers', { name: addName.trim(), base_url: addBaseUrl.trim(), api_keys: addApiKey.split('\n').filter(Boolean), priority: addPriority })
      setAddOpen(false); setAddName(''); setAddBaseUrl(''); setAddApiKey(''); setAddPriority(50); fetch()
    } catch (e: any) { setError(e?.response?.data?.error?.message ?? e.message) }
    finally { setAdding(false) }
  }

  // Scan state
  const [scanProvider, setScanProvider] = useState<string | null>(null)
  const [scanLoading, setScanLoading] = useState(false)
  const [scanResult, setScanResult] = useState<ScanResult | null>(null)
  const [scanDialogOpen, setScanDialogOpen] = useState(false)

  // Show keys toggle per provider
  const [showKeys, setShowKeys] = useState<Record<string, boolean>>({})

  // Proxy state
  const [proxyProvider, setProxyProvider] = useState<string | null>(null)
  const [proxyUrl, setProxyUrl] = useState('')
  const [proxyOpen, setProxyOpen] = useState(false)

  const fetch = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const r = await api.get('/admin/providers')
      setProviders(r.data?.providers ?? [])
      setProviderVersion(r.data?.version ?? 0)
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e.message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { fetch() }, [])

  const toggleProvider = async (name: string, enabled: boolean) => {
    setToggling(prev => ({ ...prev, [name]: true }))
    try {
      await api.put('/admin/providers/toggle', { provider: name, enabled: !enabled, expected_version: providerVersion })
      setProviders(prev => prev.map(p => p.name === name ? { ...p, enabled: !enabled } : p))
    } catch (e: any) {
      if (e?.response?.status === 409) {
        // version conflict — refresh data dan user coba lagi
        await fetch();
        setError('Daftar provider berubah, coba lagi')
      } else {
        const msg = e?.response?.data?.error?.message ?? e.message ?? 'Gagal toggle provider'
        setError(msg)
      }
    } finally {
      setToggling(prev => { const n = { ...prev }; delete n[name]; return n })
    }
  }

  const handleAddKeys = async () => {
    if (!keysProvider || !newKeys.trim()) return
    const keyList = newKeys.split('\n').map(k => k.trim()).filter(Boolean)
    if (keyList.length === 0) return
    try {
      await api.post('/admin/providers/keys', { provider: keysProvider, keys: keyList })
      setKeysDialogOpen(false)
      setNewKeys('')
      fetch()
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e.message)
    }
  }

  const handleDeleteKey = async (provider: string, keyPreview: string) => {
    if (!confirm(`Delete key ${keyPreview} from ${provider}?`)) return
    try {
      const suffix = keyPreview.replace('...', '').slice(-8)
      await api.delete('/admin/providers/keys', { data: { provider, key: suffix } })
      fetch()
    } catch (e: any) { setError(e?.response?.data?.error?.message ?? e.message) }
  }

  const handleDeleteDeadKeys = async (provider: string, keys: any[]) => {
    const dead = keys.filter((k: any) => k.status === 'failed')
    if (!dead.length) return alert('No failed keys.')
    if (!confirm(`Delete ${dead.length} failed keys from ${provider}?`)) return
    let deleted = 0
    for (const k of dead) {
      try {
        const suffix = (k.preview || '').replace('...', '').slice(-8)
        await api.delete('/admin/providers/keys', { data: { provider, key: suffix } })
        deleted++
      } catch { /* continue */ }
    }
    fetch()
  }

  const handleStrategy = async () => {
    if (!strategyProvider) return
    try {
      await api.post('/admin/providers/strategy', {
        provider: strategyProvider,
        strategy,
        priority: strategyPriority,
      })
      setStrategyDialogOpen(false)
      fetch()
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e.message)
    }
  }

  const handleReload = async () => {
    try {
      await api.post('/admin/providers/reload')
      fetch()
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e.message)
    }
  }

  const handleScan = async (name: string) => {
    setScanProvider(name)
    setScanLoading(true)
    setScanResult(null)
    setScanDialogOpen(true)
    try {
      const r = await api.post(`/admin/providers/${name}/scan`)
      setScanResult(r.data)
    } catch (e: any) {
      setScanResult({ ok: false, provider: name, discovered: 0, total_models: 0, models: [] })
    } finally {
      setScanLoading(false)
    }
  }

  const handleDeleteProvider = async () => {
    if (!deleteProvider) return
    try {
      await api.delete(`/admin/providers/${deleteProvider}`, {
        data: { expected_version: providerVersion, confirm: deleteProvider }
      })
      setDeleteProvider(null)
      fetch()
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e.message)
    }
  }

  const openKeysDialog = (name: string) => {
    setKeysProvider(name)
    setNewKeys('')
    setKeysDialogOpen(true)
  }

  const openStrategyDialog = (p: Provider) => {
    setStrategyProvider(p.name)
    setStrategy(p.strategy || 'round_robin')
    setStrategyPriority(p.priority || 10)
    setStrategyDialogOpen(true)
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
          <h1 className="text-2xl font-bold tracking-tight">Providers</h1>
          <div className="flex items-center gap-2">
            <Tabs value={tab} onValueChange={setTab} className="mr-2">
              <TabsList>
                <TabsTrigger value="providers">Providers</TabsTrigger>
                <TabsTrigger value="health">Health</TabsTrigger>
              </TabsList>
            </Tabs>
            <Button size="sm" variant="outline" onClick={handleReload} disabled={loading}>
              <RefreshCw className={`h-4 w-4 mr-1 ${loading ? 'animate-spin' : ''}`} />
              Reload
            </Button>
            <Button size="sm" onClick={() => setAddOpen(true)}>
              <Plus className="h-4 w-4 mr-1" /> Add
            </Button>
          </div>
        </div>

        {error && tab === 'providers' && (
          <Card className="border-destructive mb-4">
            <CardContent className="flex items-center justify-between py-3 text-destructive text-sm">
              <div className="flex items-center gap-2"><AlertTriangle className="h-4 w-4" />{error}</div>
              <Button variant="ghost" size="icon" onClick={() => setError(null)}>
                <X className="h-4 w-4" />
              </Button>
            </CardContent>
          </Card>
        )}

        {tab === 'providers' ? (
          loading ? (
            <p className="text-muted-foreground text-sm">Loading…</p>
          ) : providers.length === 0 ? (
            <p className="text-muted-foreground text-sm">No providers configured.</p>
          ) : (
            <div className="space-y-3">
              {providers.map((p) => (
                <Card key={p.name} className={!p.enabled ? 'opacity-60' : ''}>
                  <CardContent className="py-3 px-4">
                    <div className="flex items-center justify-between mb-2">
                      <div className="flex items-center gap-3">
                        <span className="font-medium text-sm">{p.name}</span>
                        <Badge variant="outline" className="text-[10px]">{p.strategy || 'round_robin'}</Badge>
                        <Badge variant={p.enabled ? 'default' : 'secondary'} className="text-[10px]">
                          {p.enabled ? 'enabled' : 'disabled'}
                        </Badge>
                      </div>
                      <Switch
                        checked={p.enabled}
                        onCheckedChange={() => toggleProvider(p.name, p.enabled)}
                        disabled={toggling[p.name]}
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-2 mb-2">
                      <span className="text-xs text-muted-foreground">Keys: {p.keys_total} total</span>
                      <Badge variant="default" className="text-[10px]">{p.keys_working ?? 0} working</Badge>
                      {p.keys_cooldown > 0 && <Badge variant="secondary" className="text-[10px]">{p.keys_cooldown} cooldown</Badge>}
                      {p.keys_failed > 0 && <Badge variant="destructive" className="text-[10px]">{p.keys_failed} failed</Badge>}
                      <span className="text-xs text-muted-foreground">Prio: {p.priority ?? '-'}</span>
                    </div>

                    {/* Keys list */}
                    {p.keys?.length > 0 && (
                      <div className="mb-2">
                        <div className="flex items-center gap-2 mb-1">
                          <Button size="sm" variant="ghost" className="h-6 text-[10px] px-2"
                            onClick={() => setShowKeys(prev => ({ ...prev, [p.name]: !prev[p.name] }))}>
                            {showKeys[p.name] ? 'Hide Keys' : `Show ${p.keys.length} Keys`}
                          </Button>
                          {(p.keys_cooldown > 0 || p.keys_failed > 0) && (
                            <Button size="sm" variant="ghost" className="h-6 text-[10px] px-2 text-destructive hover:text-destructive"
                              onClick={() => handleDeleteDeadKeys(p.name, p.keys)}>
                              Delete Dead ({p.keys_failed})
                            </Button>
                          )}
                        </div>
                        {showKeys[p.name] && (
                          <div className="flex flex-wrap gap-1 max-h-40 overflow-y-auto p-1 border rounded">
                            {p.keys.map((k, i) => (
                              <Badge key={i}
                                variant={k.status === 'working' ? 'default' : k.status === 'cooldown' ? 'secondary' : 'destructive'}
                                className="text-[10px] flex items-center gap-1 cursor-pointer group"
                                title={`#${i}: ${k.status}${k.last_error ? ' — ' + k.last_error : ''}${k.fails ? ' (' + k.fails + ' fails)' : ''}`}
                              >
                                <span className={k.status === 'working' ? 'w-1.5 h-1.5 rounded-full bg-green-400 inline-block' : k.status === 'cooldown' ? 'w-1.5 h-1.5 rounded-full bg-yellow-400 inline-block' : 'w-1.5 h-1.5 rounded-full bg-red-400 inline-block'} />
                                <span>{k.preview}</span>
                                <X className="h-3 w-3 opacity-0 group-hover:opacity-100 hover:text-destructive"
                                  onClick={(e) => { e.stopPropagation(); handleDeleteKey(p.name, k.preview) }} />
                              </Badge>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="flex gap-1">
                      <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => openKeysDialog(p.name)}>
                        <Key className="h-3 w-3 mr-1" /> Add Keys
                      </Button>
                      <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => openStrategyDialog(p)}>
                        <Settings className="h-3 w-3 mr-1" /> Strategy
                      </Button>
                      <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => { setProxyProvider(p.name); setProxyUrl(p.proxy || ''); setProxyOpen(true) }}>
                        <Settings className="h-3 w-3 mr-1" /> Proxy
                      </Button>
                      <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => handleScan(p.name)}>
                        <Search className="h-3 w-3 mr-1" /> Scan
                      </Button>
                      <Button
                        size="sm" variant="ghost"
                        className="h-7 text-xs text-destructive hover:text-destructive"
                        onClick={() => setDeleteProvider(p.name)}
                      >
                        <Trash2 className="h-3 w-3 mr-1" /> Delete
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )
        ) : (
          <HealthTab />
        )}

        {/* Add Keys Dialog */}
        <Dialog open={keysDialogOpen} onOpenChange={setKeysDialogOpen}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Add API Keys to {keysProvider}</DialogTitle>
            </DialogHeader>
            <div className="space-y-3">
              <div>
                <Label>API Keys (one per line)</Label>
                <textarea
                  className="w-full min-h-[120px] rounded-md border bg-background px-3 py-2 text-sm font-mono"
                  placeholder="sk-xxx..."
                  value={newKeys}
                  onChange={e => setNewKeys(e.target.value)}
                />
              </div>
            </div>
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="outline" size="sm">Cancel</Button>
              </DialogClose>
              <Button size="sm" onClick={handleAddKeys}>Add Keys</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Strategy Dialog */}
        <Dialog open={strategyDialogOpen} onOpenChange={setStrategyDialogOpen}>
          <DialogContent>
            <DialogHeader><DialogTitle>Routing Strategy for {strategyProvider}</DialogTitle></DialogHeader>
            <div className="space-y-3">
              <div>
                <Label>Strategy</Label>
                <Select value={strategy} onValueChange={setStrategy}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {STRATEGY_OPTIONS.map(s => (
                      <SelectItem key={s} value={s}>{s}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label>Priority</Label>
                <Input
                  type="number"
                  value={strategyPriority}
                  onChange={e => setStrategyPriority(Number(e.target.value))}
                />
              </div>
            </div>
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="outline" size="sm">Cancel</Button>
              </DialogClose>
              <Button size="sm" onClick={handleStrategy}>Save</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Delete Confirmation Dialog */}
        <Dialog open={!!deleteProvider} onOpenChange={() => setDeleteProvider(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Delete Provider</DialogTitle>
            </DialogHeader>
            <p className="text-sm">
              Are you sure you want to delete <strong>{deleteProvider}</strong>? This cannot be undone.
            </p>
            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => setDeleteProvider(null)}>Cancel</Button>
              <Button variant="destructive" size="sm" onClick={handleDeleteProvider}>Delete</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Scan Results Dialog */}
        <Dialog open={scanDialogOpen} onOpenChange={setScanDialogOpen}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Scan Models — {scanProvider}</DialogTitle>
            </DialogHeader>
            {scanLoading ? (
              <div className="flex items-center justify-center py-8">
                <RefreshCw className="h-6 w-6 animate-spin text-muted-foreground" />
                <span className="ml-2 text-sm text-muted-foreground">Scanning…</span>
              </div>
            ) : scanResult ? (
              <div className="space-y-3">
                {scanResult.ok ? (
                  <>
                    <p className="text-sm">
                      Found <strong>{scanResult.discovered}</strong> model{scanResult.discovered !== 1 ? 's' : ''}
                      {' '}on <strong>{scanResult.provider}</strong>
                      {scanResult.total_models > 0 && ` (${scanResult.total_models} total)`}
                    </p>
                    {scanResult.models.length > 0 && (
                      <div className="border rounded-md max-h-[300px] overflow-y-auto">
                        <table className="w-full text-xs">
                          <thead className="bg-muted/50 sticky top-0">
                            <tr>
                              <th className="text-left px-3 py-2 font-medium text-muted-foreground">#</th>
                              <th className="text-left px-3 py-2 font-medium text-muted-foreground">Model ID</th>
                            </tr>
                          </thead>
                          <tbody>
                            {scanResult.models.map((m, i) => (
                              <tr key={m} className="border-t hover:bg-muted/30">
                                <td className="px-3 py-1.5 text-muted-foreground">{i + 1}</td>
                                <td className="px-3 py-1.5 font-mono">{m}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="flex items-center gap-2 py-4 text-destructive text-sm">
                    <AlertTriangle className="h-4 w-4" />
                    Scan failed. The provider may not support model listing.
                  </div>
                )}
              </div>
            ) : null}
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="outline" size="sm">Close</Button>
              </DialogClose>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Proxy Dialog */}
        <Dialog open={proxyOpen} onOpenChange={setProxyOpen}>
          <DialogContent>
            <DialogHeader><DialogTitle>Proxy — {proxyProvider}</DialogTitle></DialogHeader>
            <div className="space-y-3">
              <div>
                <Label>Proxy URL</Label>
                <Input value={proxyUrl} onChange={e => setProxyUrl(e.target.value)}
                  placeholder="http://user:pass@host:port or empty to disable" />
                <p className="text-xs text-muted-foreground mt-1">
                  Set an HTTP proxy for this provider&apos;s upstream requests. Leave empty to use direct connection.
                </p>
              </div>
            </div>
            <DialogFooter>
              <DialogClose asChild><Button variant="outline" size="sm">Cancel</Button></DialogClose>
              <Button size="sm" onClick={async () => {
                try {
                  // Update provider strategy endpoint also handles proxy
                  await api.post('/admin/providers/strategy', {
                    provider: proxyProvider,
                    strategy: 'round_robin',
                    proxy: proxyUrl.trim() || null,
                  })
                  setProxyOpen(false)
                  fetch()
                } catch (e: any) {
                  setError(e?.response?.data?.error?.message ?? e.message)
                }
              }}>
                Save Proxy
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Add Provider Dialog */}
        <Dialog open={addOpen} onOpenChange={setAddOpen}>
          <DialogContent>
            <DialogHeader><DialogTitle>Add Provider</DialogTitle></DialogHeader>
            <div className="space-y-3">
              <div><Label>Name</Label><Input value={addName} onChange={e => setAddName(e.target.value)} placeholder="my-provider" /></div>
              <div><Label>Base URL</Label><Input value={addBaseUrl} onChange={e => setAddBaseUrl(e.target.value)} placeholder="https://api.example.com" /></div>
              <div><Label>API Keys (one per line)</Label><textarea className="flex min-h-[60px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm" value={addApiKey} onChange={e => setAddApiKey(e.target.value)} placeholder="sk-...&#10;sk-..." /></div>
              <div><Label>Priority (lower = higher)</Label><Input type="number" value={addPriority} onChange={e => setAddPriority(Number(e.target.value))} /></div>
            </div>
            <DialogFooter>
              <DialogClose asChild><Button variant="outline" size="sm">Cancel</Button></DialogClose>
              <Button size="sm" onClick={handleAddProvider} disabled={adding || !addName.trim() || !addBaseUrl.trim()}>
                {adding ? 'Adding...' : 'Add'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </Main>
    </>
  )
}