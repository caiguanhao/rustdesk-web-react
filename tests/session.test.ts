import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  challengeResponse,
  challengeResponseFromHash,
  hashPassword,
} from '../src/crypto/password';
import { PASSWORD_SALT_MISMATCH_DETAIL } from '../src/session/credentials';
import { RustDeskError } from '../src/session/errors';
import type { PermissionEvent } from '../src/session/permissions';
import type { PeerInfo } from '../src/session/peer-info';
import {
  RustDeskSession,
  type RustDeskSessionDeps,
} from '../src/session/RustDeskSession';
import type { RustDeskStatusEvent } from '../src/session/state';
import type { RustDeskSessionConfig } from '../src/session/options';
import {
  KeyboardMode,
  Message,
  OptionMessage_BoolOption,
  PermissionInfo_Permission,
} from '../src/protocol/message';
import type { RendezvousConnectOptions } from '../src/protocol/connection';
import type { RemoteClipboardEvent } from '../src/input/clipboard';
import type { VideoSink } from '../src/media/video-pipeline';
import { h1Base64 } from './mocks/credentials';
import {
  DISPLAYS,
  FakeConnection,
  completeFakeLogin,
  peerInfoPayload,
} from './mocks/fake-connection';
import { waitFor } from './mocks/rustdesk-mock';

// P4-1 unit coverage: every session status transition, password retry,
// abort/error paths, pending/heartbeat routing, permission/clipboard gating,
// display validation and the video sink/decoder lifecycle.

const sessions: RustDeskSession[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    await session.dispose();
  }
});

interface Harness {
  session: RustDeskSession;
  connection: FakeConnection;
  statuses: RustDeskStatusEvent[];
  errors: RustDeskError[];
  permissions: PermissionEvent[];
  clipboards: RemoteClipboardEvent[];
  peerInfos: PeerInfo[];
  downgrades: RustDeskError[];
}

function makeHarness(options: {
  config?: Partial<RustDeskSessionConfig>;
  deps?: Partial<RustDeskSessionDeps>;
  connection?: FakeConnection;
} = {}): Harness {
  const connection = options.connection ?? new FakeConnection();
  const statuses: RustDeskStatusEvent[] = [];
  const errors: RustDeskError[] = [];
  const permissions: PermissionEvent[] = [];
  const clipboards: RemoteClipboardEvent[] = [];
  const peerInfos: PeerInfo[] = [];
  const downgrades: RustDeskError[] = [];
  const session = new RustDeskSession(
    {
      server: '127.0.0.1:21116',
      id: '123456789',
      password: 'secret',
      ...options.config,
    },
    {
      connectRelay: async (connectOptions: RendezvousConnectOptions) => {
        connectOptions.onSecuring?.();
        return connection;
      },
      secure: false,
      autoCopyClipboard: false,
      heartbeatIntervalMs: 50,
      ...options.deps,
    },
  );
  session.on('status', (event) => statuses.push(event));
  session.on('error', (error) => errors.push(error));
  session.on('permission', (event) => permissions.push(event));
  session.on('clipboard', (event) => clipboards.push(event));
  session.on('peerInfo', (info) => peerInfos.push(info));
  session.on('securityDowngraded', (error) => downgrades.push(error));
  sessions.push(session);
  return {
    session,
    connection,
    statuses,
    errors,
    permissions,
    clipboards,
    peerInfos,
    downgrades,
  };
}

async function connect(harness: Harness): Promise<PeerInfo> {
  const promise = harness.session.connect();
  completeFakeLogin(harness.connection);
  return promise;
}

const waitForLoginRequest = async (connection: FakeConnection): Promise<void> => {
  await waitFor(
    () => connection.sent.some((message) => Boolean(message.login_request)),
    1000,
  );
};

