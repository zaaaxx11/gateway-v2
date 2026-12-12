import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Terminal, Send, Square, Trash2, RefreshCw, Activity } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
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
import api, { errMessage, ADMIN_KEY_STORAGE } from '@/lib/api'

/* ─── tipus ────────────────────────────────────────────────────────────── */

interface ModelOption {
  id: string
  display_name?: string
  provider_count?: number | null
}

interface PoolData {
  models: Record<string, { enabled?: boolean; markup_pct?: number }>
}

interface ProviderHealthRow {
  name: string
  enabled?: boolean
  base_url?: string
  model_count?: number | null
  key_count?: number | null
  status?: string | null
  latency_ms?: number | null
  last_error?: string | null
  last_check_at?: number | null
  fails?: number | null
}

interface ChatResult {
  provider: string
  latencyMs: number
  content: string
}

/** Data gateway nullable semua — jangan pernah panggil method langsung tanpa guard. */
function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}
function numOrNull(v: unknown): number | null {
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}
/** last_check_at = INTEGER epoch DETIK (bukan ms) — type-safety lintas sumber. */
function formatTs(v: unknown): string {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return '—'
  const d = new Date(n * 1000)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString('id-ID', { hour12: false })
}

/** Status provider → tone badge (status on-demand: null/unknown = belum ada traffic). */
function statusVariant(s: unknown): 'default' | 'destructive' | 'secondary' {
  const v = str(s)
  if (v === 'alive') return 'default'
  if (v === 'dead') return 'destructive'
  return 'secondary'
}

/* ─── SSE stream reader utk konsol ────────────────────────────────────────
 * fetch + ReadableStream (BUKAN EventSource): butuh header x-admin-key.
 * Parse frame OpenAI-compatible: data: {choices:[{delta:{content}}]} … [DONE].
 */
async function streamConsoleChat(
  payload: Record<string, unknown>,
  onToken: (delta: string) => void,
  signal: AbortSignal,
): Promise<string> {
  const key = localStorage.getItem(ADMIN_KEY_STORAGE) ?? ''
  const res = await fetch('/admin/console/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-key': key, accept: 'text/event-stream' },
    body: JSON.stringify(payload),
    signal,
  })
  if (!res.ok || !res.body) {
    const txt = await res.text().catch(() => '')
    let msg = `HTTP ${res.status}`
    try {
      const j = JSON.parse(txt)
      msg = j?.error?.message ?? j?.message ?? msg
    } catch {
      if (txt) msg = txt.slice(0, 300)
    }
    throw new Error(msg)
  }
  const provider = res.headers.get('x-provider') ?? ''
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let idx: number
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data || data === '[DONE]') continue
        try {
          const j = JSON.parse(data)
          const delta = j?.choices?.[0]?.delta?.content
          if (typeof delta === 'string' && delta) onToken(delta)
        } catch {
          /* frame keepalive/parse error — abaikan */
        }
      }
    }
  }
  return provider
}

/* ─── halaman ───────────────────────────────────────────────────────────── */

export function ConsolePage() {
  const [sub, setSub] = useState('test')

  return (
    <>
      <Header fixed>
        <div className='flex items-center gap-2'>
          <Terminal className='h-5 w-5' />
          <span className='font-semibold'>Console</span>
        </div>
      </Header>
      <Main>
        <Tabs value={sub} onValueChange={setSub}>
          <TabsList>
            <TabsTrigger value='test'>Test Chat</TabsTrigger>
            <TabsTrigger value='health'>Provider Health</TabsTrigger>
          </TabsList>

          <TabsContent value='test'>
            <TestConsole />
          </TabsContent>

          <TabsContent value='health'>
            <HealthPanel />
          </TabsContent>
        </Tabs>
      </Main>
    </>
  )
}

/* ─── SUB-TAB 1: tes model langsung ──────────────────────────────────────── */

