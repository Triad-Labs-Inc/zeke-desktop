import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  readonly children?: ReactNode;
  /** Told of every render error caught, after React has logged it. */
  readonly onError: (error: Error) => void;
  /** What shows instead of the children, with a way to try them again. */
  readonly fallback: (error: Error, retry: () => void) => ReactNode;
}

interface State {
  readonly error: Error | null;
}

/**
 * Catches a render error below it, reports it, and shows `fallback` instead
 * of unmounting the whole app. Plain React, so Vitest renders it; the app's
 * boundary (`app/_layout.tsx`) gives it the recovery screen.
 */
export class ReportingErrorBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error("Unexpected error") };
  }

  override componentDidCatch(error: unknown, _info: ErrorInfo) {
    // React's component stack names only components; the error is enough to group it.
    try {
      this.props.onError(error instanceof Error ? error : new Error("Unexpected error"));
    } catch {
      // Reporting never breaks the recovery screen.
    }
  }

  override render() {
    if (this.state.error !== null) {
      return this.props.fallback(this.state.error, () => this.setState({ error: null }));
    }
    return this.props.children;
  }
}
