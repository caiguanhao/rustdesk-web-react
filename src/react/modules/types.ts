/**
 * Public extension contract for `<RustDeskViewer modules={...}>`.
 *
 * A module is a per-viewer instance: `setup(runtime)` runs in an effect and
 * returns an imperative API plus an optional dispose function. Modules may
 * also contribute inline-styled React components to the viewer toolbar and
 * overlay slots. The built-in screenshot/recording modules default to no UI
 * (`controls: false`), letting hosts render their own buttons and call the API.
 */
import type { ComponentType } from 'react';
import type { PeerInfo } from '../../session/peer-info.js';
import type { RustDeskSession } from '../../session/RustDeskSession.js';
import type {
  RustDeskStatus,
  RustDeskStatusEvent,
} from '../../session/state.js';

export interface RustDeskViewerRuntimeState {
  session: RustDeskSession | null;
  status: RustDeskStatus;
  statusEvent: RustDeskStatusEvent;
  peerInfo?: PeerInfo;
}

/**
 * Stable per-viewer facade handed to module setup. Getters always reflect the
 * current session/status; `subscribe` fires immediately with the current state
 * and then on session/status/peerInfo changes.
 */
export interface RustDeskViewerRuntime {
  getSession(): RustDeskSession | null;
  getStatus(): RustDeskStatus;
  getStatusEvent(): RustDeskStatusEvent;
  getPeerInfo(): PeerInfo | undefined;
  getCanvas(): HTMLCanvasElement | null;
  /** True once the renderer has drawn at least one frame. */
  hasFrame(): boolean;
  /** Viewer config `id`, used in generated file names. */
  getTargetId(): string;
  notify(message: string): void;
  /** Forwards to `onError` and shows a notice; wraps unknown errors. */
  reportError(error: unknown): void;
  download(blob: Blob, fileName: string): void;
  subscribe(listener: (state: RustDeskViewerRuntimeState) => void): () => void;
}

export interface RustDeskViewerModuleProps<TApi = unknown> {
  /** API returned by `setup()`; undefined on the server/first client render. */
  api?: TApi;
  runtime: RustDeskViewerRuntime;
  session: RustDeskSession | null;
  status: RustDeskStatus;
  peerInfo?: PeerInfo;
}

export interface RustDeskViewerModuleSetupResult<TApi = unknown> {
  api?: TApi;
  dispose?(): void;
}

export interface RustDeskViewerModule<TApi = unknown> {
  /** Unique among the viewer's modules; duplicates use the first descriptor. */
  readonly id: string;
  setup?(
    runtime: RustDeskViewerRuntime,
  ): RustDeskViewerModuleSetupResult<TApi> | void;
  /** Rendered inside the built-in toolbar (when `showToolbar` is true). */
  Toolbar?: ComponentType<RustDeskViewerModuleProps<TApi>>;
  /** Rendered inside the viewer root, regardless of `showToolbar`. */
  Overlay?: ComponentType<RustDeskViewerModuleProps<TApi>>;
}

export type CaptureSource = 'protocol' | 'canvas' | 'recording';

export interface CaptureInfo {
  /** Suggested download/file name. */
  fileName: string;
  mimeType: string;
  source: CaptureSource;
  targetId: string;
  /** Epoch milliseconds. */
  capturedAt: number;
}

export interface CaptureResult extends CaptureInfo {
  blob: Blob;
}
