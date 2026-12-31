import { Component, type ReactNode } from 'react'

interface Props { revision: unknown; before: () => void; after: () => void; children: ReactNode }

/** Runs `before` with the layout still in place and `after` with the new one, before paint, around a commit that changes `revision`. */
export default class ResizeCommit extends Component<Props> {
  getSnapshotBeforeUpdate(previous: Readonly<Props>) {
    const changed = previous.revision !== this.props.revision
    if (changed) this.props.before()
    return changed
  }
  componentDidUpdate(_previous: Readonly<Props>, _state: unknown, changed: boolean) {
    if (changed) this.props.after()
  }
  render() { return this.props.children }
}
