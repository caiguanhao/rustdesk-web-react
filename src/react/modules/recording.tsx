/**
 * Opt-in canvas recording module (`rustdesk-web-react/modules/recording`).
 *
 * Video-only `canvas.captureStream()` + `MediaRecorder`. `controls` defaults
 * to false: registering the module only exposes an imperative API, so hosts
 * can render their own start/stop buttons and upload the returned Blob.
 * `controls: true` adds the built-in toolbar toggle and REC badge.
 */
import {
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { CanvasRecorder } from '../../media/capture.js';
import { captureFileName } from '../../media/download.js';
import { RustDeskError } from '../../session/errors.js';
import type {
  CaptureResult,
  RustDeskViewerModule,
  RustDeskViewerModuleProps,
  RustDeskViewerRuntime,
} from './types.js';

export const RECORDING_MODULE_ID = 'recording';

export type RecordingStatus = 'idle' | 'recording' | 'stopping';

export interface RecordingSnapshot {
  readonly status: RecordingStatus;
  readonly startedAt?: number;
  readonly mimeType?: string;
}

export interface RecordingModuleLabels {
  start: string;
  stop: string;
  badge: string;
}

export interface RecordingResult extends CaptureResult {
  startedAt: number;
  durationMs: number;
}

export interface RecordingModuleOptions {
  /** Add the built-in toolbar toggle and REC badge. Default false (API only). */
  controls?: boolean;
  mimeType?: string;
  videoBitsPerSecond?: number;
  frameRate?: number;
  timesliceMs?: number;
  stopTimeoutMs?: number;
  labels?: Partial<RecordingModuleLabels>;
  /**
   * Built-in-button stop and disconnect auto-stop delivery. Replaces download.
   * External `stop()` does not call this; the caller owns the returned Blob.
   */
  onComplete?: (result: RecordingResult) => void | Promise<void>;
}

export interface RecordingModuleApi {
  start(): void;
  /** Stop and return the video without downloading/calling `onComplete`. */
  stop(): Promise<Blob | null>;
  isRecording(): boolean;
  getSnapshot(): RecordingSnapshot;
  subscribe(listener: (snapshot: RecordingSnapshot) => void): () => void;
}

interface InternalRecordingApi extends RecordingModuleApi {
  /** Built-in UI / disconnect path: stop and deliver exactly once. */
  finish(): Promise<Blob | null>;
}

const DEFAULT_LABELS: RecordingModuleLabels = {
  start: 'Record',
  stop: 'Stop recording',
  badge: 'REC',
};

const IDLE_SNAPSHOT: RecordingSnapshot = { status: 'idle' };

const BUTTON_STYLE: CSSProperties = {
  padding: '4px 8px',
  border: '1px solid rgba(255, 255, 255, 0.3)',
  borderRadius: 4,
  background: 'rgba(255, 255, 255, 0.12)',
  color: '#fff',
  font: 'inherit',
  fontSize: 12,
  cursor: 'pointer',
};

const BADGE_STYLE: CSSProperties = {
  position: 'absolute',
  top: 8,
  right: 8,
  zIndex: 3,
  padding: '2px 8px',
  borderRadius: 4,
  background: 'rgba(0, 0, 0, 0.65)',
  color: '#fff',
  fontSize: 12,
  fontVariantNumeric: 'tabular-nums',
  pointerEvents: 'none',
};

function snapshotsEqual(a: RecordingSnapshot, b: RecordingSnapshot): boolean {
  return (
    a.status === b.status &&
    a.startedAt === b.startedAt &&
    a.mimeType === b.mimeType
  );
}

function formatDuration(milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value: number): string => String(value).padStart(2, '0');
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}

/**
 * Per-setup recording state. Deliberately created inside `setup()` so a
 * module descriptor can be reused by multiple viewers without sharing a
 * MediaRecorder.
 */
class RecordingController {
  private readonly runtime: RustDeskViewerRuntime;
  private readonly options: RecordingModuleOptions;
  private readonly listeners = new Set<(snapshot: RecordingSnapshot) => void>();
  private readonly reported = new WeakSet<object>();
  private readonly unsubscribeRuntime: () => void;
  private recorder: CanvasRecorder | null = null;
  private startedAt = 0;
  private targetId = '';
  private stopPromise: Promise<Blob | null> | null = null;
  private finishPromise: Promise<Blob | null> | null = null;
  private delivered = false;
  private disposed = false;
  private snapshot: RecordingSnapshot = IDLE_SNAPSHOT;

