import { Component } from 'react'
import type { ReactNode } from 'react'
import { messageOf } from '../shared/message.ts'
import css from './sim.module.css'

interface BoundaryProps {
  readonly children: ReactNode
  readonly label: string
  readonly retryLabel: string
}

interface BoundaryState {
  readonly error: string | undefined
}

/**
 * The host slot boundary unmounts the whole main view on a render error. Keep a
 * source-pane failure (for example a Client/Host API mismatch) inside the pane.
 */
export class PanelErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { error: undefined }

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { error: messageOf(error) }
  }

  override render(): ReactNode {
    const { error } = this.state
    if (error !== undefined) {
      return (
        <p className={css.error} role="alert">
          <span>{this.props.label}: {error}</span>{' '}
          <button type="button" onClick={() => { this.setState({ error: undefined }) }}>{this.props.retryLabel}</button>
        </p>
      )
    }
    return this.props.children
  }
}
