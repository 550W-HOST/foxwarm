import {
  Activity, AlarmClock, ArrowRightLeft, Bell, Bot, Boxes, ChartColumn, ClipboardList, FileCode2, Gauge, KeyRound,
  Lightbulb, MessagesSquare, Palette, Plug, RadioTower, ScrollText, Server, Settings2, ShieldCheck, Users, Webhook, type LucideIcon,
} from 'lucide-react'
import type { ManagementSection } from './sections'

export const SECTION_ICONS: Record<ManagementSection, LucideIcon> = {
  overview: Gauge, sessions: MessagesSquare, tasks: ClipboardList, proposals: Lightbulb,
  agents: Boxes, nodes: Server, models: Bot,
  channels: RadioTower, mcp: Plug, timers: AlarmClock, webhooks: Webhook,
  usage: ChartColumn, activity: Activity, logs: ScrollText,
  authorization: ShieldCheck, secrets: KeyRound,
  general: Settings2, members: Users, transfers: ArrowRightLeft, config: FileCode2,
  appearance: Palette, notifications: Bell,
}
