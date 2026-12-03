/**
 * Canvas capture helpers for the optional screenshot/recording modules.
 *
 * Screenshots use `canvas.toBlob()`; the viewer's yuv-canvas WebGL context is
 * created with `preserveDrawingBuffer: true`, and the software fallback is a
 * 2D canvas, so both paths are capturable. Recording uses
 * `canvas.captureStream()` + `MediaRecorder` (video only).
 *
 * This file is only imported by the `./capture` and `./modules/*` entry
 * points; the main viewer entry must not pull it in.
 */
import { RustDeskError } from '../session/errors.js';

export type CaptureImageFormat = 'png' | 'jpeg' | 'webp';

export interface CaptureCanvasOptions {
  /** Default `png`. */
  format?: CaptureImageFormat;
  /** 0..1 for `jpeg`/`webp`; ignored for PNG. */
  quality?: number;
}

/** Capture the current canvas pixels as a Blob. */
export function captureCanvas(
  canvas: HTMLCanvasElement,
  options: CaptureCanvasOptions = {},
): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    if (canvas.width <= 0 || canvas.height <= 0) {
      reject(
        new RustDeskError(
          'capture-unavailable',
          'The canvas has no video frame to capture',
        ),
      );
      return;
    }
    if (typeof canvas.toBlob !== 'function') {
      reject(
        new RustDeskError(
          'capture-unavailable',
          'This browser cannot export canvas pixels',
        ),
      );
      return;
    }
    const format = options.format ?? 'png';
    const mimeType = `image/${format}`;
    try {
      canvas.toBlob(
        (blob) => {
          if (blob) {
            resolve(blob);
          } else {
            reject(
              new RustDeskError(
                'capture-unavailable',
                'The browser returned an empty canvas image',
              ),
            );
          }
        },
        mimeType,
        options.quality,
      );
    } catch (cause) {
      reject(
        new RustDeskError('capture-unavailable', 'Failed to capture the canvas', {
          cause,
        }),
      );
    }
  });
}

export const DEFAULT_RECORDING_MIME_TYPES = [
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4',
] as const;

function mediaRecorderSupports(type: string): boolean {
  if (typeof MediaRecorder.isTypeSupported !== 'function') return true;
  try {
    return MediaRecorder.isTypeSupported(type);
  } catch {
    return false;
  }
}

/**
 * Pick a supported recording MIME type. A caller-provided preference is tried
 * first, then the WebM/MP4 fallbacks. `undefined` means let MediaRecorder
 * choose its default (some browsers expose no supported-type information).
 */
export function pickRecordingMimeType(preferred?: string): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  const candidates = preferred
    ? [preferred, ...DEFAULT_RECORDING_MIME_TYPES]
    : [...DEFAULT_RECORDING_MIME_TYPES];
  const seen = new Set<string>();
  for (const type of candidates) {
    if (seen.has(type)) continue;
    seen.add(type);
    if (mediaRecorderSupports(type)) return type;
  }
  return undefined;
}

export interface CanvasRecorderOptions {
  mimeType?: string;
  /** Default 6 Mbps; pass 0 to use the browser's default. */
  videoBitsPerSecond?: number;
  /** captureStream frame rate; default 30. */
  frameRate?: number;
  /** MediaRecorder timeslice; default 1000 ms. */
  timesliceMs?: number;
  /** stop() budget; default 5000 ms. */
  stopTimeoutMs?: number;
  /** Async recorder errors while no stop() is pending. */
  onError?: (error: RustDeskError) => void;
}

interface PendingStop {
  promise: Promise<Blob>;
  resolve: (blob: Blob) => void;
  reject: (error: RustDeskError) => void;
  timer?: ReturnType<typeof setTimeout>;
}

function stopStream(stream: MediaStream | undefined): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Tracks are best-effort cleanup.
    }
  }
}

/**
 * One-shot canvas video recorder. Create a new instance for each recording;
 * `dispose()` is idempotent and always releases the capture stream.
 */
export class CanvasRecorder {
  /** True when MediaRecorder + canvas.captureStream are available. */
  static isSupported(options: { mimeType?: string } = {}): boolean {
    if (typeof MediaRecorder === 'undefined') return false;
    if (
      typeof HTMLCanvasElement === 'undefined' ||
      typeof HTMLCanvasElement.prototype.captureStream !== 'function'
    ) {
      return false;
    }
    if (options.mimeType && !pickRecordingMimeType(options.mimeType)) {
      return false;
    }
    return true;
  }