  constructor(runtime: RustDeskViewerRuntime, options: RecordingModuleOptions) {
    this.runtime = runtime;
    this.options = options;
    // Auto-stop works even when the toolbar/overlay are not mounted and stops
    // the recorder promptly if the session drops.
    this.unsubscribeRuntime = runtime.subscribe((state) => {
      if (state.status === 'connected') return;
      if (this.recorder || this.stopPromise) {
        void this.finish();
      }
    });
  }

  start(): void {
    if (this.disposed) {
      throw new RustDeskError('aborted', 'The recording module was disposed');
    }
    if (this.recorder || this.stopPromise) {
      throw new RustDeskError('invalid-state', 'Recording is already active');
    }
    if (this.runtime.getStatus() !== 'connected') {
      throw new RustDeskError(
        'invalid-state',
        'Connect to the remote device before recording',
      );
    }
    if (!this.runtime.hasFrame()) {
      throw new RustDeskError(
        'capture-unavailable',
        'Wait for the first video frame before recording',
      );
    }
    const canvas = this.runtime.getCanvas();
    if (!canvas) {
      throw new RustDeskError(
        'capture-unavailable',
        'The viewer canvas is not available',
      );
    }

    const recorder = new CanvasRecorder(canvas, {
      mimeType: this.options.mimeType,
      videoBitsPerSecond: this.options.videoBitsPerSecond,
      frameRate: this.options.frameRate,
      timesliceMs: this.options.timesliceMs,
      stopTimeoutMs: this.options.stopTimeoutMs,
      onError: (error) => {
        this.reportError(error);
        if (this.recorder && !this.recorder.recording && !this.stopPromise) {
          this.recorder = null;
          this.startedAt = 0;
          this.setSnapshot(IDLE_SNAPSHOT);
        }
      },
    });
    recorder.start();
    this.recorder = recorder;
    this.startedAt = Date.now();
    this.targetId = this.runtime.getTargetId();
    this.delivered = false;
    this.setSnapshot({
      status: 'recording',
      startedAt: this.startedAt,
      mimeType: recorder.mimeType,
    });
  }

  stop(): Promise<Blob | null> {
    if (this.disposed) {
      return Promise.reject(new RustDeskError('aborted', 'The recording module was disposed'));
    }
    if (this.stopPromise) return this.stopPromise;
    const recorder = this.recorder;
    if (!recorder) return Promise.resolve(null);

    this.setSnapshot({
      status: 'stopping',
      startedAt: this.startedAt,
      mimeType: recorder.mimeType,
    });
    this.stopPromise = (async () => {
      try {
        return await recorder.stop();
      } finally {
        this.recorder = null;
        this.startedAt = 0;
        this.stopPromise = null;
        if (!this.disposed) this.setSnapshot(IDLE_SNAPSHOT);
      }
    })();
    return this.stopPromise;
  }

  /** Stop and deliver exactly once (built-in button or disconnect auto-stop). */
  finish(): Promise<Blob | null> {
    if (this.delivered) return Promise.resolve(null);
    if (this.finishPromise) return this.finishPromise;
    this.finishPromise = (async () => {
      const startedAt = this.startedAt || Date.now();
      const targetId = this.targetId || this.runtime.getTargetId();
      const fallbackMime = this.recorder?.mimeType || 'video/webm';
      let blob: Blob | null;
      try {
        blob = await this.stop();
      } catch (error) {
        this.reportError(error);
        return null;
      }
      if (!blob || this.delivered || this.disposed) return null;
      this.delivered = true;
      const capturedAt = Date.now();
      const mimeType = blob.type || fallbackMime;
      const result: RecordingResult = {
        blob,
        mimeType,
        source: 'recording',
        targetId,
        capturedAt,
        startedAt,
        durationMs: Math.max(0, capturedAt - startedAt),
        fileName: captureFileName({ kind: 'recording', targetId, mimeType }),
      };
      try {
        if (this.options.onComplete) {
          await this.options.onComplete(result);
        } else if (this.options.controls) {
          this.runtime.download(blob, result.fileName);
        }
      } catch (error) {
        this.reportError(error);
      }
      return blob;
    })().finally(() => {
      this.finishPromise = null;
    });
    return this.finishPromise;
  }

  isRecording(): boolean {
    return this.recorder?.recording === true;
  }

  getSnapshot(): RecordingSnapshot {
    return this.snapshot;
  }

