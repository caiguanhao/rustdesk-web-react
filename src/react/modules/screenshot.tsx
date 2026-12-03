/**
 * Opt-in screenshot module (`rustdesk-web-react/modules/screenshot`).
 *
 * Protocol-first by default: asks the peer for a lossless PNG
 * (`ScreenshotRequest`, RustDesk >= 1.4.0) and falls back to the viewer canvas
 * when the peer is unsupported, times out, or errors. `controls` defaults to
 * false, so importing/registering the module does not add UI; hosts either
 * render their own button and call `getModuleApi('screenshot')`, or set
 * `controls: true` for the built-in toolbar button.
 */
import {
  useCallback,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import {
  captureCanvas,
  type CaptureImageFormat,
} from '../../media/capture.js';
import { captureFileName } from '../../media/download.js';
import { RustDeskError } from '../../session/errors.js';
import { DEFAULT_SCREENSHOT_TIMEOUT_MS } from '../../session/screenshot.js';
import type {
  CaptureResult,
  CaptureSource,
  RustDeskViewerModule,
  RustDeskViewerModuleProps,
  RustDeskViewerRuntime,
} from './types.js';

export const SCREENSHOT_MODULE_ID = 'screenshot';

export type ScreenshotMode = 'auto' | 'canvas' | 'protocol';

export interface ScreenshotModuleLabels {
  button: string;
}

export interface ScreenshotModuleOptions {
  /** Add the built-in toolbar button. Default false (API only). */
  controls?: boolean;
  /** Default `auto`: protocol first, canvas fallback. */
  mode?: ScreenshotMode;
  /** Protocol response budget; default 5 s. */
  protocolTimeoutMs?: number;
  /** Canvas fallback image type; default `png`. */
  format?: CaptureImageFormat;
  /** 0..1 for `jpeg`/`webp` canvas captures. */
  quality?: number;
  /** Protocol display index; defaults to the session's current display. */
  display?: number;
  labels?: Partial<ScreenshotModuleLabels>;
  /** Used only by the `controls: true` built-in button; replaces download. */
  onCapture?: (result: CaptureResult) => void | Promise<void>;
}

export interface ScreenshotModuleApi {
  /** Capture and return the Blob without downloading or calling `onCapture`. */
  capture(): Promise<Blob>;
  /** Capture plus source/file-name metadata (used by the built-in button). */
  captureWithInfo(): Promise<CaptureResult>;
}

const DEFAULT_LABELS: ScreenshotModuleLabels = {
  button: 'Screenshot',
};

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

async function deliver(
  result: CaptureResult,
  options: ScreenshotModuleOptions,
  runtime: RustDeskViewerRuntime,
): Promise<void> {
  try {
    if (options.onCapture) {
      await options.onCapture(result);
      return;
    }
    runtime.download(result.blob, result.fileName);
  } catch (error) {
    runtime.reportError(error);
  }
}

export function createScreenshotModule(
  options: ScreenshotModuleOptions = {},
): RustDeskViewerModule<ScreenshotModuleApi> {
  const labels: ScreenshotModuleLabels = {
    ...DEFAULT_LABELS,
    ...options.labels,
  };

  const setup = (
    runtime: RustDeskViewerRuntime,
  ): { api: ScreenshotModuleApi; dispose: () => void } => {
    let disposed = false;

    const captureWithInfo = async (): Promise<CaptureResult> => {
      if (disposed) {
        throw new RustDeskError('invalid-state', 'The screenshot module was disposed');
      }
      const session = runtime.getSession();
      if (!session || runtime.getStatus() !== 'connected') {
        throw new RustDeskError(
          'invalid-state',
          'Connect to the remote device before taking a screenshot',
        );
      }

      const mode = options.mode ?? 'auto';
      let blob: Blob | undefined;
      let source: CaptureSource = 'canvas';
      let protocolError: unknown;

      if (mode !== 'canvas' && (mode === 'protocol' || session.screenshotSupported)) {
        try {
          blob = await session.takeScreenshot({
            display: options.display,
            timeoutMs: options.protocolTimeoutMs ?? DEFAULT_SCREENSHOT_TIMEOUT_MS,
          });
          source = 'protocol';
        } catch (error) {
          protocolError = error;
          if (mode === 'protocol') throw error;
        }
      }

      if (!blob) {
        if (runtime.getStatus() !== 'connected') {
          throw protocolError ?? new RustDeskError(
            'invalid-state',
            'The session disconnected before the screenshot completed',
          );
        }
        if (!runtime.hasFrame()) {
          throw protocolError ?? new RustDeskError(
            'capture-unavailable',
            'Wait for the first video frame before taking a canvas screenshot',
          );
        }
        const canvas = runtime.getCanvas();
        if (!canvas) {
          throw protocolError ?? new RustDeskError(
            'capture-unavailable',
            'The viewer canvas is not available',
          );
        }
        blob = await captureCanvas(canvas, {
          format: options.format,
          quality: options.quality,
        });
        source = 'canvas';
      }

      if (disposed) {
        throw new RustDeskError('aborted', 'The screenshot module was disposed');
      }
      const mimeType = blob.type || 'image/png';
      const targetId = runtime.getTargetId();
      return {
        blob,
        source,
        mimeType,
        targetId,
        capturedAt: Date.now(),
        fileName: captureFileName({ kind: 'screenshot', targetId, mimeType }),
      };
    };

    const api: ScreenshotModuleApi = {
      capture: async () => (await captureWithInfo()).blob,
      captureWithInfo,
    };
    return {
      api,
      dispose: () => {
        disposed = true;
      },
    };
  };

  function ScreenshotToolbarActive(
    props: RustDeskViewerModuleProps<ScreenshotModuleApi> & {
      api: ScreenshotModuleApi;
    },
  ): ReactNode {
    const [busy, setBusy] = useState(false);
    const { api, runtime, status } = props;
    const run = useCallback(async (): Promise<void> => {
      if (busy) return;
      setBusy(true);
      try {
        const result = await api.captureWithInfo();
        await deliver(result, options, runtime);
      } catch (error) {
        if (!(error instanceof RustDeskError && error.code === 'aborted')) {
          runtime.reportError(error);
        }
      } finally {
        setBusy(false);
      }
    }, [api, busy, runtime]);

    return (
      <button
        type="button"
        style={{ ...BUTTON_STYLE, opacity: status === 'connected' && !busy ? 1 : 0.5 }}
        disabled={status !== 'connected' || busy}
        aria-busy={busy}
        data-rustdesk-capture="screenshot"
        onClick={() => {
          void run();
        }}
      >
        {labels.button}
      </button>
    );
  }

  function ScreenshotToolbar(
    props: RustDeskViewerModuleProps<ScreenshotModuleApi>,
  ): ReactNode {
    const { api } = props;
    if (!api) {
      return (
        <button
          type="button"
          style={{ ...BUTTON_STYLE, opacity: 0.5 }}
          disabled
          data-rustdesk-capture="screenshot"
        >
          {labels.button}
        </button>
      );
    }
    return <ScreenshotToolbarActive {...props} api={api} />;
  }

  return {
    id: SCREENSHOT_MODULE_ID,
    setup,
    ...(options.controls ? { Toolbar: ScreenshotToolbar } : {}),
  };
}
