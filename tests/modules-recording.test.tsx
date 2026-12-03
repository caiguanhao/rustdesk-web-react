// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { fireEvent } from '@testing-library/dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRecordingModule,
  RECORDING_MODULE_ID,
  type RecordingModuleApi,
  type RecordingSnapshot,
} from '../src/react/modules/recording';
import type { RustDeskViewerModuleProps } from '../src/react/modules/types';
import { RustDeskError } from '../src/session/errors';
import {
  installFakeMediaRecorder,
  type FakeMediaRecorderInstallation,
} from './mocks/fake-media-recorder';
import {
  createFakeViewerRuntime,
  type FakeViewerRuntimeOptions,
} from './mocks/fake-viewer-runtime';

let installation: FakeMediaRecorderInstallation | undefined;

function canvas(): HTMLCanvasElement {
  const value = document.createElement('canvas');
  value.width = 64;
  value.height = 36;
  return value;
}

function setup(
  options: Parameters<typeof createRecordingModule>[0] = {},
  runtimeStatus: FakeViewerRuntimeOptions['status'] = 'connected',
): {
  module: ReturnType<typeof createRecordingModule>;
  fake: ReturnType<typeof createFakeViewerRuntime>;
  api: RecordingModuleApi;
  dispose: (() => void) | undefined;
} {
  const module = createRecordingModule(options);
  const fake = createFakeViewerRuntime({
    canvas: canvas(),
    hasFrame: true,
    status: runtimeStatus,
  });
  const result = module.setup?.(fake.runtime);
  if (!result || !('api' in result) || !result.api) {
    throw new Error('recording module did not return an API');
  }
  return {
    module,
    fake,
    api: result.api,
    dispose: result.dispose,
  };
}

function moduleProps(
  api: RecordingModuleApi,
  fake: ReturnType<typeof createFakeViewerRuntime>,
): RustDeskViewerModuleProps<RecordingModuleApi> {
  return {
    api,
    runtime: fake.runtime,
    session: null,
    status: 'connected',
    peerInfo: undefined,
  };
}

afterEach(() => {
  cleanup();
  installation?.restore();
  installation = undefined;
  vi.restoreAllMocks();
});

describe('recording module', () => {
  it('is headless by default and can expose a toolbar/overlay', () => {
    expect(createRecordingModule().Toolbar).toBeUndefined();
    expect(createRecordingModule().Overlay).toBeUndefined();
    const withControls = createRecordingModule({ controls: true });
    expect(withControls.Toolbar).toBeDefined();
    expect(withControls.Overlay).toBeDefined();
  });

  it('starts and stops through the API without delivering', async () => {
    installation = installFakeMediaRecorder();
    const onComplete = vi.fn();
    const { api, fake, dispose } = setup({ onComplete });
    api.start();
    expect(api.isRecording()).toBe(true);
    expect(api.getSnapshot()).toMatchObject({ status: 'recording' });
    expect(installation.instances).toHaveLength(1);

    const blob = await api.stop();
    expect(blob).toBeInstanceOf(Blob);
    expect(await blob!.text()).toBe('chunk');
    expect(onComplete).not.toHaveBeenCalled();
    expect(fake.download).not.toHaveBeenCalled();
    expect(api.getSnapshot()).toEqual({ status: 'idle' });
    expect(installation.instances[0]!.stream.tracks[0]!.stopped).toBe(true);
    dispose?.();
  });

  it('delivers on disconnect even without a mounted toolbar', async () => {
    installation = installFakeMediaRecorder();
    const onComplete = vi.fn();
    const { api, fake, dispose } = setup({ onComplete });
    api.start();
    fake.setStatus('disconnected');
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(onComplete.mock.calls[0]?.[0]).toMatchObject({
      source: 'recording',
      mimeType: 'video/webm;codecs=vp9',
      targetId: '123456789',
    });
    expect(api.getSnapshot()).toEqual({ status: 'idle' });
    dispose?.();
  });

  it('downloads on disconnect when controls are enabled and no callback exists', async () => {
    installation = installFakeMediaRecorder();
    const { api, fake, dispose } = setup({ controls: true });
    api.start();
    fake.setStatus('disconnected');
    await waitFor(() => expect(fake.download).toHaveBeenCalledTimes(1));
    expect(fake.download.mock.calls[0]?.[1]).toMatch(
      /^rustdesk-recording-123456789-.+\.webm$/,
    );
    dispose?.();
  });

  it('discards on disconnect in headless mode without a callback', async () => {
    installation = installFakeMediaRecorder();
    const { api, fake, dispose } = setup();
    api.start();
    fake.setStatus('disconnected');
    await waitFor(() => expect(api.getSnapshot()).toEqual({ status: 'idle' }));
    expect(fake.download).not.toHaveBeenCalled();
    dispose?.();
  });

  it('notifies subscribers of recording/stopping/idle transitions', async () => {
    installation = installFakeMediaRecorder();
    const { api, dispose } = setup();
    const statuses: RecordingSnapshot['status'][] = [];
    const unsubscribe = api.subscribe((snapshot) => statuses.push(snapshot.status));
    api.start();
    await api.stop();
    unsubscribe();
    expect(statuses).toEqual(['recording', 'stopping', 'idle']);
    dispose?.();
  });

  it('toggles the built-in toolbar and delivers on stop', async () => {
    installation = installFakeMediaRecorder();
    const { module, api, fake, dispose } = setup({ controls: true });
    const Toolbar = module.Toolbar!;
    render(<Toolbar {...moduleProps(api, fake)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Record' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Stop recording' })).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Stop recording' }));
    await waitFor(() => expect(fake.download).toHaveBeenCalledTimes(1));
    dispose?.();
  });

  it('shows the REC badge overlay while recording', async () => {
    installation = installFakeMediaRecorder();
    const { module, api, fake, dispose } = setup({ controls: true });
    const Overlay = module.Overlay!;
    render(<Overlay {...moduleProps(api, fake)} />);
    api.start();
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toContain('REC'),
    );
    await api.stop();
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    dispose?.();
  });

  it('rejects start when recording is unavailable', () => {
    installation = installFakeMediaRecorder();
    const { api, dispose } = setup();
    const original = globalThis.MediaRecorder;
    delete (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
    try {
      expect(() => api.start()).toThrowError(RustDeskError);
    } finally {
      Object.defineProperty(globalThis, 'MediaRecorder', {
        configurable: true,
        writable: true,
        value: original,
      });
    }
    dispose?.();
  });

  it('dispose releases the recorder and rejects stop', async () => {
    installation = installFakeMediaRecorder({ emitOnStop: false });
    const { api, dispose } = setup();
    api.start();
    const pending = api.stop();
    const assertion = expect(pending).rejects.toMatchObject({ code: 'aborted' });
    dispose?.();
    await assertion;
    expect(installation.instances[0]!.stream.tracks[0]!.stopped).toBe(true);
  });

  it('exposes a stable module id', () => {
    expect(RECORDING_MODULE_ID).toBe('recording');
  });
});
