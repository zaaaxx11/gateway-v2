import { createFileRoute } from '@tanstack/react-router'
import { TiersPage } from '@/features/tiers'

export const Route = createFileRoute('/_authenticated/tiers')({ component: TiersPage })