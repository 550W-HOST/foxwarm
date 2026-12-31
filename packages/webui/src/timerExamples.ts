import { HardDrive, PackageSearch, Sunrise, Tag, type LucideIcon } from 'lucide-react'

/**
 * Ready-made requests on Management › Timers. Choosing one puts its `prompt` in a Session's
 * composer, where the user edits and sends it; the Session then asks for what is missing and
 * creates the timer. Copy: `systemTimers.examples.*`.
 */
export const TIMER_EXAMPLES = [
  {
    id: 'morning', icon: Sunrise,
    title: 'systemTimers.examples.morning.title', schedule: 'systemTimers.examples.morning.schedule',
    detail: 'systemTimers.examples.morning.detail', prompt: 'systemTimers.examples.morning.prompt',
  },
  {
    id: 'disks', icon: HardDrive,
    title: 'systemTimers.examples.disks.title', schedule: 'systemTimers.examples.disks.schedule',
    detail: 'systemTimers.examples.disks.detail', prompt: 'systemTimers.examples.disks.prompt',
  },
  {
    id: 'dependencies', icon: PackageSearch,
    title: 'systemTimers.examples.dependencies.title', schedule: 'systemTimers.examples.dependencies.schedule',
    detail: 'systemTimers.examples.dependencies.detail', prompt: 'systemTimers.examples.dependencies.prompt',
  },
  {
    id: 'release', icon: Tag,
    title: 'systemTimers.examples.release.title', schedule: 'systemTimers.examples.release.schedule',
    detail: 'systemTimers.examples.release.detail', prompt: 'systemTimers.examples.release.prompt',
  },
] as const satisfies ReadonlyArray<{ id: string; icon: LucideIcon; title: string; schedule: string; detail: string; prompt: string }>
