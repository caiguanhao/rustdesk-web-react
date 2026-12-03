/**
 * Controllable RustDeskViewerRuntime for module unit tests.
 */
import { vi } from 'vitest';
import type { RustDeskViewerRuntime, RustDeskViewerRuntimeState } from '../../src/react/modules/types';
import type { RustDeskSession } from '../../src/session/RustDeskSession';
import type { PeerInfo } from '../../src/session/peer-info';
import type { RustDeskStatus } from '../../src/session/state';

export interface FakeViewerRuntimeOptions {
  session?: RustDeskSession | null;
  status?: RustDeskStatus;
  peerInfo?: PeerInfo;
  canvas?: HTMLCanvasElement | null;
  hasFrame?: boolean;
  targetId?: string;
}

export interface FakeViewerRuntime {
  runtime: RustDeskViewerRuntime;
  notify: ReturnType<typeof vi.fn>;
  reportError: ReturnType<typeof vi.fn>;
  download: ReturnType<typeof vi.fn>;
  setStatus(status: RustDeskStatus): void;
  setSession(session: RustDeskSession | null): void;
  setHasFrame(value: boolean): void;
}

export function createFakeViewerRuntime(
  options: FakeViewerRuntimeOptions = {},
): FakeViewerRuntime {
  let status = options.status ?? 'connected';
  let session = options.session ?? null;
  let peerInfo = options.peerInfo;
  let hasFrame = options.hasFrame ?? true;
  let state: RustDeskViewerRuntimeState = {
    session,
    status,
    statusEvent: { status } as RustDeskViewerRuntimeState['statusEvent'],
    peerInfo,
  };
  const listeners = new Set<(value: RustDeskViewerRuntimeState) => void>();

  const notify = vi.fn();
  const reportError = vi.fn();
  const download = vi.fn();

  const runtime: RustDeskViewerRuntime = {
    getSession: () => state.session,
    getStatus: () => state.status,
    getStatusEvent: () => state.statusEvent,
    getPeerInfo: () => state.peerInfo,
    getCanvas: () => options.canvas ?? null,
    hasFrame: () => hasFrame,
    getTargetId: () => options.targetId ?? '123456789',
    notify,
    reportError,
    download,
    subscribe: (listener) => {
      listeners.add(listener);
      listener(state);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  const publish = (): void => {
    state = {
      session,
      status,
      statusEvent: { status } as RustDeskViewerRuntimeState['statusEvent'],
      peerInfo,
    };
    for (const listener of [...listeners]) listener(state);
  };

  return {
    runtime,
    notify,
    reportError,
    download,
    setStatus(value: RustDeskStatus): void {
      status = value;
      publish();
    },
    setSession(value: RustDeskSession | null): void {
      session = value;
      publish();
    },
    setHasFrame(value: boolean): void {
      hasFrame = value;
    },
  };
}
