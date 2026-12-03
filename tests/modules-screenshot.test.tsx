// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { fireEvent } from '@testing-library/dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createScreenshotModule,
  SCREENSHOT_MODULE_ID,
  type ScreenshotModuleApi,
} from '../src/react/modules/screenshot';
import type { RustDeskViewerModuleProps } from '../src/react/modules/types';
import { RustDeskError } from '../src/session/errors';
import type { RustDeskSession } from '../src/session/RustDeskSession';
import { createFakeViewerRuntime } from './mocks/fake-viewer-runtime';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeCanvas(): { canvas: HTMLCanvasElement; toBlob: ReturnType<typeof vi.fn> } {
  const canvas = document.createElement('canvas');
  canvas.width = 32;
  canvas.height = 18;
  const toBlob = vi.fn((callback: BlobCallback, type?: string) => {
    callback(new Blob(['canvas-bytes'], { type: type ?? 'image/png' }));
  });
  Object.defineProperty(canvas, 'toBlob', { configurable: true, value: toBlob });
  return { canvas, toBlob };
}

function makeSession(options: {
  supported?: boolean;
  takeScreenshot?: ReturnType<typeof vi.fn>;
} = {}): { session: RustDeskSession; takeScreenshot: ReturnType<typeof vi.fn> } {
  const takeScreenshot =
    options.takeScreenshot ??
    vi.fn(async () => new Blob(['protocol-bytes'], { type: 'image/png' }));
  const session = {
    screenshotSupported: options.supported ?? true,
    takeScreenshot,
  } as unknown as RustDeskSession;
  return { session, takeScreenshot };
}

function setupApi(
  options: Parameters<typeof createScreenshotModule>[0],
  runtimeOptions: Parameters<typeof createFakeViewerRuntime>[0] = {},
): {
  api: ScreenshotModuleApi;
  module: ReturnType<typeof createScreenshotModule>;
  fake: ReturnType<typeof createFakeViewerRuntime>;
} {
  const module = createScreenshotModule(options);
  const fake = createFakeViewerRuntime(runtimeOptions);
  const result = module.setup?.(fake.runtime);
  if (!result || !('api' in result) || !result.api) {
    throw new Error('screenshot module did not return an API');
  }
  return { api: result.api, module, fake };
}

describe('screenshot module capture', () => {
  it('prefers the protocol screenshot in auto mode', async () => {
    const { canvas, toBlob } = makeCanvas();
    const { session, takeScreenshot } = makeSession();
    const { api, fake } = setupApi(
      { mode: 'auto' },
      { session, canvas, hasFrame: true },
    );
    const result = await api.captureWithInfo();
    expect(result.source).toBe('protocol');
    expect(result.mimeType).toBe('image/png');
    expect(result.fileName).toMatch(/^rustdesk-screenshot-123456789-.+\.png$/);
    expect(takeScreenshot).toHaveBeenCalledWith({
      display: undefined,
      timeoutMs: 5_000,
    });
    expect(toBlob).not.toHaveBeenCalled();
    expect(fake.download).not.toHaveBeenCalled();
  });

  it('falls back to the canvas when protocol capture fails', async () => {
    const { canvas } = makeCanvas();
    const { session } = makeSession({
      takeScreenshot: vi.fn(async () => {
        throw new RustDeskError('timeout', 'too slow');
      }),
    });
    const { api } = setupApi(
      { mode: 'auto' },
      { session, canvas, hasFrame: true },
    );
    const result = await api.captureWithInfo();
    expect(result.source).toBe('canvas');
    expect(result.mimeType).toBe('image/png');
    expect(await result.blob.text()).toBe('canvas-bytes');
  });

  it('does not fall back in protocol-only mode', async () => {
    const { canvas, toBlob } = makeCanvas();
    const { session } = makeSession({
      takeScreenshot: vi.fn(async () => {
        throw new RustDeskError('timeout', 'too slow');
      }),
    });
    const { api } = setupApi(
      { mode: 'protocol' },
      { session, canvas, hasFrame: true },
    );
    await expect(api.capture()).rejects.toMatchObject({ code: 'timeout' });
    expect(toBlob).not.toHaveBeenCalled();
  });

  it('never calls the protocol in canvas-only mode', async () => {
    const { canvas } = makeCanvas();
    const { session, takeScreenshot } = makeSession();
    const { api } = setupApi(
      { mode: 'canvas', format: 'jpeg', quality: 0.7 },
      { session, canvas, hasFrame: true },
    );
    const result = await api.captureWithInfo();
    expect(result.source).toBe('canvas');
    expect(result.mimeType).toBe('image/jpeg');
    expect(takeScreenshot).not.toHaveBeenCalled();
  });

  it('skips the protocol when the peer version is unsupported', async () => {
    const { canvas } = makeCanvas();
    const { session, takeScreenshot } = makeSession({ supported: false });
    const { api } = setupApi(
      { mode: 'auto' },
      { session, canvas, hasFrame: true },
    );
    const result = await api.captureWithInfo();
    expect(result.source).toBe('canvas');
    expect(takeScreenshot).not.toHaveBeenCalled();
  });

  it('rejects without a frame when the protocol failed', async () => {
    const { canvas } = makeCanvas();
    const { session } = makeSession({
      takeScreenshot: vi.fn(async () => {
        throw new RustDeskError('timeout', 'too slow');
      }),
    });
    const { api } = setupApi(
      { mode: 'auto' },
      { session, canvas, hasFrame: false },
    );
    await expect(api.capture()).rejects.toMatchObject({ code: 'timeout' });
  });

  it('rejects disconnected and disposed captures', async () => {
    const { canvas } = makeCanvas();
    const { session } = makeSession();
    const disconnected = setupApi(
      { mode: 'auto' },
      { session, canvas, status: 'idle', hasFrame: true },
    );
    await expect(disconnected.api.capture()).rejects.toMatchObject({
      code: 'invalid-state',
    });

    const module = createScreenshotModule({ mode: 'canvas' });
    const fake = createFakeViewerRuntime({ session, canvas, hasFrame: true });
    const result = module.setup?.(fake.runtime);
    if (!result || !('api' in result) || !result.api) {
      throw new Error('screenshot module did not return an API');
    }
    result.dispose?.();
    await expect(result.api.capture()).rejects.toMatchObject({
      code: 'invalid-state',
    });
  });
});

