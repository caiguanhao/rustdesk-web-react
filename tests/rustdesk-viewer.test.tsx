// @vitest-environment jsdom
import {
  StrictMode,
  createRef,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// jsdom has no canvas implementation. The browser tests exercise the real
// yuv-canvas path; the viewer only needs a structural frame sink here.
vi.mock('yuv-canvas', async () => import('./mocks/fake-yuv-canvas'));

import { ImeInput } from '../src/input/ime';
import { KeyboardInput } from '../src/input/keyboard';
import { VideoRenderer } from '../src/media/renderer';
import {
  RustDeskViewer,
  type RustDeskViewerProps,
  type RustDeskViewerRef,
} from '../src/react/RustDeskViewer';
import { createRecordingModule } from '../src/react/modules/recording';
import {
  createScreenshotModule,
  type ScreenshotModuleApi,
} from '../src/react/modules/screenshot';
import type {
  RustDeskViewerModule,
  RustDeskViewerModuleProps,
  RustDeskViewerRuntime,
} from '../src/react/modules/types';
import { RustDeskError } from '../src/session/errors';
import type { PeerInfo } from '../src/session/peer-info';
import type { PermissionEvent } from '../src/session/permissions';
import {
  RustDeskSession,
  type RustDeskSessionEvents,
} from '../src/session/RustDeskSession';
import type { RustDeskStatusEvent } from '../src/session/state';

// P4-3 viewer coverage. The real hook and RustDeskSession run in jsdom; only
// the network connect/login boundary is stubbed so status/password events can
// be driven deterministically. This verifies the actual wiring (renderer sink,
// input controllers, permission + focus gates, overlays, toolbar, cleanup).

const PEER: PeerInfo = {
  username: 'alice',
  hostname: 'desktop',
  platform: 'Windows',
  displays: [
    { x: 0, y: 0, width: 1920, height: 1080, name: 'Main', online: true },
  ],
  currentDisplay: 0,
  sasEnabled: true,
  version: '1.5.3',
  connectionId: 42,
  privacyMode: false,
};

const BASE_PROPS: RustDeskViewerProps = {
  server: '127.0.0.1:21116',
  id: '123456789',
  assetBaseUrl: '/assets/',
};

const ALL_ALLOWED: PermissionEvent = {
  policy: {
    mouse: true,
    keyboard: true,
    touch: true,
    ime: true,
    clipboardSend: true,
    clipboardReceive: true,
  },
  permissions: {
    keyboard: true,
    clipboard: true,
    audio: true,
    file: true,
  },
};

let session: RustDeskSession | undefined;

function emit<K extends keyof RustDeskSessionEvents>(
  type: K,
  payload: RustDeskSessionEvents[K],
): void {
  if (!session) throw new Error('session was not created');
  (
    session as unknown as {
      emit(kind: K, value: RustDeskSessionEvents[K]): void;
    }
  ).emit(type, payload);
}

function status(value: RustDeskStatusEvent['status']): RustDeskStatusEvent {
  return value === 'password-required'
    ? { status: value, retry: false }
    : { status: value };
}

function renderViewer(overrides: Partial<RustDeskViewerProps> = {}): {
  container: HTMLElement;
  ref: RefObject<RustDeskViewerRef>;
  root: () => HTMLElement;
} {
  const ref = createRef<RustDeskViewerRef>();
  const { container } = render(
    <RustDeskViewer {...BASE_PROPS} {...overrides} ref={ref} />,
  );
  return {
    container,
    ref,
    root: () => {
      const root = container.querySelector<HTMLElement>(
        '[data-rustdesk-viewer]',
      );
      if (!root) throw new Error('viewer root missing');
      return root;
    },
  };
}

function button(name: string): HTMLButtonElement {
  return screen.getByRole('button', { name }) as HTMLButtonElement;
}

async function connected(name?: string): Promise<void> {
  await waitFor(() => expect(session).toBeDefined());
  act(() => {
    emit('status', status('connecting'));
    emit('status', status('connected'));
    emit('peerInfo', PEER);
  });
  await waitFor(() =>
    expect(
      document
        .querySelector('[data-rustdesk-viewer]')
        ?.getAttribute('data-status'),
    ).toBe('connected'),
  );
  if (name) await waitFor(() => expect(button(name)).toBeTruthy());
}

beforeEach(() => {
  session = undefined;
  vi.spyOn(RustDeskSession.prototype, 'connect').mockImplementation(
    function (this: RustDeskSession) {
      session = this;
      return new Promise<PeerInfo>(() => {});
    },
  );
  vi.spyOn(RustDeskSession.prototype, 'disconnect').mockImplementation(
    () => {},
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('RustDeskViewer', () => {
  it('renders an embeddable shell, canvas, toolbar and host labels', () => {
    const { container, root } = renderViewer({
      autoConnect: false,
      className: 'host-viewer',
      style: { height: 240 },
      labels: { connect: 'Open', clipboard: 'Zwischenablage' },
    });

    expect(root().getAttribute('data-status')).toBe('idle');
    expect(root().className).toBe('host-viewer');
    expect(root().style.height).toBe('240px');
    expect(root().style.aspectRatio).toContain('16');
    expect(container.querySelector('canvas')).not.toBeNull();
    expect(button('Open')).toBeDefined();
    expect(screen.getByRole('toolbar')).toBeDefined();
    expect(button('Zwischenablage')).toBeDefined();
  });

  it('auto-connects, forwards status/peer info and hides the overlay', async () => {
    const onStatus = vi.fn();
    const onPeerInfo = vi.fn();
    const { root } = renderViewer({
      autoConnect: true,
      onStatusChange: onStatus,
      onPeerInfo,
    });

    await connected();
    expect(root().getAttribute('data-status')).toBe('connected');
    expect(screen.queryByText('Connecting…')).toBeNull();
    expect(onStatus).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'connected' }),
    );
    expect(onPeerInfo).toHaveBeenCalledWith(PEER);
  });

  it('lets the host answer the password prompt with a string', async () => {
    const login = vi
      .spyOn(RustDeskSession.prototype, 'login')
      .mockResolvedValue(PEER);
    const onPasswordRequired = vi.fn().mockResolvedValue('secret');
    renderViewer({ autoConnect: true, onPasswordRequired });

    await waitFor(() => expect(session).toBeDefined());
    act(() => {
      emit('status', {
        status: 'password-required',
        retry: true,
        detail: 'Wrong Password',
      });
    });

    await waitFor(() =>
      expect(onPasswordRequired).toHaveBeenCalledWith({
        retry: true,
        error: 'Wrong Password',
      }),
    );
    await waitFor(() => expect(login).toHaveBeenCalledWith('secret'));
    // The host answered, so the built-in form never appeared.
    expect(
      screen.queryByLabelText('Enter the remote device password'),
    ).toBeNull();
  });

  it('lets the host answer the password prompt with a hash object synchronously', async () => {
    const login = vi
      .spyOn(RustDeskSession.prototype, 'login')
      .mockResolvedValue(PEER);
    const hash = {
      hash: 'aQNI1fI700gr19YEVZ0wuC2GsbJL5iG4ghFlrTaUNmE=',
      salt: 'salt',
    };
    const onPasswordRequired = vi.fn().mockReturnValue(hash);
    renderViewer({ autoConnect: true, onPasswordRequired });

    await waitFor(() => expect(session).toBeDefined());
    act(() => {
      emit('status', { status: 'password-required', retry: false });
    });

    await waitFor(() => expect(login).toHaveBeenCalledWith(hash));
    expect(
      screen.queryByLabelText('Enter the remote device password'),
    ).toBeNull();
  });

  it('lets the host resolve the password prompt with a hash object', async () => {
    const login = vi
      .spyOn(RustDeskSession.prototype, 'login')
      .mockResolvedValue(PEER);
    const hash = {
      hash: 'aQNI1fI700gr19YEVZ0wuC2GsbJL5iG4ghFlrTaUNmE=',
      salt: 'salt',
    };
    const onPasswordRequired = vi.fn().mockResolvedValue(hash);
    renderViewer({ autoConnect: true, onPasswordRequired });

    await waitFor(() => expect(session).toBeDefined());
    act(() => {
      emit('status', { status: 'password-required', retry: false });
    });

    await waitFor(() => expect(login).toHaveBeenCalledWith(hash));
    expect(
      screen.queryByLabelText('Enter the remote device password'),
    ).toBeNull();
  });

  it('falls back to the form when a hashed login is rejected without looping', async () => {
    const login = vi
      .spyOn(RustDeskSession.prototype, 'login')
      .mockRejectedValue(
        new RustDeskError('invalid-config', 'bad hash'),
      );
    const hash = { hash: 'bad', salt: 'salt' };
    const onPasswordRequired = vi.fn().mockReturnValue(hash);
    renderViewer({ autoConnect: true, onPasswordRequired });

    await waitFor(() => expect(session).toBeDefined());
    act(() => {
      emit('status', { status: 'password-required', retry: false });
    });

    await waitFor(() => expect(login).toHaveBeenCalledWith(hash));
    await waitFor(() =>
      expect(
        screen.queryByLabelText('Enter the remote device password'),
      ).not.toBeNull(),
    );
    expect(onPasswordRequired).toHaveBeenCalledTimes(1);
  });

  it('falls back to the built-in form and submits the password', async () => {
    const login = vi
      .spyOn(RustDeskSession.prototype, 'login')
      .mockResolvedValue(PEER);
    const disconnect = vi.mocked(RustDeskSession.prototype.disconnect);
    renderViewer({ autoConnect: true });

    await waitFor(() => expect(session).toBeDefined());
    act(() => {
      emit('status', { status: 'password-required', retry: false });
    });

    const input = (await screen.findByLabelText(
      'Enter the remote device password',
    )) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'secret' } });
    fireEvent.click(button('Connect'));

    await waitFor(() => expect(login).toHaveBeenCalledWith('secret'));
    await waitFor(() =>
      expect(
        screen.queryByLabelText('Enter the remote device password'),
      ).toBeNull(),
    );

    // A rejected password comes back as a retry with the peer's message.
    act(() => {
      emit('status', {
        status: 'password-required',
        retry: true,
        detail: 'Wrong Password',
      });
    });
    await waitFor(() =>
      expect(screen.getByText('Wrong Password')).toBeTruthy(),
    );

    fireEvent.click(button('Cancel'));
    expect(disconnect).toHaveBeenCalled();
  });

  it('wires toolbar commands when connected', async () => {
    const sendLocal = vi
      .spyOn(RustDeskSession.prototype, 'sendLocalClipboard')
      .mockResolvedValue(true);
    const focusIme = vi
      .spyOn(ImeInput.prototype, 'focus')
      .mockReturnValue(true);
    const ctrlAltDel = vi
      .spyOn(KeyboardInput.prototype, 'sendCtrlAltDel')
      .mockImplementation(() => {});
    const disconnect = vi.mocked(RustDeskSession.prototype.disconnect);
    // Secure-context browsers expose navigator.clipboard; the toolbar then
    // reads it directly instead of opening the HTTP paste prompt.
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: vi.fn(async () => 'local'),
        writeText: vi.fn(async () => undefined),
      },
    });
    try {
      renderViewer({ autoConnect: true });

      await connected('Ctrl+Alt+Del');
      fireEvent.click(button('Ctrl+Alt+Del'));
      expect(ctrlAltDel).toHaveBeenCalledTimes(1);

      fireEvent.click(button('Keyboard'));
      expect(focusIme).toHaveBeenCalledTimes(1);

      fireEvent.click(button('Clipboard'));
      await waitFor(() => expect(sendLocal).toHaveBeenCalledTimes(1));

      fireEvent.click(button('Disconnect'));
      expect(disconnect).toHaveBeenCalledTimes(1);
    } finally {
      delete (navigator as unknown as Record<string, unknown>).clipboard;
    }
  });

  it('opens a paste prompt when the Clipboard API is unavailable (HTTP)', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
    const sendText = vi
      .spyOn(RustDeskSession.prototype, 'sendText')
      .mockReturnValue(true);
    const sendLocal = vi
      .spyOn(RustDeskSession.prototype, 'sendLocalClipboard')
      .mockResolvedValue(false);
    try {
      renderViewer({ autoConnect: true });
      await connected('Clipboard');

      fireEvent.click(button('Clipboard'));
      expect(sendLocal).not.toHaveBeenCalled();

      const field = await screen.findByLabelText(
        'Paste the text to send to the remote clipboard',
      );
      fireEvent.change(field, { target: { value: '本地文本' } });
      fireEvent.click(button('Send'));
      await waitFor(() => expect(sendText).toHaveBeenCalledWith('本地文本'));
      await waitFor(() =>
        expect(
          screen.queryByLabelText(
            'Paste the text to send to the remote clipboard',
          ),
        ).toBeNull(),
      );
    } finally {
      delete (navigator as unknown as Record<string, unknown>).clipboard;
    }
  });

  it('disables input controls and shows the badge in read-only mode', async () => {
    renderViewer({ autoConnect: true, readOnly: true });
    await connected('Ctrl+Alt+Del');

    expect(screen.getByText('View only')).toBeDefined();
    expect(button('Ctrl+Alt+Del').disabled).toBe(true);
    expect(button('Keyboard').disabled).toBe(true);
    expect(button('Clipboard').disabled).toBe(true);
    expect(button('Disconnect').disabled).toBe(false);
  });

  it('intersects keyboard focus with the permission policy', async () => {
    const setEnabled = vi.spyOn(KeyboardInput.prototype, 'setEnabled');
    const { root } = renderViewer({ autoConnect: true });

    await connected();
    const lastEnabled = (): boolean | undefined =>
      setEnabled.mock.calls.at(-1)?.[0];
    await waitFor(() => expect(lastEnabled()).toBe(false));

    act(() => {
      root().focus();
      fireEvent.focusIn(root());
    });
    await waitFor(() => expect(lastEnabled()).toBe(true));

    act(() => {
      emit('permission', {
        ...ALL_ALLOWED,
        policy: { ...ALL_ALLOWED.policy, keyboard: false },
        permissions: { ...ALL_ALLOWED.permissions, keyboard: false },
        change: { permission: 'keyboard', enabled: false },
      });
    });
    await waitFor(() => expect(lastEnabled()).toBe(false));

    act(() => {
      emit('permission', ALL_ALLOWED);
      root().blur();
      fireEvent.focusOut(root());
    });
    await waitFor(() => expect(lastEnabled()).toBe(false));
  });

  it('shows a manual copy button when auto-copy is unavailable', async () => {
    const onClipboard = vi.fn();
    const copy = vi
      .spyOn(RustDeskSession.prototype, 'copyRemoteText')
      .mockResolvedValue(true);
    renderViewer({ autoConnect: true, onClipboard });

    await waitFor(() => expect(session).toBeDefined());
    act(() => {
      emit('clipboard', { text: 'hello', copied: false });
    });

    expect(onClipboard).toHaveBeenCalledWith('hello');
    fireEvent.click(await screen.findByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(copy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull(),
    );
  });

  it('shows a peer close reason and reconnects from Connect', async () => {
    const connect = vi.mocked(RustDeskSession.prototype.connect);
    connect.mockImplementation(function (this: RustDeskSession) {
      session = this;
      return Promise.resolve(PEER);
    });
    renderViewer({ autoConnect: true });
    await connected();

    act(() => {
      emit('status', { status: 'disconnected', detail: 'maintenance' });
    });

    await screen.findByText('Disconnected');
    expect(screen.getByText('maintenance')).toBeTruthy();
    fireEvent.click(button('Connect'));
    await waitFor(() => expect(connect.mock.calls.length).toBe(2));
  });

  it('shows a typed error and reconnects from the retry button', async () => {
    let calls = 0;
    const connect = vi.mocked(RustDeskSession.prototype.connect);
    connect.mockImplementation(function (this: RustDeskSession) {
      session = this;
      calls += 1;
      if (calls === 1) {
        return Promise.reject(new RustDeskError('peer-offline', 'Peer offline'));
      }
      return new Promise<PeerInfo>(() => {});
    });
    const onError = vi.fn();
    renderViewer({ autoConnect: true, onError });

    await waitFor(() => expect(session).toBeDefined());
    act(() => {
      emit('error', new RustDeskError('peer-offline', 'Peer offline'));
      emit('status', { status: 'error', detail: 'Peer offline' });
    });

    await waitFor(() => expect(onError).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByText('Peer offline')).toBeTruthy(),
    );
    // Let the hook's rejected auto-connect clear its in-flight promise.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.click(button('Retry'));
    await waitFor(() => expect(connect.mock.calls.length).toBe(2));
  });

  it('disposes the renderer, controls and hidden input on unmount', async () => {
    const rendererDispose = vi.spyOn(VideoRenderer.prototype, 'dispose');
    const sessionDispose = vi.spyOn(RustDeskSession.prototype, 'dispose');
    const { container } = renderViewer({ autoConnect: true });
    await waitFor(() => expect(session).toBeDefined());

    expect(container.querySelector('textarea')).not.toBeNull();
    cleanup();

    expect(rendererDispose).toHaveBeenCalled();
    expect(sessionDispose).toHaveBeenCalled();
    expect(container.querySelector('textarea')).toBeNull();
  });

  it('runs ref commands against the live session', async () => {
    const request = vi
      .spyOn(VideoRenderer.prototype, 'requestFullscreen')
      .mockResolvedValue(true);
    const exit = vi
      .spyOn(VideoRenderer.prototype, 'exitFullscreen')
      .mockResolvedValue();
    const focusIme = vi
      .spyOn(ImeInput.prototype, 'focus')
      .mockReturnValue(true);
    const connect = vi.mocked(RustDeskSession.prototype.connect);
    const { ref } = renderViewer({ autoConnect: false });

    expect(ref.current).not.toBeNull();
    await ref.current!.setFullscreen(true);
    await ref.current!.setFullscreen(false);
    expect(request).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);

    // Not connected: forcing the keyboard is a no-op.
    ref.current!.focusKeyboard();
    expect(focusIme).not.toHaveBeenCalled();

    // The ref connect uses the hook's session (autoConnect is off here).
    void ref.current!.connect();
    await waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
    expect(session).toBeDefined();

    await connected();
    await waitFor(() =>
      expect(document.querySelector('textarea')).not.toBeNull(),
    );
    ref.current!.focusKeyboard();
    expect(focusIme).toHaveBeenCalledTimes(1);
  });
});

