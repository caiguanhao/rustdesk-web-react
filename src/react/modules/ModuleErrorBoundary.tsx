/**
 * Isolates a third-party module's render errors so one broken toolbar/overlay
 * cannot take down the remote session. Setup errors are caught by the viewer's
 * module registry; this boundary covers React render/lifecycle failures.
 */
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { RustDeskError } from '../../session/errors.js';
import type { RustDeskViewerRuntime } from './types.js';

interface ModuleErrorBoundaryProps {
  moduleId: string;
  runtime: RustDeskViewerRuntime;
  children: ReactNode;
}

interface ModuleErrorBoundaryState {
  failed: boolean;
}

export class ModuleErrorBoundary extends Component<
  ModuleErrorBoundaryProps,
  ModuleErrorBoundaryState
> {
  override state: ModuleErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): ModuleErrorBoundaryState {
    return { failed: true };
  }

  override componentDidCatch(error: Error, _info: ErrorInfo): void {
    const value =
      error instanceof RustDeskError
        ? error
        : new RustDeskError(
            'module-error',
            `Module "${this.props.moduleId}" failed to render`,
            { cause: error },
          );
    try {
      this.props.runtime.reportError(value);
    } catch {
      // The boundary itself must never throw.
    }
  }

  override render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}