  subscribe(listener: (snapshot: RecordingSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeRuntime();
    const pending = this.stopPromise;
    if (pending) void pending.catch(() => undefined);
    this.recorder?.dispose();
    this.recorder = null;
    this.stopPromise = null;
    this.finishPromise = null;
    this.startedAt = 0;
    this.delivered = true;
    this.snapshot = IDLE_SNAPSHOT;
    this.listeners.clear();
  }

  private setSnapshot(next: RecordingSnapshot): void {
    if (snapshotsEqual(this.snapshot, next)) return;
    this.snapshot = next;
    for (const listener of [...this.listeners]) {
      try {
        listener(next);
      } catch {
        // UI listeners must not break recording.
      }
    }
  }

  private reportError(error: unknown): void {
    if (this.disposed) return;
    if (typeof error === 'object' && error !== null) {
      if (this.reported.has(error)) return;
      this.reported.add(error);
    }
    this.runtime.reportError(error);
  }
}

export function createRecordingModule(
  options: RecordingModuleOptions = {},
): RustDeskViewerModule<RecordingModuleApi> {
  const labels: RecordingModuleLabels = {
    ...DEFAULT_LABELS,
    ...options.labels,
  };

  const setup = (
    runtime: RustDeskViewerRuntime,
  ): { api: InternalRecordingApi; dispose: () => void } => {
    const controller = new RecordingController(runtime, options);
    const api: InternalRecordingApi = {
      start: () => controller.start(),
      stop: () => controller.stop(),
      finish: () => controller.finish(),
      isRecording: () => controller.isRecording(),
      getSnapshot: () => controller.getSnapshot(),
      subscribe: (listener) => controller.subscribe(listener),
    };
    return {
      api,
      dispose: () => controller.dispose(),
    };
  };

  function RecordingToolbarActive(
    props: RustDeskViewerModuleProps<RecordingModuleApi> & {
      api: InternalRecordingApi;
    },
  ): ReactNode {
    const { api, runtime, status } = props;
    const snapshot = useSyncExternalStore(
      api.subscribe,
      api.getSnapshot,
      api.getSnapshot,
    );
    const recording = snapshot.status === 'recording';
    const stopping = snapshot.status === 'stopping';
    const disabled = stopping || (!recording && status !== 'connected');

    const toggle = useCallback((): void => {
      if (recording) {
        void api.finish();
        return;
      }
      try {
        api.start();
      } catch (error) {
        runtime.reportError(error);
      }
    }, [api, recording, runtime]);

    return (
      <button
        type="button"
        style={{
          ...BUTTON_STYLE,
          borderColor: recording ? 'rgba(255, 90, 90, 0.9)' : undefined,
          opacity: disabled ? 0.5 : 1,
        }}
        disabled={disabled}
        aria-pressed={recording}
        data-rustdesk-capture="recording"
        onClick={toggle}
      >
        {recording || stopping ? labels.stop : labels.start}
      </button>
    );
  }

  function RecordingToolbar(
    props: RustDeskViewerModuleProps<RecordingModuleApi>,
  ): ReactNode {
    const { api } = props;
    if (!api) {
      return (
        <button
          type="button"
          style={{ ...BUTTON_STYLE, opacity: 0.5 }}
          disabled
          data-rustdesk-capture="recording"
        >
          {labels.start}
        </button>
      );
    }
    return <RecordingToolbarActive {...props} api={api as InternalRecordingApi} />;
  }

  function RecordingOverlayActive(
    props: RustDeskViewerModuleProps<RecordingModuleApi> & {
      api: InternalRecordingApi;
    },
  ): ReactNode {
    const { api } = props;
    const snapshot = useSyncExternalStore(
      api.subscribe,
      api.getSnapshot,
      api.getSnapshot,
    );
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
      if (snapshot.status !== 'recording') return;
      setNow(Date.now());
      const timer = setInterval(() => setNow(Date.now()), 1_000);
      return () => clearInterval(timer);
    }, [snapshot.status, snapshot.startedAt]);

    if (snapshot.status === 'idle') return null;
    const elapsed =
      snapshot.status === 'recording' && snapshot.startedAt
        ? Math.max(0, now - snapshot.startedAt)
        : 0;
    return (
      <span
        style={BADGE_STYLE}
        role="status"
        data-rustdesk-recording-badge=""
      >
        ● {labels.badge} {formatDuration(elapsed)}
      </span>
    );
  }

  function RecordingOverlay(
    props: RustDeskViewerModuleProps<RecordingModuleApi>,
  ): ReactNode {
    const { api } = props;
    if (!api) return null;
    return <RecordingOverlayActive {...props} api={api as InternalRecordingApi} />;
  }

  return {
    id: RECORDING_MODULE_ID,
    setup,
    ...(options.controls
      ? { Toolbar: RecordingToolbar, Overlay: RecordingOverlay }
      : {}),
  };
}