describe('screenshot module UI', () => {
  it('does not attach a toolbar by default', () => {
    expect(createScreenshotModule().Toolbar).toBeUndefined();
    expect(createScreenshotModule({ controls: true }).Toolbar).toBeDefined();
  });

  it('delivers through onCapture instead of downloading', async () => {
    const { canvas } = makeCanvas();
    const { session } = makeSession();
    const onCapture = vi.fn();
    const { api, module, fake } = setupApi(
      { controls: true, mode: 'canvas', onCapture },
      { session, canvas, hasFrame: true },
    );
    const Toolbar = module.Toolbar!;
    const props: RustDeskViewerModuleProps<ScreenshotModuleApi> = {
      api,
      runtime: fake.runtime,
      session,
      status: 'connected',
      peerInfo: undefined,
    };
    render(<Toolbar {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Screenshot' }));
    await waitFor(() => expect(onCapture).toHaveBeenCalledTimes(1));
    expect(fake.download).not.toHaveBeenCalled();
    expect(onCapture.mock.calls[0]?.[0]).toMatchObject({
      source: 'canvas',
      mimeType: 'image/png',
    });
  });

  it('downloads from the built-in button by default', async () => {
    const { canvas } = makeCanvas();
    const { session } = makeSession();
    const { api, module, fake } = setupApi(
      { controls: true, mode: 'canvas' },
      { session, canvas, hasFrame: true },
    );
    const Toolbar = module.Toolbar!;
    const props: RustDeskViewerModuleProps<ScreenshotModuleApi> = {
      api,
      runtime: fake.runtime,
      session,
      status: 'connected',
      peerInfo: undefined,
    };
    render(<Toolbar {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Screenshot' }));
    await waitFor(() => expect(fake.download).toHaveBeenCalledTimes(1));
    expect(fake.download.mock.calls[0]?.[1]).toMatch(
      /^rustdesk-screenshot-123456789-.+\.png$/,
    );
  });

  it('keeps external API calls side-effect free', async () => {
    const { canvas } = makeCanvas();
    const { session } = makeSession();
    const onCapture = vi.fn();
    const { api, fake } = setupApi(
      { controls: true, mode: 'canvas', onCapture },
      { session, canvas, hasFrame: true },
    );
    await api.capture();
    expect(onCapture).not.toHaveBeenCalled();
    expect(fake.download).not.toHaveBeenCalled();
  });

  it('exports a stable module id', () => {
    expect(SCREENSHOT_MODULE_ID).toBe('screenshot');
  });
});
