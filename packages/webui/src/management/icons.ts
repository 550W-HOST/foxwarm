import {
  Activity, AlarmClock, ArrowRightLeft, Bell, Bot, Boxes, ChartColumn, ChartGantt, Cloud, ClipboardList, FileCode2, Gauge, KeyRound,
  Lightbulb, MessagesSquare, Palette, Plug, RadioTower, ScrollText, Server, ShieldCheck, Users, Webhook, type LucideIcon,
} from 'lucide-react'
import type { ManagementSection } from './sections'

export const SECTION_ICONS: Record<ManagementSection, LucideIcon> = {
  overview: Gauge, sessions: MessagesSquare, tasks: ClipboardList, proposals: Lightbulb,
  agents: Boxes, nodes: Server, models: Bot,
  channels: RadioTower, mcp: Plug, connections: Cloud, timers: AlarmClock, webhooks: Webhook,
  timeline: ChartGantt, usage: ChartColumn, activity: Activity, logs: ScrollText,
  authorization: ShieldCheck, secrets: KeyRound,
  members: Users, transfers: ArrowRightLeft, config: FileCode2,
  appearance: Palette, notifications: Bell,
}
