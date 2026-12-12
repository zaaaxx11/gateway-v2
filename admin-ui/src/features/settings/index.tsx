import { useState, useEffect, useCallback } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent } from '@/components/ui/card'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import api from '@/lib/api'
import { RefreshCw, Settings, Save } from 'lucide-react'

interface SettingEntry { value: string; updated_at: number }

export function SettingsPage() {
  const [settings, setSettings] = useState<Record<string, SettingEntry>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)

  const fetch = useCallback(async () => {
    setLoading(true); setError(null)
    try {
      const r = await api.get('/admin/settings')
      setSettings(r.data?.settings ?? {})
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e.message)
    } finally { setLoading(false) }
  }, [])

  useEffect(() => { fetch() }, [])

  const save = async (key: string, value: string) => {
    setSaving(true)
    try {
      await api.put('/admin/settings', { key, value })
      setEditing(prev => { const n = { ...prev }; delete n[key]; return n })
      await fetch()
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e.message)
    } finally { setSaving(false) }
  }

  const fmtTime = (ts: number) => new Date(ts * 1000).toLocaleString()

  // Common settings with labels
  const known: Record<string, { label: string; desc: string; placeholder: string }> = {
    rpm_limit: { label: 'Global RPM Limit', desc: 'Batas permintaan per detik (sliding window). Default 1.000.000 = unlimited.', placeholder: '1000000' },
  }

  // Show known settings first, then any other unknown ones (skip per-key/group internals)
  const entries = Object.entries(settings).filter(([k]) => !k.startsWith('key:') && !k.startsWith('group:'))
  const knownKeys = Object.keys(known)
  const knownEntries = entries.filter(([k]) => knownKeys.includes(k))
  const otherEntries = entries.filter(([k]) => !knownKeys.includes(k))

  return (
    <>
      <Header fixed>
        <div className="flex items-center gap-2">
          <Settings className="h-4 w-4" />
          <h1 className="text-lg font-semibold">Settings</h1>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Button size="sm" variant="ghost" onClick={fetch} disabled={loading}><RefreshCw className="h-3 w-3" /></Button>
          <ThemeSwitch />
          <ProfileDropdown />
        </div>
      </Header>
      <Main>
        {error && <p className="text-red-500 text-sm mb-2">{error}</p>}
        <div className="space-y-4 max-w-2xl">
          {/* Known settings */}
          {knownEntries.map(([key, entry]) => {
            const meta = known[key]
            const editVal = editing[key] ?? entry.value
            return (
              <Card key={key}>
                <CardContent className="p-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <div>
                      <Label className="text-sm font-medium">{meta.label}</Label>
                      <p className="text-xs text-muted-foreground">{meta.desc}</p>
                    </div>
                    <span className="text-[10px] text-muted-foreground">{entry.updated_at ? fmtTime(entry.updated_at) : 'baru'}</span>
                  </div>
                  <div className="flex gap-2">
                    <Input
                      value={editVal}
                      onChange={e => setEditing(prev => ({ ...prev, [key]: e.target.value }))}
                      placeholder={meta.placeholder}
                      className="h-8 text-sm font-mono"
                    />
                    <Button size="sm" onClick={() => save(key, editVal)} disabled={saving || editVal === entry.value}>
                      <Save className="h-3 w-3 mr-1" /> Save
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )
          })}

          {/* Other settings (raw) */}
          {otherEntries.length > 0 && (
            <Card>
              <CardContent className="p-4">
                <Label className="text-sm font-medium mb-2 block">Other Settings</Label>
                <div className="space-y-2 text-xs font-mono">
                  {otherEntries.map(([key, entry]) => (
                    <div key={key} className="flex justify-between border-b pb-1">
                      <span className="text-muted-foreground">{key}</span>
                      <span>{entry.value}</span>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          )}

          {entries.length === 0 && !loading && (
            <p className="text-muted-foreground text-sm">Belum ada settings tersimpan.</p>
          )}
        </div>
      </Main>
    </>
  )
}