describe('RustDeskSession', () => {
  it('connects through connecting/securing/authenticating/connected', async () => {
    const harness = makeHarness();
    const info = await connect(harness);

    expect(info.username).toBe('alice');
    expect(info.displays).toHaveLength(2);
    expect(harness.session.status).toBe('connected');
    expect(harness.session.peerInfo).toEqual(info);
    expect(harness.session.currentDisplay).toBe(0);
    expect(harness.statuses.map((event) => event.status)).toEqual([
      'connecting',
      'securing',
      'authenticating',
      'authenticating',
      'connected',
    ]);
    expect(harness.errors).toEqual([]);
    await expect(harness.session.connect()).rejects.toMatchObject({
      code: 'invalid-state',
    });
  });

  it('replays login-time video/clipboard and applies login permissions', async () => {
    const harness = makeHarness();
    const promise = harness.session.connect();
    harness.connection.push({ hash: { salt: 'salt', challenge: 'challenge' } });
    harness.connection.push({
      video_frame: {
        vp9s: { frames: [{ key: true, data: new Uint8Array([1, 2]) }] },
      },
    });
    harness.connection.push({
      clipboard: {
        format: 0,
        compress: false,
        content: new TextEncoder().encode('early text'),
      },
    });
    harness.connection.push({
      misc: {
        permission_info: {
          permission: PermissionInfo_Permission.Keyboard,
          enabled: false,
        },
      },
    });
    harness.connection.push(peerInfoPayload());
    await promise;

    expect(harness.session.permissions.policy.mouse).toBe(false);
    expect(harness.errors).toEqual([]);
    await waitFor(() => harness.clipboards.length === 1, 1000);
    expect(harness.clipboards[0]?.text).toBe('early text');
    // LoginFlow acked the early frame; the pending replay must not ack again.
    expect(
      harness.connection.sent.filter(
        (payload) => payload.misc?.video_received === true,
      ),
    ).toHaveLength(1);
  });

  it('waits for approval after 3s and then connects', async () => {
    const harness = makeHarness({
      deps: { approvalAfterMs: 10 },
    });
    const promise = harness.session.connect();
    harness.connection.push({ hash: { salt: 'salt', challenge: 'challenge' } });
    await waitFor(
      () => harness.statuses.some((event) => event.status === 'awaiting-approval'),
      1000,
    );
    harness.connection.push(peerInfoPayload());
    await promise;
    expect(harness.statuses.map((event) => event.status)).toContain(
      'awaiting-approval',
    );
    expect(harness.session.status).toBe('connected');
  });

  it('requests a password, retries on the same flow and rejects other states', async () => {
    const harness = makeHarness({ config: { password: undefined } });
    await expect(harness.session.login('early')).rejects.toMatchObject({
      code: 'invalid-state',
    });

    const connecting = harness.session.connect();
    harness.connection.push({ hash: { salt: 'salt', challenge: 'challenge' } });
    await waitFor(
      () =>
        harness.statuses.some(
          (event) =>
            event.status === 'password-required' && event.retry === false,
        ),
      1000,
    );

    const retry = harness.session.login('bad');
    harness.connection.push({ login_response: { error: 'Wrong Password' } });
    await waitFor(
      () =>
        harness.statuses.some(
          (event) =>
            event.status === 'password-required' && event.retry === true,
        ),
      1000,
    );

    const second = harness.session.login('good');
    harness.connection.push(peerInfoPayload());
    const info = await second;
    await connecting;
    expect(info.username).toBe('alice');
    expect(retry).toBeDefined();
    expect(harness.session.status).toBe('connected');
    await expect(harness.session.login('again')).rejects.toMatchObject({
      code: 'invalid-state',
    });
  });

  it('rejects password and passwordHash together before opening a socket', async () => {
    const connectRelay = vi.fn(async () => {
      throw new Error('should not connect');
    });
    const harness = makeHarness({
      config: {
        password: 'secret',
        passwordHash: h1Base64('secret', 'salt'),
      },
      deps: { connectRelay },
    });

    await expect(harness.session.connect()).rejects.toMatchObject({
      code: 'invalid-config',
    });
    expect(connectRelay).not.toHaveBeenCalled();
    expect(harness.session.status).toBe('error');
  });

  it('rejects a malformed passwordHash before opening a socket', async () => {
    const connectRelay = vi.fn(async () => {
      throw new Error('should not connect');
    });
    const harness = makeHarness({
      config: { password: undefined, passwordHash: 'not-base64' },
      deps: { connectRelay },
    });

    await expect(harness.session.connect()).rejects.toMatchObject({
      code: 'invalid-config',
    });
    expect(connectRelay).not.toHaveBeenCalled();
    expect(harness.session.status).toBe('error');
  });

  it('connects with a pre-hashed h1 and sends the same wire bytes', async () => {
    const h1 = h1Base64('secret', 'salt');
    const harness = makeHarness({
      config: { password: undefined, passwordHash: { hash: h1, salt: 'salt' } },
    });
    const promise = harness.session.connect();
    harness.connection.push({ hash: { salt: 'salt', challenge: 'challenge' } });
    await waitForLoginRequest(harness.connection);

    const request = harness.connection.sent.find(
      (message) => message.login_request,
    )!.login_request!;
    expect(Array.from(request.password!)).toEqual(
      Array.from(challengeResponseFromHash(hashPassword('secret', 'salt'), 'challenge')),
    );
    expect(Array.from(request.password!)).toEqual(
      Array.from(challengeResponse('secret', 'salt', 'challenge')),
    );
    expect(
      harness.statuses.some((event) => event.status === 'password-required'),
    ).toBe(false);

    harness.connection.push(peerInfoPayload());
    await promise;
  });

  it('prompts on an initial hash salt mismatch without sending a login request', async () => {
    const h1 = h1Base64('secret', 'salt');
    const harness = makeHarness({
      config: { password: undefined, passwordHash: { hash: h1, salt: 'other' } },
    });
    const promise = harness.session.connect();
    harness.connection.push({ hash: { salt: 'salt', challenge: 'challenge' } });

    await waitFor(
      () =>
        harness.statuses.some(
          (event) =>
            event.status === 'password-required' &&
            event.detail === PASSWORD_SALT_MISMATCH_DETAIL,
        ),
      1000,
    );
    expect(
      harness.connection.sent.some((message) => message.login_request),
    ).toBe(false);

    const login = harness.session.login({ hash: h1, salt: 'salt' });
    await waitForLoginRequest(harness.connection);
    harness.connection.push(peerInfoPayload());
    await login;
    await promise;
  });

  it('rejects a retry hash with a mismatched salt and can still log in', async () => {
    const h1 = h1Base64('secret', 'salt');
    const harness = makeHarness({ config: { password: undefined } });
    const promise = harness.session.connect();
    harness.connection.push({ hash: { salt: 'salt', challenge: 'challenge' } });
    await waitFor(
      () =>
        harness.statuses.some(
          (event) => event.status === 'password-required',
        ),
      1000,
    );

    await expect(
      harness.session.login({ hash: h1, salt: 'other' }),
    ).rejects.toMatchObject({ code: 'invalid-config' });
    expect(
      harness.connection.sent.some((message) => message.login_request),
    ).toBe(false);

    const login = harness.session.login({ hash: h1, salt: 'salt' });
    await waitForLoginRequest(harness.connection);
    harness.connection.push(peerInfoPayload());
    await login;
    await promise;
  });

  it('calls serverKeyProvider on every connect and passes each key to connectRelay', async () => {
    const keys: (string | undefined)[] = [];
    const connections: FakeConnection[] = [];
    let calls = 0;
    const harness = makeHarness({
      config: {
        serverKeyProvider: () => {
          calls += 1;
          return calls === 1 ? 'key-1' : 'key-2';
        },
      },
      deps: {
        connectRelay: async (options: RendezvousConnectOptions) => {
          options.onSecuring?.();
          keys.push(options.serverKey);
          const connection = new FakeConnection();
          connections.push(connection);
          return connection;
        },
      },
    });

    const first = harness.session.connect();
    await waitFor(() => connections.length === 1, 1000);
    completeFakeLogin(connections[0]!);
    await first;

    harness.session.disconnect();
    const second = harness.session.connect();
    await waitFor(() => connections.length === 2, 1000);
    completeFakeLogin(connections[1]!);
    await second;

    expect(keys).toEqual(['key-1', 'key-2']);
  });

  it('aborts while resolving the server key without opening a socket', async () => {
    const connectRelay = vi.fn(async () => {
      throw new Error('should not connect');
    });
    const harness = makeHarness({
      config: { serverKeyProvider: () => new Promise<string>(() => {}) },
      deps: { connectRelay },
    });
    const controller = new AbortController();
    const promise = harness.session.connect(controller.signal);
    controller.abort();

    await expect(promise).rejects.toMatchObject({ code: 'aborted' });
    expect(connectRelay).not.toHaveBeenCalled();
    expect(harness.session.status).toBe('disconnected');
    expect(harness.errors).toEqual([]);
  });

  it('fails closed when serverKeyProvider throws', async () => {
    const connectRelay = vi.fn(async () => {
      throw new Error('should not connect');
    });
    const harness = makeHarness({
      config: {
        serverKeyProvider: () => {
          throw new Error('nope');
        },
      },
      deps: { connectRelay },
    });

    await expect(harness.session.connect()).rejects.toMatchObject({
      code: 'server-key-missing',
    });
    expect(connectRelay).not.toHaveBeenCalled();
    expect(harness.session.status).toBe('error');
  });

  it('fails closed on an invalid serverKeyVerifier before opening a socket', async () => {
    const connectRelay = vi.fn(async () => {
      throw new Error('should not connect');
    });
    const harness = makeHarness({
      config: {
        serverKeyVerifier: { publicKey: 'bad', verifier: 'bad' },
      },
      deps: { connectRelay },
    });

    await expect(harness.session.connect()).rejects.toMatchObject({
      code: 'server-key-invalid',
    });
    expect(connectRelay).not.toHaveBeenCalled();
    expect(harness.session.status).toBe('error');
  });

  it('aborts a pending connect as disconnected without an error event', async () => {
    const harness = makeHarness();
    const controller = new AbortController();
    const promise = harness.session.connect(controller.signal);
    controller.abort();
    await expect(promise).rejects.toMatchObject({ code: 'aborted' });
    expect(harness.session.status).toBe('disconnected');
    expect(harness.errors).toEqual([]);
  });

  it('maps a connect failure to the error status and error event', async () => {
    const failure = new RustDeskError('peer-offline', 'Offline');
    const harness = makeHarness({
      deps: {
        connectRelay: async () => {
          throw failure;
        },
      },
    });
    await expect(harness.session.connect()).rejects.toBe(failure);
    expect(harness.session.status).toBe('error');
    expect(harness.errors).toEqual([failure]);
    expect(harness.statuses.map((event) => event.status)).toEqual([
      'connecting',
      'error',
    ]);
  });

  it('disconnects cleanly and dispose returns to idle', async () => {
    const harness = makeHarness();
    await connect(harness);

    harness.session.disconnect();
    expect(harness.session.status).toBe('disconnected');
    expect(harness.connection.closed).toBe(true);

    await harness.session.dispose();
    expect(harness.session.status).toBe('idle');
    await expect(harness.session.connect()).rejects.toMatchObject({
      code: 'aborted',
    });
  });

  it('disposes a pending connect and is idempotent', async () => {
    const harness = makeHarness();
    const promise = harness.session.connect();
    await harness.session.dispose();
    await expect(promise).rejects.toMatchObject({ code: 'aborted' });
    expect(harness.session.status).toBe('idle');
    expect(harness.connection.closed).toBe(true);

    await harness.session.dispose();
    await expect(harness.session.connect()).rejects.toMatchObject({
      code: 'aborted',
    });
  });

  it('reconnects after disconnect without stale state', async () => {
    const first = new FakeConnection();
    const second = new FakeConnection();
    let calls = 0;
    const harness = makeHarness({
      connection: first,
      deps: {
        connectRelay: async (options: RendezvousConnectOptions) => {
          options.onSecuring?.();
          calls += 1;
          return calls === 1 ? first : second;
        },
      },
    });
    await connect(harness);
    harness.connection.push({
      clipboard: {
        format: 0,
        compress: false,
        content: new TextEncoder().encode('same'),
      },
    });
    await waitFor(() => harness.clipboards.length === 1, 1000);
    expect(harness.session.sendText('same')).toBe(false);

    harness.session.disconnect();
    await waitFor(() => first.closed, 1000);
    const reconnecting = harness.session.connect();
    second.push({ hash: { salt: 'salt2', challenge: 'challenge2' } });
    second.push(peerInfoPayload());
    await reconnecting;

    expect(harness.session.status).toBe('connected');
    expect(harness.session.sendText('same')).toBe(true);
    expect(
      harness.statuses.map((event) => event.status),
    ).toEqual(
      expect.arrayContaining(['disconnected', 'connecting', 'connected']),
    );
  });

  it('binds viewer inputs, syncs origins/platform and applies read-only', async () => {
    const harness = makeHarness();
    await connect(harness);
    const mouse = { setEnabled: vi.fn(), setOrigin: vi.fn() };
    const keyboard = { setEnabled: vi.fn(), setPlatform: vi.fn() };
    const touch = { setEnabled: vi.fn(), setOrigin: vi.fn() };
    harness.session.bindInputs({ mouse, keyboard, touch });
    expect(mouse.setEnabled).toHaveBeenLastCalledWith(true);
    expect(mouse.setOrigin).toHaveBeenLastCalledWith({ x: 0, y: 0 });
    expect(touch.setOrigin).toHaveBeenLastCalledWith({ x: 0, y: 0 });
    expect(keyboard.setPlatform).toHaveBeenLastCalledWith('Linux');

    harness.session.switchDisplay(1);
    expect(mouse.setOrigin).toHaveBeenLastCalledWith({ x: 1920, y: 0 });

    harness.session.setReadOnly(true);
    expect(mouse.setEnabled).toHaveBeenLastCalledWith(false);
    expect(harness.session.sendText('blocked')).toBe(false);
  });

  it('turns a stale read timeout into an error state', async () => {
    const harness = makeHarness();
    await connect(harness);
    harness.connection.fail(
      new RustDeskError('timeout', 'No WebSocket message within 30000 ms'),
    );
    await waitFor(() => harness.session.status === 'error', 1000);
    expect(harness.errors.at(-1)?.code).toBe('timeout');
  });

  it('routes TestDelay, video acks, permissions and clipboard text', async () => {
    const harness = makeHarness();
    await connect(harness);

    harness.connection.push({
      test_delay: { time: 123, from_client: false },
    });
    await waitFor(
      () =>
        harness.connection.sent.some(
          (payload) =>
            payload.test_delay?.time === 123 &&
            payload.test_delay.from_client === false,
        ),
      1000,
    );

    harness.connection.push({
      video_frame: {
        vp9s: { frames: [{ key: true, data: new Uint8Array([1, 2]) }] },
      },
    });
    await waitFor(
      () =>
        harness.connection.sent.some(
          (payload) => payload.misc?.video_received === true,
        ),
      1000,
    );

    harness.connection.push({
      misc: {
        permission_info: {
          permission: PermissionInfo_Permission.Keyboard,
          enabled: false,
        },
      },
    });
    await waitFor(() => harness.permissions.length === 1, 1000);
    expect(harness.permissions[0]?.policy.mouse).toBe(false);
    expect(harness.errors.map((error) => error.code)).toEqual([
      'no-permission',
    ]);

    harness.connection.push({
      clipboard: {
        format: 0,
        compress: false,
        content: new TextEncoder().encode('remote text'),
      },
    });
    await waitFor(() => harness.clipboards.length === 1, 1000);
    expect(harness.clipboards[0]).toEqual({
      text: 'remote text',
      copied: false,
    });

    expect(harness.session.sendText('blocked')).toBe(false);
    harness.connection.push({
      misc: {
        permission_info: {
          permission: PermissionInfo_Permission.Keyboard,
          enabled: true,
        },
      },
    });
    await waitFor(() => harness.permissions.length === 2, 1000);
    expect(harness.session.sendText('local text')).toBe(true);
    expect(
      harness.connection.sent.some(
        (payload) => payload.clipboard?.content?.length === 10,
      ),
    ).toBe(true);
  });

  it('gates raw sendMouse/sendKey on the permission policy', async () => {
    const harness = makeHarness();
    await connect(harness);
    const mouse = Message.fromPartial({
      mouse_event: { mask: 9, x: 12, y: 34, modifiers: [] },
    }).mouse_event!;
    const key = Message.fromPartial({
      key_event: {
        chr: 65,
        mode: KeyboardMode.Map,
        down: true,
        press: false,
        modifiers: [],
      },
    }).key_event!;

    harness.session.sendMouse(mouse);
    harness.session.sendKey(key);
    expect(
      harness.connection.sent.some(
        (payload) => payload.mouse_event !== undefined,
      ),
    ).toBe(true);
    expect(
      harness.connection.sent.some(
        (payload) => payload.key_event !== undefined,
      ),
    ).toBe(true);

    harness.connection.push({
      misc: {
        permission_info: {
          permission: PermissionInfo_Permission.Keyboard,
          enabled: false,
        },
      },
    });
    await waitFor(
      () => !harness.session.permissions.policy.mouse,
      1000,
    );
    const sent = harness.connection.sent.length;
    harness.session.sendMouse(mouse);
    harness.session.sendKey(key);
    expect(harness.connection.sent).toHaveLength(sent);
  });

  it('sends a post-login heartbeat and measures TestDelay latency', async () => {
    const harness = makeHarness({
      deps: { heartbeatIntervalMs: 15 },
    });
    await connect(harness);
    await waitFor(
      () =>
        harness.connection.sent.some(
          (payload) => payload.test_delay?.from_client === true,
        ),
      1000,
    );
    const sentAt = Date.now() - 20;
    harness.connection.push({
      test_delay: { time: sentAt, from_client: true },
    });
    await waitFor(() => harness.session.latencyMs >= 10, 1000);
    expect(harness.session.latencyMs).toBeLessThan(1000);
  });

  it('reports peer close and non-VP9 frames', async () => {
    const harness = makeHarness();
    await connect(harness);

    harness.connection.push({ video_frame: { display: 0 } });
    await waitFor(
      () => harness.errors.some((error) => error.code === 'unsupported-codec'),
      1000,
    );

    harness.connection.push({ misc: { close_reason: 'bye' } });
    await waitFor(
      () => harness.session.status === 'disconnected',
      1000,
    );
    expect(harness.statuses.at(-1)).toMatchObject({
      status: 'disconnected',
      detail: 'bye',
    });
  });

  it('validates display switches and emits peerInfo updates', async () => {
    const harness = makeHarness();
    await connect(harness);
    expect(harness.peerInfos).toHaveLength(1);

    harness.session.switchDisplay(1);
    expect(harness.session.currentDisplay).toBe(1);
    expect(harness.peerInfos.at(-1)?.currentDisplay).toBe(1);
    expect(
      harness.connection.sent.some(
        (payload) => payload.misc?.switch_display?.display === 1,
      ),
    ).toBe(true);

    const sentCount = harness.connection.sent.length;
    harness.session.switchDisplay(9);
    expect(harness.connection.sent).toHaveLength(sentCount);

    harness.connection.push({
      misc: { switch_display: { display: 0 } },
    });
    await waitFor(
      () => harness.session.currentDisplay === 0,
      1000,
    );
    expect(harness.peerInfos.at(-1)?.currentDisplay).toBe(0);

    harness.connection.push({
      peer_info: { displays: [DISPLAYS[0]!] },
    });
    await waitFor(
      () => harness.session.peerInfo?.displays.length === 1,
      1000,
    );
    expect(harness.session.currentDisplay).toBe(0);
  });

  it('asks the host to disable clipboard for read-only or disable-clipboard', async () => {
    for (const config of [{ readOnly: true }, { disableClipboard: true }]) {
      const harness = makeHarness({ config });
      await connect(harness);
      const request = harness.connection.sent.find(
        (payload) => payload.login_request !== undefined,
      )?.login_request;
      expect(request?.option?.disable_clipboard).toBe(
        OptionMessage_BoolOption.Yes,
      );
    }
  });

  it('emits securityDowngraded when the handshake falls back', async () => {
    const downgrade = new RustDeskError(
      'peer-signature-invalid',
      'Peer identity could not be verified',
    );
    const harness = makeHarness({
      connection: new FakeConnection(false, downgrade),
    });
    await connect(harness);
    expect(harness.downgrades).toEqual([downgrade]);
    expect(harness.session.status).toBe('connected');
  });

  it('drives the video sink and disposes the decoder after the pipeline', async () => {
    const frame = { width: 64, height: 64 };
    const decoder = {
      decode: vi.fn(async () => frame),
      recycle: vi.fn(),
      rebuild: vi.fn(async () => undefined),
      dispose: vi.fn(),
    };
    const draw = vi.fn((_frame: unknown, release: () => void) => release());
    const sink: VideoSink = { draw };
    const createDecoder = vi.fn(async () => decoder);
    const harness = makeHarness({
      config: { assetBaseUrl: '/assets/' },
      deps: { createDecoder },
    });
    await connect(harness);
    harness.session.setVideoSink(sink);
    await waitFor(() => createDecoder.mock.calls.length === 1, 1000);
    expect(createDecoder).toHaveBeenCalledWith({
      assetBaseUrl: '/assets/',
    });

    harness.connection.push({
      video_frame: {
        vp9s: { frames: [{ key: true, data: new Uint8Array([1, 2]) }] },
      },
    });
    await waitFor(() => draw.mock.calls.length === 1, 2000);
    expect(decoder.decode).toHaveBeenCalled();

    await harness.session.dispose();
    expect(decoder.dispose).toHaveBeenCalledTimes(1);
  });

  it('forwards a forced decoder SIMD choice', async () => {
    const frame = { width: 64, height: 64 };
    const decoder = {
      decode: vi.fn(async () => frame),
      recycle: vi.fn(),
      rebuild: vi.fn(async () => undefined),
      dispose: vi.fn(),
    };
    const createDecoder = vi.fn(async () => decoder);
    const harness = makeHarness({
      config: { assetBaseUrl: '/assets/', decoderSimd: false },
      deps: { createDecoder },
    });
    await connect(harness);
    harness.session.setVideoSink({ draw: vi.fn() });
    await waitFor(() => createDecoder.mock.calls.length === 1, 1000);
    expect(createDecoder).toHaveBeenCalledWith({
      assetBaseUrl: '/assets/',
      simd: false,
    });
  });

  it('returns working unsubscribe functions and swallows listener errors', async () => {
    const harness = makeHarness();
    const seen: string[] = [];
    const off = harness.session.on('status', (event) => {
      seen.push(event.status);
    });
    off();
    harness.session.on('status', () => {
      throw new Error('host listener boom');
    });
    await connect(harness);
    expect(seen).toEqual([]);
    expect(harness.session.status).toBe('connected');
  });
});

