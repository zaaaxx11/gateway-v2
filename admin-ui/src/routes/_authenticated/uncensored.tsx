import { createFileRoute } from '@tanstack/react-router'
import { safetyPolicyPage } from '@/features/safetyPolicy'

export const Route = createFileRoute('/_authenticated/safetyPolicy')({ component: safetyPolicyPage })
