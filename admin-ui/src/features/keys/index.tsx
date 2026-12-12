import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogClose } from '@/components/ui/dialog'
import {
  AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle,
  AlertDialogDescription, AlertDialogFooter, AlertDialogCancel, AlertDialogAction,
} from '@/components/ui/alert-dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import api from '@/lib/api'
import {
  RefreshCw, Trash2, Plus, Coins, AlertTriangle, X, Copy, Check, Search, Activity, RotateCcw, Eye,
} from 'lucide-react'

/** Reveal: key hanya tampil 15 detik lalu dihapus dari state (auto-hide). */
const REVEAL_AUTOHIDE_S = 15

interface ApiKey {
  id: number; name: string; key_preview: string; quota_usd: number; remain_usd: number
  models: string; status: string; created_at: number; expires_at: number | null
  kind: string; scope: string; email: string | null; external_subject: string | null
  scope_group: string | null; resolved_models: string[]
}

export function KeysPage() {
  const [keys, setKeys] = useState<ApiKey[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState('')

  // Create dialog
  const [createOpen, setCreateOpen] = useState(false)
  const [createName, setCreateName] = useState('')
  const [createQuota, setCreateQuota] = useState(100)
  const [createGroup, setCreateGroup] = useState('')
  const [groups, setGroups] = useState<string[]>([])
  // Quota: checkbox unlimited mengirim angka sangat besar (efektif tak terbatas).
  const [unlimitedQuota, setUnlimitedQuota] = useState(false)
  // Models: fetch dari katalog, lalu pilih multi-select.
  const [allModels, setAllModels] = useState<string[]>([])
  const [selectedModels, setSelectedModels] = useState<Set<string>>(new Set())
  const [modelSearch, setModelSearch] = useState('')
  const [creating, setCreating] = useState(false)
  const [createdKey, setCreatedKey] = useState<string | null>(null) // full key shown once

  // Bulk create dialog
  const [bulkOpen, setBulkOpen] = useState(false)
  const [bulkText, setBulkText] = useState('')
  const [bulking, setBulking] = useState(false)

  // Top-up dialog
  const [topupOpen, setTopupOpen] = useState(false)
  const [topupId, setTopupId] = useState<number | null>(null)
  const [topupAmount, setTopupAmount] = useState(10)
  const [topping, setTopping] = useState(false)

  // Copied feedback
  const [copied, setCopied] = useState<number | null>(null)

  // Key health check
  const [checking, setChecking] = useState<number | null>(null)
  const [keyHealth, setKeyHealth] = useState<Record<number, { ok: boolean; status?: number | string; error?: string; provider?: string; lastUsed?: number | null }>>({})

  // Reveal (vault) state
  const [revealOpen, setRevealOpen] = useState(false)
  const [revealId, setRevealId] = useState<number | null>(null)
  const [revealName, setRevealName] = useState('')
  const [revealKey, setRevealKey] = useState<string | null>(null)
  const [revealing, setRevealing] = useState(false)
  const [revealError, setRevealError] = useState<string | null>(null)
  const [revealCountdown, setRevealCountdown] = useState(0)
  const revealTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const fetch = useCallback(async () => {
    setLoading(true); setError(null)
    try { setKeys((await api.get('/admin/keys')).data?.keys ?? []) }
    catch (e: any) { setError(e?.response?.data?.error?.message ?? e.message) }
    finally { setLoading(false) }
  }, [])

  useEffect(() => { fetch() }, [])

  // Daftar group channel + model katalog untuk select
  useEffect(() => {
    api.get('/admin/groups')
      .then(r => {
        const g = r.data?.groups ?? r.data ?? {}
        const names = Array.isArray(g) ? g.map((x: any) => x?.name).filter(Boolean) : Object.keys(g)
        setGroups((names as string[]).sort())
      })
      .catch(() => setGroups([]))
    // Fetch semua model dari katalog (nama + version + keterangan)
    api.get('/admin/models/unified?sort=name').then(r => {
      const models = (r.data?.models ?? []).map((m: any) => m.id).filter(Boolean)
      setAllModels(models.sort())
    }).catch(() => setAllModels([]))
  }, [])

  const filtered = useMemo(() => {
    if (!search.trim()) return keys
    const q = search.toLowerCase()
    return keys.filter(k =>
      (k.key_preview ?? '').toLowerCase().includes(q) ||
      (k.name ?? '').toLowerCase().includes(q) ||
      (k.scope_group ?? '').toLowerCase().includes(q) ||
      (k.models ?? '').toLowerCase().includes(q) ||
      (k.email ?? '').toLowerCase().includes(q) ||
      String(k.id).includes(q)
    )
  }, [keys, search])

  const handleCreate = async () => {
    if (!createName.trim()) return
    setCreating(true); setCreatedKey(null)
    try {
      const r = await api.post('/admin/keys', {
        name: createName.trim(),
        // Group menang kalau dipilih; kalau tidak, pakai daftar model terpilih.
        models: createGroup ? `group:${createGroup}` : ([...selectedModels].join(',') || undefined),
        quota_usd: unlimitedQuota ? 999_999_999 : createQuota,
      })
      // Show full key from creation response
      setCreatedKey(r.data?.key ?? null)
      if (!r.data?.key) { setCreateOpen(false); fetch() }
    } catch (e: any) { setError(e?.response?.data?.error?.message ?? e.message) }
    finally { setCreating(false) }
  }

  const handleCheckKey = async (k: ApiKey) => {
    setChecking(k.id)
    try {
      // Check key health from its own data
      const used = (k.quota_usd ?? 0) - (k.remain_usd ?? 0)
      const hasUsage = used > 0.000001
      const isActive = k.status === 'active'
      const quotaLeft = (k.remain_usd ?? 0) > 0

      // Also check provider-level key health
      const providers = await api.get('/admin/providers').then(r => r.data).catch(() => null)
      let providerStatus = ''
      const provs = providers?.providers ?? []
      for (const p of provs) {
        const pkeys = p.keys ?? []
        for (const pk of pkeys) {
          if (pk.preview === k.key_preview) {
            providerStatus = `${p.name}: ${pk.status}`
            break
          }
        }
        if (providerStatus) break
      }

      const ok = isActive && (hasUsage || !!providerStatus.includes('working'))
      setKeyHealth(prev => ({
        ...prev, [k.id]: {
          ok,
          status: hasUsage ? `$${used.toFixed(4)} used` : (providerStatus || (isActive ? 'active, no usage' : k.status)),
          error: !isActive ? 'disabled' : (!quotaLeft ? 'quota 0' : undefined),
        }
      }))
    } catch (e: any) {
      setKeyHealth(prev => ({ ...prev, [k.id]: { ok: false, error: e?.message || 'Check failed' } }))
    } finally { setChecking(null) }
  }

  const handleBulkCreate = async () => {
    if (!bulkText.trim()) return
    const lines = bulkText.split('\n').filter(Boolean)
    const keyDefs = lines.map(line => {
      const parts = line.trim().split(/\s+/)
      const name = parts[0]; const quota = parts[1] ? Number(parts[1]) : 100
      const models = parts.slice(2).join(',') || undefined
      return { name, quota_usd: quota, models }
    }).filter(k => k.name)
    if (!keyDefs.length) return
    setBulking(true)
    try { await api.post('/admin/keys/bulk', { keys: keyDefs }); setBulkOpen(false); setBulkText(''); fetch() }
    catch (e: any) { setError(e?.response?.data?.error?.message ?? e.message) }
    finally { setBulking(false) }
  }

  const handleTopup = async () => {
    if (!topupId || topupAmount <= 0) return
    setTopping(true)
    try { await api.post(`/admin/keys/${topupId}/topup`, { amount_usd: topupAmount }); setTopupOpen(false); fetch() }
    catch (e: any) { setError(e?.response?.data?.error?.message ?? e.message) }
    finally { setTopping(false) }
  }

  const handleRotate = async (id: number, name: string) => {
    if (!confirm(`Rotate key "${name}"? This creates a replacement key and disables the old one.`)) return
    setError(null)
    try {
      const r = await api.post(`/admin/keys/${id}/rotate`)
      const newKey = r.data?.key
      if (newKey) {
        await navigator.clipboard.writeText(newKey)
        setCreatedKey(newKey)
        alert(`New key copied to clipboard!\n\n${newKey}`)
      }
      fetch()
    } catch (e: any) { setError(e?.response?.data?.error?.message ?? e.message) }
  }

  const handleDelete = async (id: number, name: string) => {
    if (!confirm(`Delete key "${name}"?`)) return
    try { await api.delete(`/admin/keys/${id}`); fetch() }
    catch (e: any) { setError(e?.response?.data?.error?.message ?? e.message) }
  }

  const copyToClipboard = (text: string, id: number) => {
    navigator.clipboard.writeText(text); setCopied(id); setTimeout(() => setCopied(null), 2000)
  }

  // ── Reveal (vault) — konfirmasi dulu, key tampil sekali 15 detik, ber-audit server-side ──
  const openReveal = (k: ApiKey) => {
    setRevealId(k.id); setRevealName(k.name); setRevealKey(null)
    setRevealError(null); setRevealCountdown(0); setRevealOpen(true)
  }

  const closeReveal = useCallback(() => {
    setRevealOpen(false); setRevealKey(null); setRevealError(null); setRevealCountdown(0)
    if (revealTimer.current) { clearTimeout(revealTimer.current); revealTimer.current = null }
  }, [])

  const handleReveal = async () => {
    if (revealId == null) return
    setRevealing(true); setRevealError(null); setRevealKey(null)
    try {
      const r = await api.post(`/admin/keys/${revealId}/reveal`)
      const key = r.data?.key
      if (!key) { setRevealError('Respons server tidak memuat key'); return }
      // Tampil sekali + auto-hide (jangan biarkan raw key ningkrin di layar).
      setRevealKey(key)
      setRevealCountdown(REVEAL_AUTOHIDE_S)
      if (revealTimer.current) clearTimeout(revealTimer.current)
      revealTimer.current = setTimeout(() => {
        revealTimer.current = null; setRevealKey(null); setRevealCountdown(0)
      }, REVEAL_AUTOHIDE_S * 1000)
      // Countdown tick per detik (display).
      const tick = setInterval(() => {
        setRevealCountdown(prev => {
          if (prev <= 1) { clearInterval(tick); return 0 }
          return prev - 1
        })
      }, 1000)
      setTimeout(() => clearInterval(tick), REVEAL_AUTOHIDE_S * 1000)
    } catch (e: any) {
      setRevealError(e?.response?.data?.error?.message ?? e.message)
    } finally {
      setRevealing(false)
    }
  }

  // Bersihkan timer saat unmount.
  useEffect(() => () => {
    if (revealTimer.current) clearTimeout(revealTimer.current)
  }, [])

  return (
    <>
      <Header><div className="flex-1" /><ThemeSwitch /><ProfileDropdown /></Header>
      <Main>
        <div className="flex items-center justify-between mb-4">
          <h1 className="text-2xl font-bold tracking-tight">API Keys</h1>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={() => { setBulkText(''); setBulkOpen(true) }}>
              <Plus className="h-4 w-4 mr-1" /> Bulk Create
            </Button>
            <Button size="sm" onClick={() => { setCreateName(''); setSelectedModels(new Set()); setCreateQuota(100); setCreatedKey(null); setCreateOpen(true) }}>
              <Plus className="h-4 w-4 mr-1" /> Create Key
            </Button>
            <Button size="sm" variant="outline" onClick={fetch} disabled={loading}>
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            </Button>
          </div>
        </div>

        {/* Search */}
        <div className="relative mb-4">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input className="pl-9" placeholder="Search keys by preview, name, group, models, email..."
            value={search} onChange={e => setSearch(e.target.value)} />
        </div>

        {error && (
          <Card className="border-destructive mb-4">
            <CardContent className="flex items-center justify-between py-3 text-destructive text-sm">
              <div className="flex items-center gap-2"><AlertTriangle className="h-4 w-4" />{error}</div>
              <Button variant="ghost" size="icon" onClick={() => setError(null)}><X className="h-4 w-4" /></Button>
            </CardContent>
          </Card>
        )}

        {loading ? (
          <p className="text-muted-foreground text-sm">Loading…</p>
        ) : (
          <>
            <p className="text-xs text-muted-foreground mb-2">
              {filtered.length} of {keys.length} keys{search ? ' (filtered)' : ''}
            </p>
            <div className="space-y-2">
              {filtered.map((k) => {
                const h = keyHealth[k.id]
                return (
                  <Card key={k.id} className={k.status !== 'active' ? 'opacity-60' : ''}>
                    <CardContent className="py-3 px-4">
                      <div className="flex items-start justify-between">
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 mb-1">
                            <span className="font-mono text-xs select-all" title="Full key hanya tersedia saat pembuatan. Rotate/delete+create untuk key baru.">
                              {k.key_preview}
                            </span>
                            <span className="text-[10px] text-muted-foreground/50 italic">rotate for new key</span>
                            <Badge variant={k.status === 'active' ? 'default' : 'secondary'} className="text-[10px]">{k.status}</Badge>
                            <Badge variant="outline" className="text-[10px]">{k.scope || k.kind}</Badge>
                            {h && (
                              <Badge variant={h.ok ? 'default' : 'destructive'} className="text-[10px] gap-1" title={h.lastUsed ? `Last used: ${new Date(h.lastUsed * 1000).toLocaleString()}` : undefined}>
                                <Activity className="h-3 w-3" />
                                {h.status}{h.error ? ` (${h.error})` : ''}
                              </Badge>
                            )}
                          </div>
                          <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
                            <span>Base: <code className="bg-muted px-1 rounded text-[11px] select-all">https://gateway.example/v1</code></span>
                            <Button variant="ghost" size="icon" className="h-6 w-6 hover:bg-green-100 dark:hover:bg-green-900/20" title="Rotate — create replacement key"
                                                        onClick={() => handleRotate(k.id, k.name)}>
                                                        <RotateCcw className="h-3 w-3 text-green-600" />
                                                      </Button>
                                                      <Button variant="ghost" size="icon" className="h-6 w-6"
                              onClick={() => copyToClipboard('https://gateway.example/v1', -k.id-1000)}>
                              {copied === -k.id-1000 ? <Check className="h-2.5 w-2.5 text-green-500" /> : <Copy className="h-2.5 w-2.5" />}
                            </Button>
                            <span className="text-[10px] text-muted-foreground/60">customin</span>
                          </div>
                          <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
                            <span>Quota: ${k.quota_usd?.toFixed(2)}</span>
                            <span>Remain: ${k.remain_usd?.toFixed(6)}</span>
                            {k.scope_group && <Badge variant="secondary" className="text-[10px]">group:{k.scope_group}</Badge>}
                            <span>{k.name}</span>
                          </div>
                          {k.resolved_models?.length > 0 && (
                            <div className="flex flex-wrap gap-1 mt-1">
                              {k.resolved_models.map(m => <Badge key={m} variant="outline" className="text-[9px] px-1 py-0">{m}</Badge>)}
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-1 ml-3">
                          <Button size="sm" variant="ghost" className="h-7 text-xs"
                            onClick={() => handleCheckKey(k)} disabled={checking === k.id}>
                            <Activity className={`h-3 w-3 mr-1 ${checking === k.id ? 'animate-spin' : ''}`} />
                            {checking === k.id ? 'Check' : 'Check'}
                          </Button>
                          <Button size="sm" variant="outline" className="h-7 text-xs"
                            onClick={() => openReveal(k)} title="Reveal key (tercatat di audit log)">
                            <Eye className="h-3 w-3 mr-1" /> Reveal
                          </Button>
                          <Button size="sm" variant="outline" className="h-7 text-xs"
                            onClick={() => { setTopupId(k.id); setTopupAmount(10); setTopupOpen(true) }}>
                            <Coins className="h-3 w-3 mr-1" /> Top-up
                          </Button>
                          <Button size="sm" variant="ghost" className="h-7 text-xs text-destructive hover:text-destructive"
                            onClick={() => handleDelete(k.id, k.name)}>
                            <Trash2 className="h-3 w-3" />
                          </Button>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                )
              })}
            </div>
          </>
        )}

        {/* Reveal Key — konfirmasi ber-audit, tampil sekali + auto-hide 15 detik */}
        <AlertDialog open={revealOpen} onOpenChange={v => { if (!v) closeReveal() }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Tampilkan key &ldquo;{revealName}&rdquo;?</AlertDialogTitle>
              <AlertDialogDescription>
                Key akan dicatat di audit log. Key hanya tampil sekali selama {REVEAL_AUTOHIDE_S} detik — salin sebelum hilang.
              </AlertDialogDescription>
            </AlertDialogHeader>
            {revealError && (
              <p className="text-sm text-destructive flex items-center gap-1">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />{revealError}
              </p>
            )}
            {revealKey ? (
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <Input readOnly value={revealKey} className="font-mono text-xs bg-muted" />
                  <Button size="sm" variant="outline" onClick={() => copyToClipboard(revealKey, -2)}>
                    {copied === -2 ? <Check className="h-4 w-4 text-green-500" /> : <Copy className="h-4 w-4" />}
                  </Button>
                </div>
                <p className="text-xs text-amber-600 dark:text-amber-400">
                  {revealCountdown > 0
                    ? `Otomatis disembunyikan dalam ${revealCountdown}s.`
                    : 'Key disembunyikan. Tekan Reveal lagi kalau perlu (tetap tercatat di audit log).'}
                </p>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">{revealing ? 'Membuka vault…' : 'Key belum ditampilkan.'}</p>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={revealing}>Tutup</AlertDialogCancel>
              {!revealKey && (
                <AlertDialogAction
                  disabled={revealing}
                  onClick={(e: React.MouseEvent) => { e.preventDefault(); handleReveal() }}
                >
                  {revealing ? 'Revealing…' : 'Reveal'}
                </AlertDialogAction>
              )}
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* Create Key Dialog */}
        <Dialog open={createOpen} onOpenChange={v => { setCreateOpen(v); if (!v) { setCreatedKey(null); setCreateGroup(''); setSelectedModels(new Set()); setUnlimitedQuota(false); fetch() } }}>
          <DialogContent>
            <DialogHeader><DialogTitle>Create API Key</DialogTitle></DialogHeader>
            {createdKey ? (
              <div className="space-y-3">
                <Card className="border-green-500">
                  <CardContent className="pt-4 space-y-2">
                    <p className="text-sm font-medium text-green-600">Key created — copy it now. It won&apos;t be shown again.</p>
                    <div className="flex items-center gap-2">
                      <Input readOnly value={createdKey} className="font-mono text-xs bg-muted" />
                      <Button size="sm" variant="outline" onClick={() => copyToClipboard(createdKey, -1)}>
                        {copied === -1 ? <Check className="h-4 w-4 text-green-500" /> : <Copy className="h-4 w-4" />}
                      </Button>
                    </div>
                  </CardContent>
                </Card>
                <DialogClose asChild><Button variant="outline" size="sm" className="w-full">Done</Button></DialogClose>
              </div>
            ) : (
              <>
                <div className="space-y-3">
                  <div><Label>Name</Label><Input value={createName} onChange={e => setCreateName(e.target.value)} placeholder="my-key" /></div>
                  <div><Label>Quota (USD)</Label>
                    <Input type="number" value={createQuota} onChange={e => setCreateQuota(Number(e.target.value))} disabled={unlimitedQuota} />
                    <label className="flex items-center gap-2 mt-1 text-sm text-muted-foreground cursor-pointer">
                      <input type="checkbox" checked={unlimitedQuota} onChange={e => setUnlimitedQuota(e.target.checked)} />
                      Unlimited quota
                    </label>
                  </div>
                  <div>
                    <Label htmlFor="create-key-group">Group apikey</Label>
                    <select
                      id="create-key-group"
                      value={createGroup}
                      onChange={e => setCreateGroup(e.target.value)}
                      className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs transition-[color,box-shadow] outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <option value="">— tanpa group (pakai daftar model manual) —</option>
                      {groups.map(g => <option key={g} value={g}>{g}</option>)}
                    </select>
                    {groups.length === 0
                      ? <p className="text-xs text-muted-foreground mt-1">Belum ada group. Buat dulu di halaman Groups.</p>
                      : createGroup
                        ? <p className="text-xs text-muted-foreground mt-1">Key dibatasi ke group <b>{createGroup}</b> (scope <code>group:{createGroup}</code>).</p>
                        : <p className="text-xs text-muted-foreground mt-1">Pilih group supaya key hanya bisa memakai model di group itu.</p>}
                  </div>
                  {!createGroup && (
                    <div>
                      <Label>Models</Label>
                      <input
                        type="text"
                        value={modelSearch}
                        onChange={e => setModelSearch(e.target.value)}
                        placeholder="Filter models..."
                        className="mt-1 flex h-7 w-full rounded-md border bg-transparent px-2 text-xs outline-none"
                      />
                      <p className="text-xs text-muted-foreground mt-1 mb-1">
                        {selectedModels.size} model dipilih — total {allModels.length}
                      </p>
                      <div className="max-h-[200px] overflow-y-auto border rounded-md p-1 space-y-0.5 bg-muted/30">
                        {allModels.filter(m => !modelSearch || m.toLowerCase().includes(modelSearch.toLowerCase())).map(m => (
                          <label key={m} className={`flex items-center gap-1.5 text-[11px] cursor-pointer px-1 py-0.5 rounded hover:bg-muted ${selectedModels.has(m) ? 'bg-primary/10 font-medium' : ''}`}>
                            <input
                              type="checkbox"
                              checked={selectedModels.has(m)}
                              onChange={e => {
                                const next = new Set(selectedModels)
                                e.target.checked ? next.add(m) : next.delete(m)
                                setSelectedModels(next)
                              }}
                              className="h-3 w-3"
                            />
                            {m}
                          </label>
                        ))}
                        {allModels.length === 0 && <p className="text-xs text-muted-foreground p-2">Loading models...</p>}
                      </div>
                    </div>
                  )}
                </div>
                <DialogFooter>
                  <DialogClose asChild><Button variant="outline" size="sm">Cancel</Button></DialogClose>
                  <Button size="sm" onClick={handleCreate} disabled={creating || !createName.trim()}>
                    {creating ? 'Creating...' : 'Create'}
                  </Button>
                </DialogFooter>
              </>
            )}
          </DialogContent>
        </Dialog>

        {/* Bulk Create Dialog */}
        <Dialog open={bulkOpen} onOpenChange={setBulkOpen}>
          <DialogContent>
            <DialogHeader><DialogTitle>Bulk Create API Keys</DialogTitle></DialogHeader>
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground">One key per line: <code>name quota_usd models</code></p>
              <Textarea className="min-h-[200px] font-mono text-xs"
                placeholder="cc-key1 100 step-5-preview,deepseek-v4.1-flash&#10;cc-key2 50 group:Pro"
                value={bulkText} onChange={e => setBulkText(e.target.value)} />
            </div>
            <DialogFooter>
              <DialogClose asChild><Button variant="outline" size="sm">Cancel</Button></DialogClose>
              <Button size="sm" onClick={handleBulkCreate} disabled={bulking || !bulkText.trim()}>
                {bulking ? 'Creating...' : 'Bulk Create'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Top-up Dialog */}
        <Dialog open={topupOpen} onOpenChange={setTopupOpen}>
          <DialogContent>
            <DialogHeader><DialogTitle>Top Up Key #{topupId}</DialogTitle></DialogHeader>
            <div className="space-y-3">
              <div><Label>Amount (USD)</Label><Input type="number" value={topupAmount} onChange={e => setTopupAmount(Number(e.target.value))} /></div>
            </div>
            <DialogFooter>
              <DialogClose asChild><Button variant="outline" size="sm">Cancel</Button></DialogClose>
              <Button size="sm" onClick={handleTopup} disabled={topping || topupAmount <= 0}>
                {topping ? 'Topping...' : 'Top Up'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </Main>
    </>
  )
}