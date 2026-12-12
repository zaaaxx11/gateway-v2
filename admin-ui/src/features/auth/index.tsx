import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { KeyRound, LogIn, AlertTriangle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import { ThemeSwitch } from '@/components/theme-switch'
import api, { clearAuth, errMessage, loginWithSession } from '@/lib/api'

/**
 * Halaman login admin: input admin key → POST /admin/session → server
 * set cookie HttpOnly (gw_admin_session, 12h, SameSite=Strict) → redirect.
 * Key TIDAK disimpan di browser (localStorage lama dibersihkan kalau ada).
 */
export function AuthPage() {
  const navigate = useNavigate()
  const [key, setKey] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const trimmed = key.trim()
    if (!trimmed) {
      setError('Admin key wajib diisi.')
      return
    }
    setChecking(true)
    setError(null)
    // Buang sisa key dari flow lama (localStorage) SEBELUM login baru.
    clearAuth()
    try {
      // Tukar key sekali ini -> cookie HttpOnly di-set server.
      await loginWithSession(trimmed)
      // Verifikasi sesi hidup (cookie sudah ikut otomatis: withCredentials).
      await api.get('/admin/status')
      navigate({ to: '/' })
    } catch (err) {
      clearAuth()
      setError(errMessage(err, 'Admin key ditolak gateway (403).'))
    } finally {
      setChecking(false)
    }
  }

  return (
    <div className='flex min-h-svh flex-col'>
      <div className='flex items-center justify-between p-4'>
        <div className='flex items-center gap-2 text-sm font-semibold'>
          <KeyRound className='h-4 w-4' /> Gateway Admin
        </div>
        <ThemeSwitch />
      </div>
      <div className='flex flex-1 items-center justify-center p-4'>
        <Card className='w-full max-w-sm'>
          <CardHeader>
            <CardTitle className='text-xl'>Masuk dengan Admin Key</CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className='space-y-4'>
              <div className='space-y-2'>
                <Label htmlFor='admin-key'>Admin key</Label>
                <input
                  id='admin-key'
                  type='password'
                  autoFocus
                  autoComplete='off'
                  placeholder='tempel admin key gateway'
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  className='w-full rounded-md border bg-background px-3 py-2 text-sm'
                />
              </div>
              {error && (
                <div className='flex items-center gap-2 text-sm text-destructive'>
                  <AlertTriangle className='h-4 w-4 flex-shrink-0' /> {error}
                </div>
              )}
              <Button type='submit' className='w-full' disabled={checking}>
                <LogIn className='mr-1 h-4 w-4' />
                {checking ? 'Memverifikasi…' : 'Masuk'}
              </Button>
              <p className='text-xs text-muted-foreground'>
                Key dikirim sekali ke gateway dan ditukar dengan session cookie
                HttpOnly (12 jam) — tidak disimpan di browser.
              </p>
            </form>
          </CardContent>
        </Card>
      </div>
    </div>
  )
}