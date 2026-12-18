import { Component, type ErrorInfo, type ReactNode } from 'react'
import { useI18n } from '../i18n/react'

interface WorkbenchTabErrorBoundaryProps {
  tabId: string
  tabTitle: string
  canClose?: boolean
  onClose?: () => void
  /** A shared view owner can show its retry action in each affected section. */
  renderError?: (error: ReactNode) => ReactNode
  children: ReactNode
}

type WorkbenchTabErrorBoundaryState = {
  error: Error | null
}

export default class WorkbenchTabErrorBoundary extends Component<WorkbenchTabErrorBoundaryProps, WorkbenchTabErrorBoundaryState> {
  state: WorkbenchTabErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): WorkbenchTabErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Workbench tab failed to render', { tabId: this.props.tabId, tabTitle: this.props.tabTitle }, error, info)
  }

  private retry = () => {
    this.setState({ error: null })
  }

  render() {
    if (!this.state.error) {
      return this.props.children
    }

    const error = <TabErrorView onRetry={this.retry} onClose={this.props.canClose ? this.props.onClose : undefined} />
    return this.props.renderError ? this.props.renderError(error) : error
  }
}

function TabErrorView({ onRetry, onClose }: { onRetry: () => void; onClose?: () => void }) {
  const { t } = useI18n()
  return (
    <div className="flex h-full min-h-0 items-center justify-center bg-fw-surface-sunken px-6 text-center text-sm text-fw-text-muted dark:bg-fw-canvas-edge">
      <div className="max-w-sm space-y-3">
        <div className="text-base font-medium text-fw-text-strong">{t('workbench.tabError.title')}</div>
        <div className="flex items-center justify-center gap-2">
          <button
            type="button"
            aria-label={t('workbench.tabError.retry')}
            onClick={onRetry}
            className="rounded-lg border border-fw-border bg-fw-surface px-3 py-1.5 font-medium text-fw-text transition hover:bg-fw-hover hover:text-fw-text-strong focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fw-accent"
          >
            {t('common.retry')}
          </button>
          {onClose && (
            <button
              type="button"
              aria-label={t('workbench.closeTab')}
              onClick={onClose}
              className="rounded-lg border border-fw-border bg-fw-surface px-3 py-1.5 font-medium text-fw-text transition hover:bg-fw-hover hover:text-fw-text-strong focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fw-accent"
            >
              {t('common.close')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