describe('RustDeskViewer extension modules', () => {
  it('does not render capture controls by default', () => {
    renderViewer({ autoConnect: false });
    expect(screen.queryByRole('button', { name: 'Screenshot' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Record' })).toBeNull();
  });

  it('registers a headless module without changing the toolbar', async () => {
    const { ref } = renderViewer({
      autoConnect: false,
      modules: [createScreenshotModule()],
    });
    expect(screen.queryByRole('button', { name: 'Screenshot' })).toBeNull();
    await waitFor(() =>
      expect(
        ref.current?.getModuleApi<ScreenshotModuleApi>('screenshot'),
      ).toBeDefined(),
    );
    expect(
      typeof ref.current?.getModuleApi<ScreenshotModuleApi>('screenshot')?.capture,
    ).toBe('function');
  });

  it('renders disabled placeholders for controls:true modules before setup', async () => {
    renderViewer({
      autoConnect: false,
      modules: [
        createScreenshotModule({ controls: true }),
        createRecordingModule({ controls: true }),
      ],
    });
    const screenshot = await screen.findByRole('button', { name: 'Screenshot' });
    const recording = await screen.findByRole('button', { name: 'Record' });
    expect((screenshot as HTMLButtonElement).disabled).toBe(true);
    expect((recording as HTMLButtonElement).disabled).toBe(true);
  });

  it('runs custom modules with toolbar/overlay slots and exposes their API', async () => {
    const setup = vi.fn((runtime: RustDeskViewerRuntime) => ({
      api: { ping: () => runtime.getTargetId() },
    }));
    const Toolbar = ({
      api,
    }: RustDeskViewerModuleProps<{ ping(): string }>) => (
      <button type="button" data-testid="ping">
        {api ? 'Ping ready' : 'Ping loading'}
      </button>
    );
    const Overlay = () => <span data-testid="ping-overlay">overlay</span>;
    const module: RustDeskViewerModule<{ ping(): string }> = {
      id: 'ping',
      setup,
      Toolbar,
      Overlay,
    };

    const { ref } = renderViewer({ autoConnect: false, modules: [module] });
    expect(await screen.findByText('Ping ready')).toBeTruthy();
    expect(screen.getByTestId('ping-overlay')).toBeTruthy();
    expect(setup).toHaveBeenCalledTimes(1);
    expect(ref.current?.getModuleApi<{ ping(): string }>('ping')?.ping()).toBe(
      '123456789',
    );
  });

  it('does not re-setup modules when only the array identity changes', async () => {
    const setup = vi.fn(() => ({ api: { ok: true } }));
    const module: RustDeskViewerModule<{ ok: boolean }> = { id: 'once', setup };
    const { rerender } = render(
      <RustDeskViewer
        {...BASE_PROPS}
        autoConnect={false}
        modules={[module]}
      />,
    );
    await waitFor(() => expect(setup).toHaveBeenCalledTimes(1));
    rerender(
      <RustDeskViewer
        {...BASE_PROPS}
        autoConnect={false}
        modules={[module]}
      />,
    );
    await waitFor(() => expect(setup).toHaveBeenCalledTimes(1));
  });

  it('uses the first descriptor for duplicate module ids', async () => {
    const first = vi.fn(() => ({ api: {} }));
    const second = vi.fn(() => ({ api: {} }));
    render(
      <RustDeskViewer
        {...BASE_PROPS}
        autoConnect={false}
        modules={[
          { id: 'dup', setup: first },
          { id: 'dup', setup: second },
        ]}
      />,
    );
    await waitFor(() => expect(first).toHaveBeenCalledTimes(1));
    expect(second).not.toHaveBeenCalled();
  });

  it('reports setup failures and keeps the viewer usable', async () => {
    const onError = vi.fn();
    renderViewer({
      autoConnect: false,
      onError,
      modules: [
        {
          id: 'bad',
          setup: () => {
            throw new Error('setup boom');
          },
        },
      ],
    });
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ code: 'module-error' });
    expect(await screen.findByRole('alert')).toBeTruthy();
  });

  it('isolates module render errors behind the boundary', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const preventJsdomError = (event: ErrorEvent): void => {
      event.preventDefault();
    };
    window.addEventListener('error', preventJsdomError);
    const onError = vi.fn();
    const Boom = (): ReactNode => {
      throw new Error('render boom');
    };
    try {
      const { container } = renderViewer({
        autoConnect: false,
        onError,
        modules: [{ id: 'boom', Toolbar: Boom }],
      });
      await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
      expect(onError.mock.calls[0]?.[0]).toMatchObject({ code: 'module-error' });
      expect(container.querySelector('[data-rustdesk-viewer]')).not.toBeNull();
    } finally {
      window.removeEventListener('error', preventJsdomError);
      consoleError.mockRestore();
    }
  });

  it('rebuilds module registrations under StrictMode double mount', async () => {
    const setup = vi.fn(() => ({ api: { ok: true } }));
    const module: RustDeskViewerModule<{ ok: boolean }> = { id: 'strict', setup };
    const ref = createRef<RustDeskViewerRef>();
    render(
      <StrictMode>
        <RustDeskViewer
          {...BASE_PROPS}
          autoConnect={false}
          modules={[module]}
          ref={ref}
        />
      </StrictMode>,
    );
    await waitFor(() =>
      expect(ref.current?.getModuleApi<{ ok: boolean }>('strict')).toBeDefined(),
    );
    expect(setup.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('keeps overlay modules and their API when the toolbar is hidden', async () => {
    const module: RustDeskViewerModule<{ ok: boolean }> = {
      id: 'overlay-only',
      setup: () => ({ api: { ok: true } }),
      Overlay: () => <span data-testid="overlay-only">overlay</span>,
    };
    const { ref } = renderViewer({
      autoConnect: false,
      showToolbar: false,
      modules: [module],
    });
    expect(await screen.findByTestId('overlay-only')).toBeTruthy();
    expect(screen.queryByRole('toolbar')).toBeNull();
    await waitFor(() =>
      expect(
        ref.current?.getModuleApi<{ ok: boolean }>('overlay-only'),
      ).toBeDefined(),
    );
  });
});
