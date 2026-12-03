// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CanvasRecorder,
  DEFAULT_RECORDING_MIME_TYPES,
  pickRecordingMimeType,
} from '../src/media/capture';
import {
  installFakeMediaRecorder,
  type FakeMediaRecorderInstallation,
} from './mocks/fake-media-recorder';

let installation: FakeMediaRecorderInstallation | undefined;

function canvas(): HTMLCanvasElement {
  const value = document.createElement('canvas');
  value.width = 64;
  value.height = 36;
  return value;
}

afterEach(() => {
  installation?.restore();
  installation = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('pickRecordingMimeType', () => {
  it('prefers VP9 then VP8/webm when supported', () => {
    installation = installFakeMediaRecorder({
      supportedTypes: ['video/webm;codecs=vp8', 'video/webm'],
    });
    expect(pickRecordingMimeType()).toBe('video/webm;codecs=vp8');
  });

  it('uses a supported caller preference first', () => {
    installation = installFakeMediaRecorder({
      supportedTypes: ['video/mp4', 'video/webm;codecs=vp9'],
    });
    expect(pickRecordingMimeType('video/mp4')).toBe('video/mp4');
  });

  it('returns undefined when nothing is reported supported', () => {
    installation = installFakeMediaRecorder({ supportedTypes: [] });
    expect(pickRecordingMimeType()).toBeUndefined();
    expect(DEFAULT_RECORDING_MIME_TYPES).toContain('video/webm;codecs=vp9');
  });
});

describe('CanvasRecorder', () => {
  it('starts captureStream, records and stops with a Blob', async () => {
    installation = installFakeMediaRecorder({
      supportedTypes: ['video/webm;codecs=vp9'],
    });
    const value = canvas();
    const recorder = new CanvasRecorder(value, {
      frameRate: 24,
      timesliceMs: 500,
      videoBitsPerSecond: 1234,
    });
    recorder.start();
    expect(installation.captureStream).toHaveBeenCalledWith(24);
    const instance = installation.instances[0]!;
    expect(instance.timeslice).toBe(500);
    expect(instance.options.videoBitsPerSecond).toBe(1234);
    expect(recorder.recording).toBe(true);

    const blob = await recorder.stop();
    expect(blob.type).toBe('video/webm;codecs=vp9');
    expect(await blob.text()).toBe('chunk');
    expect(recorder.recording).toBe(false);
    expect(instance.stream.tracks[0]!.stopped).toBe(true);
    recorder.dispose();
  });

  it('shares one stop promise across concurrent calls', async () => {
    installation = installFakeMediaRecorder();
    const recorder = new CanvasRecorder(canvas());
    recorder.start();
    const first = recorder.stop();
    const second = recorder.stop();
    expect(second).toBe(first);
    await expect(first).resolves.toBeInstanceOf(Blob);
    recorder.dispose();
  });

  it('rejects stop on timeout and releases the stream', async () => {
    vi.useFakeTimers();
    installation = installFakeMediaRecorder({ emitOnStop: false });
    const recorder = new CanvasRecorder(canvas(), { stopTimeoutMs: 10 });
    recorder.start();
    const pending = recorder.stop();
    const assertion = expect(pending).rejects.toMatchObject({ code: 'timeout' });
    vi.advanceTimersByTime(10);
    await assertion;
    const instance = installation.instances[0]!;
    expect(instance.stream.tracks[0]!.stopped).toBe(true);
    recorder.dispose();
  });

  it('reports async recorder errors and rejects a later stop', async () => {
    installation = installFakeMediaRecorder();
    const onError = vi.fn();
    const recorder = new CanvasRecorder(canvas(), { onError });
    recorder.start();
    const instance = installation.instances[0]!;
    instance.fail('encoder died');
    expect(onError).toHaveBeenCalledTimes(1);
    await expect(recorder.stop()).rejects.toMatchObject({
      code: 'capture-unavailable',
    });
    recorder.dispose();
  });

  it('dispose stops tracks and rejects a pending stop with aborted', async () => {
    vi.useFakeTimers();
    installation = installFakeMediaRecorder({ emitOnStop: false });
    const recorder = new CanvasRecorder(canvas());
    recorder.start();
    const pending = recorder.stop();
    const assertion = expect(pending).rejects.toMatchObject({ code: 'aborted' });
    recorder.dispose();
    await assertion;
    expect(installation.instances[0]!.stream.tracks[0]!.stopped).toBe(true);
  });

  it('rejects start when the browser cannot record', () => {
    installation = installFakeMediaRecorder();
    const original = globalThis.MediaRecorder;
    // Remove the global after installation to exercise the support gate.
    delete (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
    try {
      const recorder = new CanvasRecorder(canvas());
      expect(() => recorder.start()).toThrowError(
        expect.objectContaining({ code: 'capture-unavailable' }),
      );
    } finally {
      Object.defineProperty(globalThis, 'MediaRecorder', {
        configurable: true,
        writable: true,
        value: original,
      });
    }
  });
});
