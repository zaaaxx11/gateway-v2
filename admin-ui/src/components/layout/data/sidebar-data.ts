import {
  LayoutDashboard,
  Cpu,
  Server,
  Key,
  Layers,
  Activity,
  FileSearch,
ShieldCheck, Gauge,
  Settings,
  Terminal,
  Command,
} from 'lucide-react'
import { type SidebarData } from '../types'

export const sidebarData: SidebarData = {
  user: {
    name: 'Gateway Admin',
    email: 'admin@gateway.local',
    avatar: '',
  },
  teams: [
    {
      name: 'Signal Research',
      logo: Command,
      plan: 'Gateway v2',
    },
  ],
  navGroups: [
    {
      title: 'Monitor',
      items: [
        {
          title: 'Dashboard',
          url: '/',
          icon: LayoutDashboard,
        },
        {
          title: 'Console',
          url: '/console',
          icon: Terminal,
        },
        {
          title: 'Usage',
          url: '/usage',
          icon: Activity,
        },
        {
          title: 'Audit',
          url: '/audit',
          icon: FileSearch,
        },
      ],
    },
    {
      title: 'Manage',
      items: [
        {
          title: 'Models',
          url: '/models',
          icon: Cpu,
        },
        {
          title: 'Providers',
          url: '/providers',
          icon: Server,
        },
        {
          title: 'Keys',
          url: '/keys',
          icon: Key,
        },
        {
          title: 'Groups',
          url: '/groups',
          icon: Layers,
        },
        {
          title: 'safetyPolicy Pool',
          url: '/safetyPolicy',
          icon: ShieldCheck,
          badge: 'next wave',
        },
        {
          title: 'Model Tiers',
          url: '/tiers',
          icon: Gauge,
        },
      ],
    },
    {
      title: 'System',
      items: [
        {
          title: 'Settings',
          url: '/settings',
          icon: Settings,
        },
      ],
    },
  ],
}