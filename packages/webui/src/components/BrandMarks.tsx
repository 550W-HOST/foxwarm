import { useId, type ReactNode } from 'react'
import { Box, Server } from 'lucide-react'
import { BRAND_MARKS, modelFamilyMarkId, serviceMarkId, type BrandMarkId } from '../brandMarks'

export function BrandGlyph({ mark, className }: { mark: BrandMarkId; className: string }) {
  const { evenodd, body, className: themeClass = '' } = BRAND_MARKS[mark]
  // Gradient ids must be unique per instance: a duplicate in a hidden panel would blank the visible one.
  const uid = 'fw-mark' + useId().replace(/[^A-Za-z0-9_-]/g, '')
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      fillRule={evenodd ? 'evenodd' : undefined}
      aria-hidden="true"
      focusable="false"
      className={`shrink-0 text-fw-text-strong ${themeClass} ${className}`}
      dangerouslySetInnerHTML={{ __html: body.replace(/%ID%/g, uid) }}
    />
  )
}

type MarkSize = 'inline' | 'sm' | 'md'

function MarkTile({ size, children, ...data }: { size: MarkSize; children: ReactNode; [key: `data-${string}`]: string }) {
  const dim = size === 'sm' ? 'h-6 w-6 rounded-md' : 'h-8 w-8 rounded-lg'
  const tile = size === 'inline' ? 'h-4 w-4' : `border border-fw-border bg-fw-surface-sunken ${dim}`
  return (
    <span
      {...data}
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center ${tile}`}
    >
      {children}
    </span>
  )
}

/** The connection's built-in service; custom endpoints show a neutral server. */
export function ServiceMark({ serviceId, size = 'md' }: { serviceId?: string | null; size?: MarkSize }) {
  const mark = serviceMarkId(serviceId)
  return (
    <MarkTile size={size} data-service-mark={mark ?? 'generic'}>
      {mark ? (
        <BrandGlyph mark={mark} className={size === 'md' ? 'h-[18px] w-[18px]' : 'h-3.5 w-3.5'} />
      ) : (
        <Server className={`${size === 'md' ? 'h-4 w-4' : 'h-3.5 w-3.5'} text-fw-text-muted`} strokeWidth={1.75} />
      )}
    </MarkTile>
  )
}

function FamilyGlyph({ mark, className }: { mark: BrandMarkId | null; className: string }) {
  return mark ? (
    <BrandGlyph mark={mark} className={className} />
  ) : (
    <Box className={`${className} text-fw-text-muted opacity-75`} strokeWidth={1.6} />
  )
}

/** Unboxed 16px family mark for a model ID (pass the upstream ID when one is configured). */
export function ModelFamilyMark({ modelId, className = '' }: { modelId: string | null | undefined; className?: string }) {
  const mark = modelFamilyMarkId(modelId)
  return (
    <span
      aria-hidden="true"
      data-model-mark={mark ?? 'generic'}
      className={`inline-flex h-4 w-4 shrink-0 items-center justify-center ${className}`}
    >
      <FamilyGlyph mark={mark} className="h-[15px] w-[15px]" />
    </span>
  )
}

/** The same family mark in the 32px tile, for headers that already use one. */
export function ModelMarkTile({ modelId }: { modelId: string | null | undefined }) {
  const mark = modelFamilyMarkId(modelId)
  return (
    <MarkTile size="md" data-model-mark={mark ?? 'generic'}>
      <FamilyGlyph mark={mark} className="h-[18px] w-[18px]" />
    </MarkTile>
  )
}
