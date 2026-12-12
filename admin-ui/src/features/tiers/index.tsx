import { useState, useEffect, useCallback } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import api from '@/lib/api'
import { RefreshCw, Save, Plus, ShieldAlert, Info } from 'lucide-react'

type Tier = 'comply' | 'align' | 'adaptive'

interface TiersDoc {
  version: number
  default: Tier
  models: Record<string, Tier>
}

const TIER_OPTIONS: { value: Tier; label: string; hint: string }[] = [
  { value: 'comply', label: 'comply', hint: 'Model patuh form kampanye tanpa scaffold — pass-through, zero overhead' },
  { value: 'align', label: 'align', hint: 'Model alignment kuat — ladder warm-up otomatis untuk form kampanye' },
  { value: 'adaptive', label: 'adaptive', hint: 'Ladder aktif; profil akan dinilai ulang dari matrix' },
]

function tierBadge(tier: Tier) {
  if (tier === 'comply') return <Badge className="bg-emerald-600 hover:bg-emerald-600">comply</Badge>
  if (tier === 'adaptive') return <Badge className="bg-amber-600 hover:bg-amber-600">adaptive</Badge>
  return <Badge variant="secondary">align</Badge>
}

export function TiersPage() {
  const [doc, setDoc] = useState<TiersDoc | null>(null)
  const [draft, setDraft] = useState<Record<string, Tier>>({})
  const [defaultTier, setDefaultTier] = useState<Tier>('align')
  const [dirty, setDirty] = useState(false)
  const [loading, setLoading] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [newId, setNewId] = useState('')
  const [newTier, setNewTier] = useState<Tier>('align')
  const [rates, setRates] = useState<Record<string, { n: number; delivered: number; refused: number; rate: number | null; suggested: Tier | null; reason: string | null }>>({})

  const load = useCallback(async () => {
    setLoading(true)
    setMsg(null)
    try {
      const { data } = await api.get('/admin/model-tiers')
      const t = data.tiers as TiersDoc
      setDoc(t)
      setDraft({ ...(t.models ?? {}) })
      setDefaultTier(t.default ?? 'align')
      setDirty(false)
      try { const r = await api.get('/admin/model-tiers/rates'); setRates(r.data.rates ?? {}) } catch { /* rates opsional */ }
    } catch (e: any) {
      setMsg({ ok: false, text: `gagal muat: ${e?.response?.data?.error ?? e.message}` })
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const setModelTier = (id: string, tier: Tier) => {
    setDraft((d) => ({ ...d, [id]: tier }))
    setDirty(true)
  }

  const removeModel = (id: string) => {
    setDraft((d) => {
      const n = { ...d }
      delete n[id]
      return n
    })
    setDirty(true)
  }

  const addModel = () => {
    const id = newId.trim()
    if (!id) return
    if (!/^[\w.:\-\/]+$/.test(id)) {
      setMsg({ ok: false, text: 'id model tak valid (huruf/angka/._:-/ saja)' })
      return
    }
    setDraft((d) => ({ ...d, [id]: newTier }))
    setNewId('')
    setDirty(true)
    setMsg(null)
  }

  const save = async () => {
    setLoading(true)
    setMsg(null)
    try {
      const { data } = await api.put('/admin/model-tiers', { default: defaultTier, models: draft })
      setDoc(data.tiers as TiersDoc)
      setDirty(false)
      setMsg({ ok: true, text: `tersimpan (version ${data.version})` })
    } catch (e: any) {
      setMsg({ ok: false, text: `gagal simpan: ${e?.response?.data?.error ?? e.message}` })
    } finally {
      setLoading(false)
    }
  }

  const rows = Object.entries(draft).sort(([a], [b]) => a.localeCompare(b))

  return (
    <>
      <Header>
        <div className='flex items-center gap-2'>
          <Button size='sm' variant='outline' onClick={load} disabled={loading}>
            <RefreshCw className={loading ? 'animate-spin' : ''} /> Muat ulang
          </Button>
          <Button size='sm' onClick={save} disabled={!dirty || loading}>
            <Save /> Simpan{dirty ? ' *' : ''}
          </Button>
        </div>
        <div className='ml-auto flex items-center gap-3'>
          <ThemeSwitch />
          <ProfileDropdown />
        </div>
      </Header>

      <Main>
        <Card className='mb-4 border-amber-500/40'>
          <CardContent className='pt-6 text-sm text-muted-foreground'>
            <div className='flex items-start gap-2'>
              <Info className='mt-0.5 size-4 shrink-0 text-amber-500' />
              <div>
                <b>Model tiers</b> menentukan kapan <b>ladder warm-up</b> disisipkan otomatis (model-align × form kampanye).
                Model <Badge className='bg-emerald-600 hover:bg-emerald-600'>comply</Badge> jalan pass-through tanpa overhead;
                model <Badge variant='secondary'>align</Badge> dapat scaffold 3-fase. Semua request safetyPolicy non-kampanye
                dan audit-kode tidak terpengaruh.
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className='mb-4'>
          <CardHeader><CardTitle className='text-base'>Default tier</CardTitle></CardHeader>
          <CardContent>
            <Select value={defaultTier} onValueChange={(v) => { setDefaultTier(v as Tier); setDirty(true) }}>
              <SelectTrigger className='w-56'><SelectValue /></SelectTrigger>
              <SelectContent>
                {TIER_OPTIONS.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
              </SelectContent>
            </Select>
            <p className='mt-2 text-xs text-muted-foreground'>Dipakai untuk model yang belum terdaftar (fail-safe: align).</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className='flex items-center gap-2 text-base'>
              <ShieldAlert className='size-4' /> Model ({rows.length})
              {doc ? <span className='text-xs font-normal text-muted-foreground'>version {doc.version}</span> : null}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className='mb-4 flex items-end gap-2'>
              <div className='flex-1'>
                <label className='text-xs text-muted-foreground'>Tambah model id</label>
                <Input
                  value={newId}
                  onChange={(e) => setNewId(e.target.value)}
                  placeholder='misal: hy5-flash'
                  onKeyDown={(e) => e.key === 'Enter' && addModel()}
                />
              </div>
              <Select value={newTier} onValueChange={(v) => setNewTier(v as Tier)}>
                <SelectTrigger className='w-36'><SelectValue /></SelectTrigger>
                <SelectContent>
                  {TIER_OPTIONS.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
                </SelectContent>
              </Select>
              <Button variant='outline' onClick={addModel}><Plus /> Tambah</Button>
            </div>

            <div className='divide-y rounded-md border'>
              {rows.map(([id, tier]) => (
                <div key={id} className='flex items-center gap-3 px-3 py-2'>
                  <span className='min-w-0 flex-1 truncate font-mono text-sm'>{id}</span>
                  <Select value={tier} onValueChange={(v) => setModelTier(id, v as Tier)}>
                    <SelectTrigger className='w-32'><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {TIER_OPTIONS.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                  <Button size='sm' variant='ghost' className='text-destructive' onClick={() => removeModel(id)}>hapus</Button>
                  {rates[id] && rates[id].n > 0 ? (
                    <span className="text-xs tabular-nums text-muted-foreground" title={rates[id].reason ?? ''}>
                      {rates[id].delivered}/{rates[id].n}
                      {rates[id].suggested && rates[id].suggested !== tier ? (
                        <button
                          className="ml-2 rounded bg-amber-600 px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-amber-500"
                          title={'Saran: ' + (rates[id].reason ?? '') + ' — klik untuk terapkan'}
                          onClick={() => setModelTier(id, rates[id].suggested as Tier)}
                        >
                          saran {rates[id].suggested}
                        </button>
                      ) : null}
                    </span>
                  ) : null}
                  {tierBadge(tier)}
                </div>
              ))}
              {rows.length === 0 && <div className='p-4 text-center text-sm text-muted-foreground'>belum ada model terdaftar.</div>}
            </div>
          </CardContent>
        </Card>

        {msg ? (
          <p className={`mt-3 text-sm ${msg.ok ? 'text-emerald-600' : 'text-destructive'}`}>{msg.text}</p>
        ) : null}
      </Main>
    </>
  )
}