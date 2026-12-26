import React from 'react';

interface ErrorBoundaryProps {
  children: React.ReactNode;
  compact?: boolean;
  fallbackLabel?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

/**
 * React Error Boundary isolating rendering failures inside individual timeline rows,
 * markdown blocks, preview panels, or root shell so the app NEVER white-screens.
 */
export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error ?? 'Render error'),
    };
  }

  componentDidCatch(error: unknown): void {
    // Kept localized to boundary state without crashing parent tree
    console.error('[Lite Agent ErrorBoundary]', error);
  }

  private handleReset = () => {
    this.setState({ hasError: false, message: '' });
  };

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    if (this.props.compact) {
      return (
        <div className="error-boundary-inline" role="alert">
          <span>{this.props.fallbackLabel ?? '该步骤内容渲染异常'}</span>
          <button type="button" className="btn-outline" style={{ height: 24, fontSize: 11.5 }} onClick={this.handleReset}>
            重试
          </button>
        </div>
      );
    }

    return (
      <div className="error-boundary-full" role="alert">
        <div style={{ fontWeight: 600, fontSize: 15 }}>界面局部渲染异常</div>
        <div className="muted-note" style={{ maxWidth: 420, textAlign: 'center' }}>
          {this.state.message}
        </div>
        <button type="button" className="btn-pill-primary" onClick={this.handleReset}>
          恢复界面
        </button>
      </div>
    );
  }
}