  private readonly canvas: HTMLCanvasElement;
  private readonly options: CanvasRecorderOptions;
  private readonly frameRate: number;
  private readonly timesliceMs: number;
  private readonly stopTimeoutMs: number;
  private readonly videoBitsPerSecond: number;
  private stream?: MediaStream;
  private recorder?: MediaRecorder;
  private selectedMime?: string;
  private chunks: Blob[] = [];
  private pendingStop?: PendingStop;
  private stoppedError?: RustDeskError;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement, options: CanvasRecorderOptions = {}) {
    this.canvas = canvas;
    this.options = options;
    this.frameRate = options.frameRate ?? 30;
    this.timesliceMs = options.timesliceMs ?? 1_000;
    this.stopTimeoutMs = options.stopTimeoutMs ?? 5_000;
    this.videoBitsPerSecond = options.videoBitsPerSecond ?? 6_000_000;
  }

  /** Actual MIME type chosen by MediaRecorder (may be undefined pre-start). */
  get mimeType(): string | undefined {
    return this.recorder?.mimeType || this.selectedMime;
  }

  get recording(): boolean {
    return this.recorder?.state === 'recording';
  }

  start(): void {
    if (this.disposed) {
      throw new RustDeskError('aborted', 'The recorder was disposed');
    }
    if (this.recorder) {
      throw new RustDeskError('invalid-state', 'The recorder was already started');
    }
    if (this.canvas.width <= 0 || this.canvas.height <= 0) {
      throw new RustDeskError(
        'capture-unavailable',
        'The canvas has no video frame to record',
      );
    }
    if (!CanvasRecorder.isSupported({ mimeType: this.options.mimeType })) {
      throw new RustDeskError(
        'capture-unavailable',
        'Screen recording is not supported by this browser',
      );
    }
    if (!Number.isFinite(this.frameRate) || this.frameRate <= 0) {
      throw new RustDeskError('invalid-config', 'frameRate must be positive');
    }

    let stream: MediaStream;
    try {
      stream = this.canvas.captureStream(this.frameRate);
    } catch (cause) {
      throw new RustDeskError(
        'capture-unavailable',
        'Failed to capture the canvas stream',
        { cause },
      );
    }

    const mimeType = pickRecordingMimeType(this.options.mimeType);
    const recorderOptions: MediaRecorderOptions = {};
    if (mimeType) recorderOptions.mimeType = mimeType;
    if (this.videoBitsPerSecond > 0) {
      recorderOptions.videoBitsPerSecond = this.videoBitsPerSecond;
    }

    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, recorderOptions);
    } catch (cause) {
      stopStream(stream);
      throw new RustDeskError(
        'capture-unavailable',
        'Failed to create the MediaRecorder',
        { cause },
      );
    }

    this.stream = stream;
    this.recorder = recorder;
    this.selectedMime = recorder.mimeType || mimeType;
    this.stoppedError = undefined;
    this.chunks = [];

    recorder.ondataavailable = (event: BlobEvent): void => {
      if (event.data.size > 0) this.chunks.push(event.data);
    };
    recorder.onerror = (event: Event): void => {
      const cause = (event as { error?: unknown }).error;
      const error = new RustDeskError(
        'capture-unavailable',
        'Screen recording failed',
        { cause },
      );
      this.stoppedError = error;
      this.reportError(error);
      if (this.pendingStop) {
        this.finishStop(error);
        return;
      }
      stopStream(this.stream);
      try {
        recorder.stop();
      } catch {
        // Already inactive.
      }
    };
    recorder.onstop = (): void => this.finishStop();

    try {
      recorder.start(this.timesliceMs);
    } catch (cause) {
      this.cleanupRecorder();
      throw new RustDeskError(
        'capture-unavailable',
        'Failed to start the MediaRecorder',
        { cause },
      );
    }
  }

  /** Stop and resolve with the recorded video (video-only). */
  stop(): Promise<Blob> {
    if (this.disposed) {
      return Promise.reject(new RustDeskError('aborted', 'The recorder was disposed'));
    }
    if (!this.recorder) {
      return Promise.reject(
        new RustDeskError('invalid-state', 'The recorder was not started'),
      );
    }
    if (this.pendingStop) return this.pendingStop.promise;

    let resolve!: (blob: Blob) => void;
    let reject!: (error: RustDeskError) => void;
    const promise = new Promise<Blob>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const pending: PendingStop = { promise, resolve, reject };
    this.pendingStop = pending;

    if (this.recorder.state === 'inactive') {
      this.finishStop(this.stoppedError);
      return promise;
    }

    pending.timer = setTimeout(() => {
      this.finishStop(
        new RustDeskError(
          'timeout',
          `The recorder did not stop within ${this.stopTimeoutMs} ms`,
        ),
      );
    }, this.stopTimeoutMs);

    try {
      this.recorder.stop();
    } catch (cause) {
      this.finishStop(
        new RustDeskError('capture-unavailable', 'Failed to stop the recorder', {
          cause,
        }),
      );
    }
    return promise;
  }

  /** Stop and release everything; pending stop() promises reject `aborted`. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const pending = this.pendingStop;
    this.pendingStop = undefined;
    if (pending) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      pending.reject(new RustDeskError('aborted', 'The recorder was disposed'));
    }
    this.cleanupRecorder();
  }

  private finishStop(error?: RustDeskError): void {
    const pending = this.pendingStop;
    if (!pending) return;
    this.pendingStop = undefined;
    if (pending.timer !== undefined) clearTimeout(pending.timer);

    const chunks = this.chunks;
    this.chunks = [];
    const mimeType = this.mimeType ?? 'video/webm';
    this.cleanupRecorder();

    if (error) {
      pending.reject(error);
      return;
    }
    if (chunks.length === 0) {
      pending.reject(
        new RustDeskError(
          'capture-unavailable',
          'The recording contains no video data',
        ),
      );
      return;
    }
    pending.resolve(new Blob(chunks, { type: mimeType }));
  }

  private cleanupRecorder(): void {
    const recorder = this.recorder;
    const stream = this.stream;
    this.recorder = undefined;
    this.stream = undefined;
    this.selectedMime = undefined;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onerror = null;
      recorder.onstop = null;
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        // Already stopped/released.
      }
    }
    stopStream(stream);
  }

  private reportError(error: RustDeskError): void {
    try {
      this.options.onError?.(error);
    } catch {
      // Host callbacks must not break recording cleanup.
    }
  }
}