describe('RustDeskSession screenshots', () => {
  async function connected(
    config: Partial<RustDeskSessionConfig> = {},
    info?: ReturnType<typeof peerInfoPayload>,
  ): Promise<Harness> {
    const harness = makeHarness({ config });
    const promise = harness.session.connect();
    completeFakeLogin(harness.connection, info);
    await promise;
    return harness;
  }

  function screenshotRequest(harness: Harness): {
    display?: number;
    sid?: string;
  } {
    const message = harness.connection.sent.find((value) =>
      Boolean(value.screenshot_request),
    );
    if (!message?.screenshot_request) {
      throw new Error('no screenshot request was sent');
    }
    return message.screenshot_request;
  }

  it('round-trips a protocol screenshot as a PNG Blob', async () => {
    const harness = await connected();
    const pending = harness.session.takeScreenshot();
    await waitFor(() => harness.connection.sent.some((m) => m.screenshot_request), 1000);
    const request = screenshotRequest(harness);
    expect(request.display).toBe(0);
    expect(request.sid).toBeTruthy();

    const data = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
    harness.connection.push({
      screenshot_response: { sid: request.sid!, data },
    });
    const blob = await pending;
    expect(blob.type).toBe('image/png');
    expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual([
      0x89, 0x50, 0x4e, 0x47,
    ]);
  });

  it('maps peer messages and empty data to peer-error', async () => {
    const harness = await connected();
    const first = harness.session.takeScreenshot();
    await waitFor(() => harness.connection.sent.some((m) => m.screenshot_request), 1000);
    harness.connection.push({
      screenshot_response: { sid: screenshotRequest(harness).sid!, msg: 'busy' },
    });
    await expect(first).rejects.toMatchObject({
      code: 'peer-error',
      message: 'busy',
    });

    const second = harness.session.takeScreenshot();
    await waitFor(
      () =>
        harness.connection.sent.filter((m) => m.screenshot_request).length >= 2,
      1000,
    );
    const requests = harness.connection.sent.filter((m) => m.screenshot_request);
    const latest = requests.at(-1)!;
    harness.connection.push({
      screenshot_response: { sid: latest.screenshot_request!.sid!, data: new Uint8Array() },
    });
    await expect(second).rejects.toMatchObject({ code: 'peer-error' });
  });

  it('times out and cleans the pending request', async () => {
    const harness = await connected();
    await expect(
      harness.session.takeScreenshot({ timeoutMs: 10 }),
    ).rejects.toMatchObject({ code: 'timeout' });
  });

  it('rejects unsupported peers, missing sessions and bad displays', async () => {
    const idle = makeHarness();
    await expect(idle.session.takeScreenshot()).rejects.toMatchObject({
      code: 'invalid-state',
    });

    const info = peerInfoPayload();
    info.login_response!.peer_info!.version = '1.3.9';
    const old = await connected({}, info);
    expect(old.session.screenshotSupported).toBe(false);
    await expect(old.session.takeScreenshot()).rejects.toMatchObject({
      code: 'unsupported-version',
    });

    const harness = await connected();
    expect(harness.session.screenshotSupported).toBe(true);
    await expect(
      harness.session.takeScreenshot({ display: 9 }),
    ).rejects.toMatchObject({ code: 'invalid-config' });
  });

  it('resolves concurrent requests out of order', async () => {
    const harness = await connected();
    const first = harness.session.takeScreenshot();
    const second = harness.session.takeScreenshot();
    await waitFor(
      () =>
        harness.connection.sent.filter((m) => m.screenshot_request).length >= 2,
      1000,
    );
    const requests = harness.connection.sent
      .filter((m) => m.screenshot_request)
      .map((m) => m.screenshot_request!);
    harness.connection.push({
      screenshot_response: { sid: requests[1]!.sid!, data: Uint8Array.from([2]) },
    });
    harness.connection.push({
      screenshot_response: { sid: requests[0]!.sid!, data: Uint8Array.from([1]) },
    });
    expect(Array.from(new Uint8Array(await (await second).arrayBuffer()))).toEqual([2]);
    expect(Array.from(new Uint8Array(await (await first).arrayBuffer()))).toEqual([1]);
  });

  it('rejects pending screenshots on disconnect and dispose', async () => {
    const harness = await connected();
    const first = harness.session.takeScreenshot();
    await waitFor(() => harness.connection.sent.some((m) => m.screenshot_request), 1000);
    harness.session.disconnect();
    await expect(first).rejects.toMatchObject({ code: 'connection-lost' });

    const secondHarness = await connected();
    const second = secondHarness.session.takeScreenshot();
    await waitFor(
      () => secondHarness.connection.sent.some((m) => m.screenshot_request),
      1000,
    );
    await secondHarness.session.dispose();
    await expect(second).rejects.toMatchObject({ code: 'aborted' });
  });
});
