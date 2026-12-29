import { memo, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react'
import ArtifactView from '../artifacts/ArtifactView'
import type { CodeLinkBase } from '../codeFileLinks'
import { handleMarkdownLinkClick } from './chatShared'
import { pageLinkRenderer, handlePageLinkClick } from './pageLinks'
import { codeFileLinkRenderer, handleRenderedCodeLinkClick, type CodeLinkActivate } from './CodeFileLink'
import MarkdownHtmlSegment from './MarkdownHtmlSegment'
import { configureMarkdownImages, renderCachedAssistantMarkdownSegments, type MarkdownRenderSegment } from './markdownRenderer'
import { makeApiUrl } from '../config'
import { decorateCodeBlocks, handleCodeCopyClick } from './markdownCodeBlocks'
import SpecialBlock, { MermaidDiagram } from './SpecialBlock'
import type { CitationRenderOptions } from './webSearchCitations'
import { useMasterNodeOffered } from '../masterNode'
import type { PlainMessageKey } from '../i18n'
import { useI18n } from '../i18n/react'
import { usePreviewNode } from '../useNodeDirectory'
import { parseSearchReference } from '../globalSearch'
import { decorateReferences, REFERENCE_ATTRIBUTE, ReferenceLinksContext } from './referenceLinks'

// Markdown images load from this server's blobs only, under the WebUI's base path.
configureMarkdownImages({ origin: window.location.origin, blobBase: makeApiUrl('/blobs/').toString() })

/** The surface that gives assistant-written Markdown its message typography. */
export function MessageMarkdownSurface(props: React.HTMLAttributes<HTMLDivElement>) {
  return <div {...props} className="foxwarm-assistant-message-markdown" />
}

/**
 * Assistant Markdown: the sanitized renderer with math, Mermaid, artifacts and Code file links.
 * With `onCodeLink`, file links resolve against `linkBase` and open the file-link menu.
 * A page address on `linkBase`'s Node opens that Node's preview where it has previews.
 * With `references`, message and Task references link where the Chat can open them.
 */
export const MarkdownContent = memo(function MarkdownContent({ text, artifactSessionId, streaming, citations, linkBase, onCodeLink, rendered, references, sourceLines }: { text: string; /** Marks blocks with their lines in `text`, for notes on it. */ sourceLines?: boolean; rendered?: readonly MarkdownRenderSegment[]; artifactSessionId?: string; streaming?: boolean; citations?: CitationRenderOptions | false; linkBase?: CodeLinkBase; onCodeLink?: CodeLinkActivate; references?: boolean }) {
  // File links need the app's Code handler; without one, links keep their ordinary rendering.
  const fileLinks = !!onCodeLink
  const masterOffered = useMasterNodeOffered()
  const previewNode = usePreviewNode(linkBase?.nodeId)
  const { t } = useI18n()
  const [previewError, setPreviewError] = useState<PlainMessageKey | null>(null)
  const offered = useContext(ReferenceLinksContext)
  const links = references ? offered : null
  // A revisit reuses this browser context's sanitized output for the same complete inputs.
  const segments = useMemo(() => rendered ?? renderCachedAssistantMarkdownSegments(text, { enabled: !!artifactSessionId, streaming }, citations,
    fileLinks || previewNode ? {
      key: JSON.stringify([fileLinks, linkBase ?? null, masterOffered, previewNode?.id, previewNode?.displayName]),
      render: pageLinkRenderer(previewNode, fileLinks ? codeFileLinkRenderer(linkBase, masterOffered) : undefined),
    } : undefined,
    links ? { key: links.key, decorate: (renderer, inLink) => decorateReferences(renderer, inLink, links.accepts, false) } : undefined, sourceLines ? 1 : undefined), [rendered, sourceLines, text, artifactSessionId, streaming, citations, fileLinks, linkBase, masterOffered, previewNode, links?.key])
  const handleClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (handleCodeCopyClick(event)) return
    const written = links && (event.target as Element).closest(`a[${REFERENCE_ATTRIBUTE}]`)?.getAttribute(REFERENCE_ATTRIBUTE)
    const reference = written ? parseSearchReference(written) : null
    if (reference) {
      event.preventDefault()
      event.stopPropagation()
      links!.open(reference)
      return
    }
    if (handlePageLinkClick(event, setPreviewError)) return
    if (!handleRenderedCodeLinkClick(event, onCodeLink)) handleMarkdownLinkClick(event)
  }, [onCodeLink, links])
  // Code blocks get their bar each time their HTML is set; a streaming reply isn't highlighted yet.
  const rootRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => rootRef.current ? decorateCodeBlocks(rootRef.current, !streaming) : undefined, [segments, streaming])
  return (
    <div ref={rootRef} className="min-w-0 max-w-full foxwarm-markdown prose prose-sm dark:prose-invert max-w-none prose-pre:bg-fw-assistant-code-surface prose-pre:text-fw-assistant-code-text prose-p:my-2 prose-headings:my-2 prose-ul:my-2 prose-ol:my-2 prose-li:my-0" onClick={handleClick}>
      {segments.map((segment) => {
        if (segment.kind === 'artifact') return artifactSessionId ? <div key={`markdown-token-${segment.tokenIndex}-${segment.reference.artifactId}-${segment.reference.revision}`} data-search-exclude className="not-prose"><ArtifactView reference={segment.reference} sessionId={artifactSessionId} /></div> : null
        if (segment.kind === 'html') {
          return <MarkdownHtmlSegment key={`markdown-token-${segment.tokenIndex}`} html={segment.html} />
        }
        if (segment.kind === 'latex') {
          return (
            <div key={`markdown-token-${segment.tokenIndex}`} data-search-exclude className="contents">
              <SpecialBlock kind="latex" label="LaTeX" raw={segment.raw}>
                <div className="foxwarm-special-block-latex min-w-0 max-w-full overflow-x-auto" dangerouslySetInnerHTML={{ __html: segment.html }} />
              </SpecialBlock>
            </div>
          )
        }
        return (
          <div key={`markdown-token-${segment.tokenIndex}`} data-search-exclude className="contents">
            <SpecialBlock kind="mermaid" label="Mermaid" raw={segment.raw}>
              <MermaidDiagram source={segment.source} />
            </SpecialBlock>
          </div>
        )
      })}
      {previewError && <p role="alert" className="text-fw-small text-fw-danger">{t(previewError)}</p>}
    </div>
  )
})
