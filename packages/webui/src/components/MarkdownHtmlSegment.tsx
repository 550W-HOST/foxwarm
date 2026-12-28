import { memo, useCallback } from 'react'

interface MarkdownHtmlSegmentProps {
  html: string
}

const MarkdownHtmlSegment = memo(function MarkdownHtmlSegment({ html }: MarkdownHtmlSegmentProps) {
  const render = useCallback((segment: HTMLDivElement | null) => {
    if (!segment) return
    // When an earlier mutation (e.g. the work clock) left layout dirty, WebKit
    // can lay out a size container halfway through innerHTML, with the old text
    // gone and the new text not yet in place. That clamps a reader to the top
    // of a long reply. Settle layout with the previous paragraph still mounted.
    if (segment.hasChildNodes()) void segment.parentElement?.offsetHeight
    segment.innerHTML = html
  }, [html])
  return <div ref={render} className="foxwarm-markdown-segment" style={{ display: 'contents' }} />
})

export default MarkdownHtmlSegment