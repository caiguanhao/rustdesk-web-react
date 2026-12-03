/**
 * Deterministic MediaRecorder/canvas.captureStream doubles for jsdom unit
 * tests. Each install creates a fresh class and records all instances.
 */
import { vi } from 'vitest';

export class FakeMediaTrack {
  stopped = false;

  stop(): void {
    this.stopped = true;
  }
}

export class FakeMediaStream {
  readonly tracks = [new FakeMediaTrack()];

  getTracks(): FakeMediaTrack[] {
    return this.tracks;
  }
}

export interface FakeMediaRecorderInstallOptions {
  /** MIME types isTypeSupported should accept. Default: webm vp9. */
  supportedTypes?: string[];
  /** Emit a final dataavailable + stop event from stop(). Default true. */
  emitOnStop?: boolean;
}

export interface FakeMediaRecorderInstallation {
  instances: FakeMediaRecorder[];
  captureStream: ReturnType<typeof vi.fn>;
  setSupportedTypes(types: string[]): void;
  restore(): void;
}

export class FakeMediaRecorder {
  static supportedTypes = new Set<string>();
  static emitOnStop = true;

  static isTypeSupported(type: string): boolean {
    return FakeMediaRecorder.supportedTypes.has(type);
  }

  readonly stream: FakeMediaStream;
  readonly options: MediaRecorderOptions;
  mimeType: string;
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  timeslice?: number;
  ondataavailable: ((event: BlobEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onstop: (() => void) | null = null;

  constructor(stream: FakeMediaStream, options: MediaRecorderOptions = {}) {
    this.stream = stream;
    this.options = options;
    this.mimeType = options.mimeType ?? 'video/webm';
  }

  start(timeslice?: number): void {
    if (this.state !== 'inactive') throw new Error('already started');
    this.timeslice = timeslice;
    this.state = 'recording';
  }

  stop(): void {
    if (this.state === 'inactive') throw new Error('already inactive');
    this.state = 'inactive';
    if (FakeMediaRecorder.emitOnStop) {
      const data = new Blob(['chunk'], { type: this.mimeType });
      // Real MediaRecorder dispatches the final dataavailable/stop events
      // asynchronously; keep the same shape so concurrent stop() calls share
      // the pending promise.
      queueMicrotask(() => {
        this.ondataavailable?.({ data } as BlobEvent);
        this.onstop?.();
      });
    }
  }

  emitData(blob: Blob): void {
    this.ondataavailable?.({ data: blob } as BlobEvent);
  }

  fail(message = 'boom'): void {
    this.onerror?.({ error: new Error(message) } as unknown as Event);
  }
}

export function installFakeMediaRecorder(
  options: FakeMediaRecorderInstallOptions = {},
): FakeMediaRecorderInstallation {
  const instances: FakeMediaRecorder[] = [];
  FakeMediaRecorder.supportedTypes = new Set(
    options.supportedTypes ?? ['video/webm;codecs=vp9'],
  );
  FakeMediaRecorder.emitOnStop = options.emitOnStop ?? true;

  const Original = FakeMediaRecorder;
  class InstalledMediaRecorder extends Original {
    constructor(stream: FakeMediaStream, recorderOptions: MediaRecorderOptions = {}) {
      super(stream, recorderOptions);
      instances.push(this);
    }
  }

  const captureStream = vi.fn(() => new FakeMediaStream());
  const proto = HTMLCanvasElement.prototype as unknown as {
    captureStream?: unknown;
  };
  const originalCapture = Object.getOwnPropertyDescriptor(proto, 'captureStream');
  Object.defineProperty(proto, 'captureStream', {
    configurable: true,
    writable: true,
    value: captureStream,
  });

  const previousMediaRecorder = Object.getOwnPropertyDescriptor(
    globalThis,
    'MediaRecorder',
  );
  Object.defineProperty(globalThis, 'MediaRecorder', {
    configurable: true,
    writable: true,
    value: InstalledMediaRecorder,
  });

  return {
    instances,
    captureStream,
    setSupportedTypes(types: string[]): void {
      FakeMediaRecorder.supportedTypes = new Set(types);
    },
    restore(): void {
      if (originalCapture) {
        Object.defineProperty(proto, 'captureStream', originalCapture);
      } else {
        delete proto.captureStream;
      }
      if (previousMediaRecorder) {
        Object.defineProperty(globalThis, 'MediaRecorder', previousMediaRecorder);
      } else {
        delete (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
      }
      instances.length = 0;
    },
  };
}
