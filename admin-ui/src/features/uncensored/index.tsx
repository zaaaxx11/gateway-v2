import { useState, useEffect, useCallback, useMemo } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import api from '@/lib/api'
import { Shield, Plus, Trash2, RefreshCw } from 'lucide-react'

interface PoolModel { enabled: boolean; markup_pct: number }
interface PoolData { version: number; models: Record<string, PoolModel> }
interface AvailableModel { id: string; provider: string; alive: boolean | null }

export function safetyPolicyPage() {
  const [pool, setPool] = useState<PoolData | null>(null)
  const [available, setAvailable] = useState<AvailableModel[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState('')
  const [newMarkup, setNewMarkup] = useState('0')
  const [saving, setSaving] = useState(false)

  const fetchAll = useCallback(async () => {
    setLoading(true); setError(null)
    try {
      const [p, a] = await Promise.all([
        api.get('/admin/safetyPolicy_pool'),
        api.get('/admin/safetyPolicy_pool/available'),
      ])
      setPool({ version: p.data.version, models: p.data.models ?? {} })
      setAvailable(a.data.models ?? [])
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e.message)
    } finally { setLoading(false) }
  }, [])

  useEffect(() => { fetchAll() }, [])

  // Kandidat = model katalog yang belum masuk pool
  const candidates = useMemo(
    () => available.filter(m => !pool?.models?.[m.id]),
    [available, pool],
  )

  const addModel = async () => {
    const id = selected
    if (!id) return
    setSaving(true)
    try {
      await api.post('/admin/safetyPolicy_pool/models', { id, enabled: true, markup_pct: Number(newMarkup) || 0 })
      setSelected(''); setNewMarkup('0')
      await fetchAll()
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e.message)
    } finally { setSaving(false) }
  }

  const removeModel = async (id: string) => {
    setSaving(true)
    try {
      await api.delete(`/admin/safetyPolicy_pool/models/${encodeURIComponent(id)}`)
      await fetchAll()
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e.message)
    } finally { setSaving(false) }
  }

  const toggleModel = async (id: string, current: PoolModel) => {
    setSaving(true)
    try {
      await api.post('/admin/safetyPolicy_pool/models', { id, enabled: !current.enabled, markup_pct: current.markup_pct })
      await fetchAll()
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e.message)
    } finally { setSaving(false) }
  }

  const modelEntries = pool ? Object.entries(pool.models) : []

  return (
    <>
      <Header fixed>
        <div className="flex items-center gap-2">
          <Shield className="h-5 w-5" />
          <span className="font-semibold">safetyPolicy Pool</span>
        </div>
      </Header>
      <Main>
        {error && <div className="mb-4 rounded-md bg-destructive/10 p-3 text-sm text-destructive">{error}</div>}
        <Card className="mb-6">
          <CardHeader>
            <CardTitle>Add Model to Pool</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex gap-3 items-end">
              <div className="flex-1">
                <Label htmlFor="model-select">Model</Label>
                <select
                  id="model-select"
                  value={selected}
                  onChange={e => setSelected(e.target.value)}
                  disabled={loading || candidates.length === 0}
                  className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <option value="">
                    {loading ? 'Loading...' : candidates.length === 0 ? 'Semua model sudah di pool' : '-- Pilih model --'}
                  </option>
                  {candidates.map(m => (
                    <option key={m.id} value={m.id}>
                      {m.id}{m.provider ? ` · ${m.provider}` : ''}{m.alive === true ? ' ●' : ''}
                    </option>
                  ))}
                </select>
              </div>
              <div className="w-32">
                <Label htmlFor="markup">Markup %</Label>
                <Input id="markup" type="number" min="0" value={newMarkup} onChange={e => setNewMarkup(e.target.value)} placeholder="0" />
              </div>
              <Button onClick={addModel} disabled={saving || !selected}>
                <Plus className="h-4 w-4 mr-1" /> Add
              </Button>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              {candidates.length} model tersedia · ● = sudah terverifikasi alive
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <CardTitle>Pool Models ({modelEntries.length})</CardTitle>
              <Button variant="ghost" size="sm" onClick={fetchAll} disabled={loading}>
                <RefreshCw className="h-4 w-4" />
              </Button>
            </div>
          </CardHeader>
          <CardContent>
            {loading ? <p className="text-muted-foreground">Loading...</p> : modelEntries.length === 0 ? (
              <p className="text-muted-foreground text-sm">Pool kosong. Tambah model di atas.</p>
            ) : (
              <div className="space-y-2">
                {modelEntries.map(([id, m]) => (
                  <div key={id} className="flex items-center justify-between rounded-md border p-3">
                    <div className="flex items-center gap-3">
                      <span className={`inline-block h-2 w-2 rounded-full ${m.enabled ? 'bg-green-500' : 'bg-gray-400'}`} />
                      <span className="font-mono text-sm">{id}</span>
                      <span className="text-xs text-muted-foreground">markup: {m.markup_pct}%</span>
                    </div>
                    <div className="flex gap-2">
                      <Button variant="outline" size="sm" onClick={() => toggleModel(id, m)} disabled={saving}>
                        {m.enabled ? 'Disable' : 'Enable'}
                      </Button>
                      <Button variant="destructive" size="sm" onClick={() => removeModel(id)} disabled={saving}>
                        <Trash2 className="h-3 w-3" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
            {pool && <p className="mt-4 text-xs text-muted-foreground">Pool version: {pool.version}</p>}
          </CardContent>
        </Card>
      </Main>
    </>
  )
}
