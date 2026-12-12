import { createFileRoute, redirect } from '@tanstack/react-router'
import { AuthenticatedLayout } from '@/components/layout/authenticated-layout'
import { isAuthenticated } from '@/lib/api'

export const Route = createFileRoute('/_authenticated')({
  component: AuthenticatedLayout,
  // Auth gate: tanpa admin key → /login. Key hanya divalidasi server pada
  // request pertama (401/403 → interceptor api.js clear + redirect).
  beforeLoad: () => {
    if (!isAuthenticated()) {
      throw redirect({ to: '/login' })
    }
  },
})