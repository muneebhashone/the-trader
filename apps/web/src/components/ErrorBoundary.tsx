import { Component, type ReactNode } from 'react';

export class ErrorBoundary extends Component<{ children: ReactNode; label?: string }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error) {
    console.error(`[${this.props.label ?? 'panel'}]`, error);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="p-3 text-[12px]">
        <div className="down mb-1 font-semibold">{this.props.label ?? 'This panel'} hit an error</div>
        <div className="muted mb-2 break-all">{this.state.error.message}</div>
        <button className="btn" onClick={() => this.setState({ error: null })}>
          Retry
        </button>
      </div>
    );
  }
}