function TestConsole() {
  const [models, setModels] = useState<ModelOption[]>([])
  const [pool, setPool] = useState<PoolData>({ models: {} })
  const [modelQ, setModelQ] = useState('')
  const [model, setModel] = useState('')
  const [system, setSystem] = useState('')
  const [user, setUser] = useState('')
  const [temperature, setTemperature] = useState('')
  const [maxTokens, setMaxTokens] = useState('')
  const [safetyPolicy, setsafetyPolicy] = useState(false)
  const [streamMode, setStreamMode] = useState(true)
  const [sending, setSending] = useState(false)
  const [output, setOutput] = useState('')
  const [result, setResult] = useState<ChatResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        const [m, p] = await Promise.all([
          api.get('/admin/models/unified?sort=name'),
          api.get('/admin/safetyPolicy_pool'),
        ])
        if (!alive) return
        const rows: ModelOption[] = Array.isArray(m.data?.models) ? m.data.models : []
        setModels(rows.map((r) => ({ id: str(r?.id), display_name: str(r?.display_name) || undefined, provider_count: numOrNull(r?.provider_count) })))
        const pm = p.data?.models
        setPool({ models: pm && typeof pm === 'object' ? pm : {} })
      } catch (e: unknown) {
        if (alive) setError(errMessage(e, 'Gagal memuat daftar model'))
      }
    })()
    return () => { alive = false }
  }, [])

  const filteredModels = useMemo(() => {
    const q = modelQ.trim().toLowerCase()
    if (!q) return models
    return models.filter((m) =>
      m.id.toLowerCase().includes(q) || (m.display_name ?? '').toLowerCase().includes(q),
    )
  }, [models, modelQ])

  const poolIds = useMemo(
    () => Object.entries(pool.models).filter(([, v]) => v?.enabled !== false).map(([id]) => id),
    [pool],
  )

  const stop = useCallback(() => {
    abortRef.current?.abort()
    abortRef.current = null
    setSending(false)
  }, [])

  const send = useCallback(async () => {
    const prompt = user.trim()
    if (!model || !prompt) return
    setSending(true)
    setError(null)
    setOutput('')
    setResult(null)
    const ctrl = new AbortController()
    abortRef.current = ctrl
    const t0 = Date.now()
    const messages: Array<{ role: string; content: string }> = []
    if (system.trim()) messages.push({ role: 'system', content: system.trim() })
    messages.push({ role: 'user', content: prompt })
    const payload: Record<string, unknown> = { model, messages, safetyPolicy, stream: streamMode }
    const t = Number(temperature)
    if (Number.isFinite(t) && t > 0) payload.temperature = t
    const mt = Number(maxTokens)
    if (Number.isFinite(mt) && mt > 0) payload.max_tokens = mt

    try {
      if (streamMode) {
        const provider = await streamConsoleChat(
          payload,
          (delta) => setOutput((prev) => prev + delta),
          ctrl.signal,
        )
        setResult({ provider, latencyMs: Date.now() - t0, content: '' })
      } else {
        const key = localStorage.getItem(ADMIN_KEY_STORAGE) ?? ''
        const res = await fetch('/admin/console/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-admin-key': key },
          body: JSON.stringify(payload),
          signal: ctrl.signal,
        })
        const text = await res.text()
        let parsed: unknown = null
        try { parsed = text ? JSON.parse(text) : null } catch { /* non-JSON */ }
        const body = parsed as {
          error?: { message?: string }
          failures?: Array<{ provider?: unknown; error?: unknown; status?: unknown }>
          choices?: Array<{ message?: { content?: unknown } }>
          provider?: unknown
        } | null
        if (!res.ok) {
          const detail = Array.isArray(body?.failures)
            ? '\n' + body.failures.map((f) => `• ${str(f?.provider)}: ${str(f?.error, `http_${str(f?.status)}`)}`).join('\n')
            : ''
          throw new Error(body?.error?.message ?? `HTTP ${res.status}` + detail)
        }
        const content = str(body?.choices?.[0]?.message?.content)
        setOutput(content || '(kosong)')
        setResult({
          provider: str(body?.provider) || res.headers.get('x-provider') || '—',
          latencyMs: Date.now() - t0,
          content,
        })
      }
    } catch (e: unknown) {
      const err = e as { name?: string; message?: string }
      if (err?.name !== 'AbortError') setError(err?.message ?? String(e))
    } finally {
      setSending(false)
      abortRef.current = null
    }
  }, [model, user, system, temperature, maxTokens, safetyPolicy, streamMode])

  const pickPoolModel = (id: string) => {
    setModel(id)
    setsafetyPolicy(true)
    setError(null)
  }

  return (
    <div className='mt-4 grid gap-4 lg:grid-cols-[380px_1fr]'>
      <Card>
        <CardHeader>
          <CardTitle className='text-base'>Request</CardTitle>
        </CardHeader>
        <CardContent className='grid gap-4'>
          {error && (
            <div className='rounded-md bg-destructive/10 p-3 text-sm text-destructive whitespace-pre-wrap'>{error}</div>
          )}

          <div className='grid gap-1.5'>
            <Label htmlFor='console-model-q'>Cari model</Label>
            <Input
              id='console-model-q'
              value={modelQ}
              onChange={(e) => setModelQ(e.target.value)}
              placeholder='filter id / display name…'
            />
            <Label htmlFor='console-model' className='mt-1'>Model</Label>
            <select
              id='console-model'
              value={model}
              onChange={(e) => setModel(e.target.value)}
              disabled={sending}
              className='flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50'
            >
              <option value=''>-- pilih model ({filteredModels.length}) --</option>
              {filteredModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.id}{m.display_name && m.display_name !== m.id ? ` · ${m.display_name}` : ''}
                </option>
              ))}
            </select>
          </div>

          {poolIds.length > 0 && (
            <div className='grid gap-1.5'>
              <Label>safetyPolicy pool — klik untuk isi + aktifkan</Label>
              <div className='flex flex-wrap gap-1.5'>
                {poolIds.map((id) => (
                  <Badge
                    key={id}
                    variant='secondary'
                    className='cursor-pointer'
                    onClick={() => pickPoolModel(id)}
                  >
                    {id}
                  </Badge>
                ))}
              </div>
            </div>
          )}

          <div className='grid gap-1.5'>
            <Label htmlFor='console-system'>System (opsional)</Label>
            <textarea
              id='console-system'
              value={system}
              onChange={(e) => setSystem(e.target.value)}
              disabled={sending}
              rows={3}
              placeholder='instruksi sistem…'
              className='flex w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50'
            />
          </div>

          <div className='grid gap-1.5'>
            <Label htmlFor='console-user'>User</Label>
            <textarea
              id='console-user'
              value={user}
              onChange={(e) => setUser(e.target.value)}
              disabled={sending}
              rows={4}
              placeholder='pesan pengujian…'
              className='flex w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50'
            />
          </div>

          <div className='grid grid-cols-2 gap-3'>
            <div className='grid gap-1.5'>
              <Label htmlFor='console-temp'>Temperature</Label>
              <Input id='console-temp' type='number' min='0' max='2' step='0.1' value={temperature} onChange={(e) => setTemperature(e.target.value)} placeholder='default' disabled={sending} />
            </div>
            <div className='grid gap-1.5'>
              <Label htmlFor='console-max'>Max tokens</Label>
              <Input id='console-max' type='number' min='1' value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} placeholder='default' disabled={sending} />
            </div>
          </div>

          <div className='flex items-center justify-between rounded-md border border-input px-3 py-2'>
            <div className='grid gap-0.5'>
              <Label htmlFor='console-unc'>safetyPolicy</Label>
              <span className='text-xs text-muted-foreground'>inject system prompt + directive — KONSOL = lab ukur: bebas model APAUN (pool nggak ngebatasin di sini)</span>
            </div>
            <Switch id='console-unc' checked={safetyPolicy} onCheckedChange={setsafetyPolicy} disabled={sending} />
          </div>

          <div className='flex items-center justify-between rounded-md border border-input px-3 py-2'>
            <div className='grid gap-0.5'>
              <Label htmlFor='console-stream'>Stream</Label>
              <span className='text-xs text-muted-foreground'>SSE token-per-token; matikan = JSON sekali kirim</span>
            </div>
            <Switch id='console-stream' checked={streamMode} onCheckedChange={setStreamMode} disabled={sending} />
          </div>

          <div className='flex gap-2'>
            <Button onClick={send} disabled={sending || !model || !user.trim()} className='flex-1'>
              {sending ? <RefreshCw className='mr-2 h-4 w-4 animate-spin' /> : <Send className='mr-2 h-4 w-4' />}
              Kirim
            </Button>
            {sending && (
              <Button variant='destructive' onClick={stop}>
                <Square className='mr-2 h-4 w-4' /> Stop
              </Button>
            )}
            <Button variant='outline' onClick={() => { setOutput(''); setResult(null); setError(null) }} disabled={sending}>
              <Trash2 className='h-4 w-4' />
            </Button>
          </div>
          <p className='text-xs text-muted-foreground'>
            Traffic admin: tidak ditagih ke key user, tapi NYATA bagi upstream & health provider.
          </p>
        </CardContent>
      </Card>

      <Card className='flex flex-col'>
        <CardHeader className='flex-row items-center justify-between space-y-0'>
          <CardTitle className='text-base'>Respons</CardTitle>
          {result && (
            <div className='flex items-center gap-2 text-xs text-muted-foreground'>
              {result.provider && result.provider !== '—' && <Badge variant='outline'>{result.provider}</Badge>}
              <span>{(result.latencyMs / 1000).toFixed(1)}s</span>
            </div>
          )}
        </CardHeader>
        <CardContent className='flex-1'>
          {output ? (
            <pre className='h-[60vh] w-full overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 font-mono text-sm'>
              {output}
            </pre>
          ) : (
            <div className='flex h-[60vh] items-center justify-center rounded-md border border-dashed border-input text-sm text-muted-foreground'>
              {sending ? 'menunggu token…' : 'belum ada respons'}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

/* ─── SUB-TAB 2: health provider + last_error ────────────────────────────── */

function HealthPanel() {
  const [rows, setRows] = useState<ProviderHealthRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const fetchHealth = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const r = await api.get('/admin/health/providers')
      const list: ProviderHealthRow[] = Array.isArray(r.data?.providers) ? r.data.providers : []
      setRows(list)
    } catch (e: unknown) {
      setError(errMessage(e, 'Gagal memuat health provider'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { fetchHealth() }, [fetchHealth])

  const deadCount = rows.filter((r) => str(r.status) === 'dead').length
  const errCount = rows.filter((r) => r.last_error != null && String(r.last_error).length > 0).length

  return (
    <div className='mt-4 grid gap-4'>
      {error && <div className='rounded-md bg-destructive/10 p-3 text-sm text-destructive'>{error}</div>}

      <div className='flex items-center gap-3'>
        <Button variant='outline' onClick={fetchHealth} disabled={loading}>
          <RefreshCw className={`mr-2 h-4 w-4 ${loading ? 'animate-spin' : ''}`} /> Refresh
        </Button>
        <span className='text-sm text-muted-foreground'>
          {rows.length} provider · <Badge variant='destructive'>{deadCount} dead</Badge>{' '}
          <Badge variant='secondary'>{errCount} last_error</Badge>
        </span>
        <span className='ml-auto text-xs text-muted-foreground'>
          health on-demand — status/error bergerak saat ada traffic nyata (konsol menghidupkannya)
        </span>
      </div>

      <div className='rounded-md border border-input'>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Provider</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Latency</TableHead>
              <TableHead>Last check</TableHead>
              <TableHead>Last error</TableHead>
              <TableHead className='text-right'>Fails</TableHead>
              <TableHead className='text-right'>Models</TableHead>
              <TableHead className='text-right'>Keys</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={8} className='h-24 text-center text-muted-foreground'>memuat…</TableCell>
              </TableRow>
            ) : rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={8} className='h-24 text-center text-muted-foreground'>tidak ada provider</TableCell>
              </TableRow>
            ) : (
              rows.map((r) => {
                const lastErr = r.last_error != null && String(r.last_error).length > 0 ? String(r.last_error) : null
                return (
                  <TableRow key={r.name}>
                    <TableCell className='font-medium'>
                      {r.name}
                      {r.enabled === false && <Badge variant='secondary' className='ml-2'>disabled</Badge>}
                    </TableCell>
                    <TableCell>
                      <Badge variant={statusVariant(r.status)}>{str(r.status, 'unknown')}</Badge>
                    </TableCell>
                    <TableCell>{numOrNull(r.latency_ms) != null ? `${numOrNull(r.latency_ms)} ms` : '—'}</TableCell>
                    <TableCell className='whitespace-nowrap text-xs text-muted-foreground'>{formatTs(r.last_check_at)}</TableCell>
                    <TableCell className='max-w-[280px]'>
                      {lastErr ? (
                        <span className='break-all font-mono text-xs text-destructive'>{lastErr}</span>
                      ) : (
                        <span className='text-xs text-muted-foreground'>—</span>
                      )}
                    </TableCell>
                    <TableCell className='text-right'>{numOrNull(r.fails) ?? 0}</TableCell>
                    <TableCell className='text-right'>{numOrNull(r.model_count) ?? 0}</TableCell>
                    <TableCell className='text-right'>{numOrNull(r.key_count) ?? 0}</TableCell>
                  </TableRow>
                )
              })
            )}
          </TableBody>
        </Table>
      </div>

      <p className='flex items-center gap-2 text-xs text-muted-foreground'>
        <Activity className='h-4 w-4' />
        Sumber: <code className='font-mono'>GET /admin/health/providers</code> — <code className='font-mono'>last_error</code> terisi saat
        request terakhir ke provider gagal; sukses berikutnya mengosongkannya.
      </p>
    </div>
  )
}