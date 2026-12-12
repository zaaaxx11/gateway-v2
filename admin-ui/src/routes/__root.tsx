import { type QueryClient } from '@tanstack/react-query'
import { createRootRouteWithContext, Outlet, type ErrorComponentProps } from '@tanstack/react-router'
import { Toaster } from '@/components/ui/sonner'
import { NavigationProgress } from '@/components/navigation-progress'

function NotFound() {
  return (
    <div className='flex h-svh items-center justify-center'>
      <div className='text-center'>
        <h1 className='text-4xl font-bold'>404</h1>
        <p className='text-muted-foreground mt-2'>Page not found</p>
      </div>
    </div>
  )
}

function ErrorPage({ error }: ErrorComponentProps) {
  return (
    <div className='flex h-svh items-center justify-center'>
      <div className='text-center'>
        <h1 className='text-4xl font-bold text-destructive'>Error</h1>
        <p className='text-muted-foreground mt-2'>{(error as Error | undefined)?.message ?? 'Something went wrong'}</p>
      </div>
    </div>
  )
}

export const Route = createRootRouteWithContext<{
  queryClient: QueryClient
}>()({
  component: () => {
    return (
      <>
        <NavigationProgress />
        <Outlet />
        <Toaster duration={5000} />
      </>
    )
  },
  notFoundComponent: NotFound,
  errorComponent: ErrorPage,
})