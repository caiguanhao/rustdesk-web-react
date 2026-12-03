// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureCanvas } from '../src/media/capture';
import {
  captureFileName,
  downloadBlob,
  extensionForMimeType,
} from '../src/media/download';

function canvasWithToBlob(): {
  canvas: HTMLCanvasElement;
  toBlob: ReturnType<typeof vi.fn>;
} {
  const canvas = document.createElement('canvas');
  canvas.width = 16;
  canvas.height = 16;
  const toBlob = vi.fn(
    (
      callback: BlobCallback,
      type?: string,
      quality?: number,
    ): void => {
      callback(
        new Blob([`${type ?? 'image/png'}:${quality ?? ''}`], {
          type: type ?? 'image/png',
        }),
      );
    },
  );
  Object.defineProperty(canvas, 'toBlob', { configurable: true, value: toBlob });
  return { canvas, toBlob };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('captureCanvas', () => {
  it('forwards format/quality and resolves the Blob', async () => {
    const { canvas, toBlob } = canvasWithToBlob();
    const blob = await captureCanvas(canvas, {
      format: 'jpeg',
      quality: 0.8,
    });
    expect(blob.type).toBe('image/jpeg');
    expect(toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/jpeg', 0.8);
  });

  it('defaults to PNG', async () => {
    const { canvas, toBlob } = canvasWithToBlob();
    const blob = await captureCanvas(canvas);
    expect(blob.type).toBe('image/png');
    expect(toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/png', undefined);
  });

  it('rejects empty canvases and empty encoder results', async () => {
    const empty = document.createElement('canvas');
    empty.width = 0;
    await expect(captureCanvas(empty)).rejects.toMatchObject({
      code: 'capture-unavailable',
    });

    const { canvas } = canvasWithToBlob();
    Object.defineProperty(canvas, 'toBlob', {
      configurable: true,
      value: (callback: BlobCallback) => callback(null),
    });
    await expect(captureCanvas(canvas)).rejects.toMatchObject({
      code: 'capture-unavailable',
    });
  });

  it('wraps toBlob exceptions', async () => {
    const { canvas } = canvasWithToBlob();
    Object.defineProperty(canvas, 'toBlob', {
      configurable: true,
      value: () => {
        throw new Error('tainted');
      },
    });
    await expect(captureCanvas(canvas)).rejects.toMatchObject({
      code: 'capture-unavailable',
      cause: expect.any(Error),
    });
  });
});

describe('captureFileName / extensions', () => {
  it('maps common Blob types', () => {
    expect(extensionForMimeType('image/png')).toBe('png');
    expect(extensionForMimeType('image/jpeg')).toBe('jpg');
    expect(extensionForMimeType('video/webm;codecs=vp9')).toBe('webm');
    expect(extensionForMimeType('video/mp4;codecs=avc1')).toBe('mp4');
    expect(extensionForMimeType('application/octet-stream')).toBe('webm');
  });

  it('sanitizes the target id and uses a local timestamp', () => {
    const date = new Date(2026, 0, 2, 3, 4, 5, 6);
    expect(
      captureFileName({
        kind: 'screenshot',
        targetId: '123 456/abc',
        mimeType: 'image/png',
        date,
      }),
    ).toBe('rustdesk-screenshot-123_456_abc-20260102-030405-006.png');
  });

  it('falls back to "peer" for an empty target id', () => {
    const date = new Date(2026, 0, 2, 3, 4, 5, 6);
    expect(
      captureFileName({
        kind: 'recording',
        targetId: '   ',
        mimeType: 'video/webm',
        date,
      }),
    ).toBe('rustdesk-recording-peer-20260102-030405-006.webm');
  });
});

describe('downloadBlob', () => {
  it('creates an object URL, clicks a download anchor and revokes later', () => {
    vi.useFakeTimers();
    const createObjectURL = vi.fn(() => 'blob:test');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: revokeObjectURL,
    });
    let downloadedName: string | undefined;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(
      function (this: HTMLAnchorElement) {
        downloadedName = this.download;
      },
    );

    downloadBlob(new Blob(['x'], { type: 'video/webm' }), 'clip.webm');
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(downloadedName).toBe('clip.webm');
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test');
  });
});
