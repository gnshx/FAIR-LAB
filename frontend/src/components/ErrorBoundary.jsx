import React from 'react';

export class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null, errorInfo: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    console.error('[FairLab ErrorBoundary caught error]:', error, errorInfo);
    this.setState({ errorInfo });
  }

  handleReset = () => {
    this.setState({ hasError: false, error: null, errorInfo: null });
    if (this.props.onReset) {
      this.props.onReset();
    } else if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  handleGoDashboard = () => {
    this.setState({ hasError: false, error: null, errorInfo: null });
    if (typeof window !== 'undefined') {
      window.location.href = '/dashboard';
    }
  };

  render() {
    if (this.state.hasError) {
      const fallbackTitle = this.props.fallbackTitle || 'An unexpected error occurred in this view';
      return (
        <div className="w-full max-w-2xl mx-auto my-8 p-6 sm:p-8 rounded-2xl bg-white border border-line shadow-sm text-center">
          <div className="w-14 h-14 mx-auto mb-4 rounded-2xl bg-bad-soft text-bad flex items-center justify-center">
            <span className="material-symbols-outlined text-[32px]">warning</span>
          </div>

          <h2 className="text-lg font-bold text-ink tracking-tight">
            {fallbackTitle}
          </h2>

          <p className="text-xs text-ink-3 mt-1.5 max-w-md mx-auto">
            FairLab caught a component render issue. The application shell and other views remain fully operational.
          </p>

          {this.state.error?.message && (
            <div className="mt-4 p-3 rounded-xl bg-sunk border border-line text-left max-w-lg mx-auto">
              <div className="text-[12px] font-mono font-semibold text-bad break-words">
                {this.state.error.name}: {this.state.error.message}
              </div>
            </div>
          )}

          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={this.handleReset}
              className="px-4 py-2 rounded-xl bg-accent hover:bg-accent-strong text-white text-xs font-semibold shadow-sm transition-colors flex items-center gap-1.5"
            >
              <span className="material-symbols-outlined text-[16px]">refresh</span>
              <span>Reload View</span>
            </button>

            <button
              type="button"
              onClick={this.handleGoDashboard}
              className="px-4 py-2 rounded-xl bg-sunk hover:bg-line text-ink-2 text-xs font-semibold transition-colors flex items-center gap-1.5"
            >
              <span className="material-symbols-outlined text-[16px]">home</span>
              <span>Return to Dashboard</span>
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

export default ErrorBoundary;
