import { Component, type ErrorInfo, type ReactNode } from "react";
import { analyticsException } from "../lib/analyticsClient.ts";
import { OnboardingCard, OnboardingLayout, OnboardingTitle } from "./onboarding-layout.tsx";
import { Button } from "./ui/button.tsx";

interface AppErrorBoundaryProps {
  children: ReactNode;
  /** Hears each error caught; the app sends it to error tracking (scrubbed there). */
  onError?: (error: unknown) => void;
  /** Whether the error's own text shows: in development only, never in the installed app. */
  showDetails?: boolean;
  /** Reloads the window; tests pass their own. */
  reload?: () => void;
}

interface AppErrorBoundaryState {
  readonly error: unknown;
  readonly failed: boolean;
}

const titleId = "app-error-title";

/**
 * The window's last line: a render that throws shows a calm card instead
 * of a blank window, with "Try again" (renders the app afresh) and
 * "Reload window". Messages, drafts and documents live in the main
 * process and on the server, so neither loses anything. The error goes to
 * error tracking; its text shows only in development, since it can hold
 * what was on screen.
 */
export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  override state: AppErrorBoundaryState = { error: undefined, failed: false };

  static getDerivedStateFromError(error: unknown): AppErrorBoundaryState {
    return { error, failed: true };
  }

  override componentDidCatch(error: unknown, _info: ErrorInfo) {
    (this.props.onError ?? analyticsException)(error);
  }

  private readonly tryAgain = () => {
    this.setState({ error: undefined, failed: false });
  };

  private readonly reload = () => {
    (this.props.reload ?? (() => window.location.reload()))();
  };

  override render() {
    if (!this.state.failed) {
      return this.props.children;
    }
    const showDetails = this.props.showDetails ?? import.meta.env.DEV;
    const error = this.state.error;
    return (
      <OnboardingLayout>
        <OnboardingCard labelledBy={titleId}>
          <div className="flex flex-col gap-1.5">
            <OnboardingTitle id={titleId}>Something went wrong</OnboardingTitle>
            <p className="text-muted-foreground">
              Zeke could not show this window. Your messages and documents are safe.
            </p>
          </div>
          {showDetails ? (
            <pre className="max-h-40 overflow-auto rounded-md bg-muted p-3 text-xs/4 whitespace-pre-wrap">
              {error instanceof Error ? (error.stack ?? error.message) : String(error)}
            </pre>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" onClick={this.reload}>
              Reload window
            </Button>
            <Button onClick={this.tryAgain}>Try again</Button>
          </div>
        </OnboardingCard>
      </OnboardingLayout>
    );
  }
}
