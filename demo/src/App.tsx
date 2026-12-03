/**
 * P4-4 demo: the embeddable viewer behind a small connection form.
 *
 * Non-credential fields are remembered in localStorage; the password stays in
 * React state only. Hash mode posts { serverKey, password, salt } to the
 * dev/preview-only `/api/rustdesk/credential` endpoint, which returns
 * `{ passwordHash, serverKeyVerifier }` (h1 + a fresh signed envelope). The
 * fetched credential stays in React state and is shown in read-only fields and
 * the generated snippet. Submitting mounts a fresh <RustDeskViewer>
 * (lazy-loaded, so the form does not pay for the protocol/renderer graph) with
 * a snapshot of the form; "Change settings" unmounts/disposes it.
 */
import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import type {
  RustDeskViewerModule,
  RustDeskViewerRef,
} from 'rustdesk-web-react';
import type {
  PeerInfo,
  RustDeskSessionConfig,
  RustDeskStatusEvent,
} from 'rustdesk-web-react/core';
import type { RecordingModuleApi } from 'rustdesk-web-react/modules/recording';
import type { ScreenshotModuleApi } from 'rustdesk-web-react/modules/screenshot';

const env = import.meta.env;
const STATIC_DEMO = env.VITE_RD_STATIC_DEMO === '1';
const STORAGE_KEY = 'rustdesk-web-react.demo.form.v1';
const CAPTURE_STORAGE_KEY = 'rustdesk-web-react.demo.capture.v1';
const PERSIST_STORAGE_KEY = 'rustdesk-web-react.demo.persist.v1';

interface CapturePrefs {
  screenshot: boolean;
  recording: boolean;
  /** Built-in viewer toolbar buttons; false = external demo buttons + API. */
  builtInControls: boolean;
}

const DEFAULT_CAPTURE_PREFS: CapturePrefs = {
  screenshot: true,
  recording: true,
  builtInControls: true,
};
/** Base-aware default so the Pages subpath loads the copied decoder assets. */
const DEFAULT_ASSET_BASE = `${env.BASE_URL}rustdesk-assets/`;

type CredentialMode = 'password' | 'hash';
type RelayMode = 'server' | 'url';

const FIELD_KEYS = [
  'credentialMode',
  'server',
  'serverKey',
  'salt',
  'relayMode',
  'relayServer',
  'relayUrl',
  'id',
  'assetBaseUrl',
] as const;
type FormField = (typeof FIELD_KEYS)[number];
type FormValues = Record<FormField, string>;

const RustDeskViewer = lazy(() =>
  import('rustdesk-web-react').then((module) => ({
    default: module.RustDeskViewer,
  })),
);

/** Demo form → dynamic subpath imports; unchecked modules stay unloaded. */
async function loadCaptureModules(
  prefs: CapturePrefs,
): Promise<readonly RustDeskViewerModule<any>[]> {
  const modules: RustDeskViewerModule<any>[] = [];
  if (prefs.screenshot) {
    const { createScreenshotModule } = await import(
      'rustdesk-web-react/modules/screenshot'
    );
    modules.push(
      createScreenshotModule({ controls: prefs.builtInControls }),
    );
  }
  if (prefs.recording) {
    const { createRecordingModule } = await import(
      'rustdesk-web-react/modules/recording'
    );
    modules.push(
      createRecordingModule({ controls: prefs.builtInControls }),
    );
  }
  return modules;
}

function environmentDefaults(): FormValues {
  return {
    credentialMode:
      !STATIC_DEMO && env.VITE_RD_CREDENTIAL_MODE === 'hash'
        ? 'hash'
        : 'password',
    server: env.VITE_RD_SERVER ?? '',
    serverKey: env.VITE_RD_KEY ?? '',
    salt: STATIC_DEMO ? '' : env.VITE_RD_SALT ?? '',
    relayMode: env.VITE_RD_RELAY_URL ? 'url' : 'server',
    relayServer: env.VITE_RD_RELAY ?? '',
    relayUrl: env.VITE_RD_RELAY_URL ?? '',
    id: env.VITE_RD_ID ?? '',
    assetBaseUrl: STATIC_DEMO
      ? DEFAULT_ASSET_BASE
      : env.VITE_RD_ASSET_BASE ?? '',
  };
}

function modeFromValue(value: string): CredentialMode {
  return value === 'hash' ? 'hash' : 'password';
}

/**
 * `?simd=0` / `?simd=1` forces the VP9 decoder path. Used by the P5 real-device
 * checklist to cover the non-SIMD build on devices that support SIMD.
 */
function decoderSimdFromUrl(): boolean | undefined {
  if (typeof window === 'undefined') return undefined;
  const value = new URLSearchParams(window.location.search).get('simd');
  if (value === '0') return false;
  if (value === '1') return true;
  return undefined;
}

/** The explicit opt-in flag; absent/false means nothing is saved. */
function loadRememberFields(): boolean {
  try {
    return localStorage.getItem(PERSIST_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/** Env values are first-run defaults; saved non-password fields win when opted in. */
function loadForm(): FormValues {
  const values = environmentDefaults();
  if (!loadRememberFields()) return values;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return values;
    const saved: unknown = JSON.parse(raw);
    if (!saved || typeof saved !== 'object') return values;
    for (const field of FIELD_KEYS) {
      const value = (saved as Record<string, unknown>)[field];
      if (typeof value === 'string') values[field] = value;
    }
    values.credentialMode = modeFromValue(values.credentialMode);
    values.relayMode = values.relayMode === 'url' ? 'url' : 'server';
  } catch {
    // Private mode or a corrupt/old value: fall back to env defaults.
  }
  return values;
}

/** Remove every demo preference, including capture module choices. */
function clearDemoStorage(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(CAPTURE_STORAGE_KEY);
    localStorage.removeItem(PERSIST_STORAGE_KEY);
  } catch {
    // Persistence is a convenience; never block the form.
  }
}

/** FIELD_KEYS is the allow-list; the password is not part of FormValues. */
function saveForm(values: FormValues, remember: boolean): void {
  if (!remember) {
    clearDemoStorage();
    return;
  }
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(
        Object.fromEntries(FIELD_KEYS.map((field) => [field, values[field]])),
      ),
    );
    localStorage.setItem(PERSIST_STORAGE_KEY, '1');
  } catch {
    // Persistence is a convenience; never block connecting.
  }
}

function loadCapturePrefs(remember: boolean): CapturePrefs {
  if (!remember) return { ...DEFAULT_CAPTURE_PREFS };
  try {
    const raw = localStorage.getItem(CAPTURE_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_CAPTURE_PREFS };
    const saved: unknown = JSON.parse(raw);
    if (!saved || typeof saved !== 'object') {
      return { ...DEFAULT_CAPTURE_PREFS };
    }
    const value = saved as Record<string, unknown>;
    return {
      screenshot:
        typeof value.screenshot === 'boolean'
          ? value.screenshot
          : DEFAULT_CAPTURE_PREFS.screenshot,
      recording:
        typeof value.recording === 'boolean'
          ? value.recording
          : DEFAULT_CAPTURE_PREFS.recording,
      builtInControls:
        typeof value.builtInControls === 'boolean'
          ? value.builtInControls
          : DEFAULT_CAPTURE_PREFS.builtInControls,
    };
  } catch {
    return { ...DEFAULT_CAPTURE_PREFS };
  }
}

function saveCapturePrefs(prefs: CapturePrefs): void {
  try {
    localStorage.setItem(CAPTURE_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Persistence is a convenience; never block the demo.
  }
}

function normalized(values: FormValues): FormValues {
  return Object.fromEntries(
    FIELD_KEYS.map((field) => [field, values[field].trim()]),
  ) as FormValues;
}

interface HashCredential {
  passwordHash: string;
  publicKey: string;
  verifier: string;
}

function viewerExample(
  values: FormValues,
  mode: CredentialMode,
  hashCredential: HashCredential | null,
  capturePrefs: CapturePrefs,
): string {
  const server = values.server || 'rd.example.com';
  const id = values.id || '123456789';
  const moduleImports: string[] = [];
  const moduleEntries: string[] = [];
  const controlsOption = capturePrefs.builtInControls
    ? 'controls: true'
    : 'controls: false';
  if (capturePrefs.screenshot) {
    moduleImports.push(
      "import { createScreenshotModule } from 'rustdesk-web-react/modules/screenshot';",
    );
    moduleEntries.push(`createScreenshotModule({ ${controlsOption} })`);
  }
  if (capturePrefs.recording) {
    moduleImports.push(
      "import { createRecordingModule } from 'rustdesk-web-react/modules/recording';",
    );
    moduleEntries.push(`createRecordingModule({ ${controlsOption} })`);
  }
  const lines = [
    "import { RustDeskViewer } from 'rustdesk-web-react';",
    ...moduleImports,
    '',
    'export function RemotePanel() {',
    '  return (',
    '    <RustDeskViewer',
    `      server={${JSON.stringify(server)}}`,
  ];

  if (mode === 'hash') {
    const publicKey =
      hashCredential?.publicKey || '<verifier Ed25519 public key>';
    const verifier =
      hashCredential?.verifier || '<base64 signature || message>';
    const passwordHash =
      hashCredential?.passwordHash ||
      '<base64 SHA256(password || salt)>';
    lines.push(
      '      serverKeyVerifier={{',
      `        publicKey: ${JSON.stringify(publicKey)},`,
      `        verifier: ${JSON.stringify(verifier)},`,
      '      }}',
      `      passwordHash={${JSON.stringify(passwordHash)}}`,
    );
  } else {
    lines.push(
      `      serverKey={${JSON.stringify(values.serverKey || '<hbbs base64 public key>')}}`,
      '      password="<device password>"',
    );
  }

  if (values.relayMode === 'url') {
    if (values.relayUrl) {
      lines.push(`      relayUrl={${JSON.stringify(values.relayUrl)}}`);
    }
  } else if (values.relayServer) {
    lines.push(`      relayServer={${JSON.stringify(values.relayServer)}}`);
  }
  lines.push(`      id={${JSON.stringify(id)}}`);
  if (values.assetBaseUrl) {
    lines.push(
      `      assetBaseUrl={${JSON.stringify(values.assetBaseUrl)}}`,
    );
  }
  if (moduleEntries.length > 0) {
    lines.push('      modules={[');
    for (const entry of moduleEntries) {
      lines.push(`        ${entry},`);
    }
    lines.push('      ]}');
  }
  lines.push('      autoConnect', '    />', '  );', '}', '');
  return lines.join('\n');
}

function optional(value: string): string | undefined {
  return value === '' ? undefined : value;
}

interface DemoFieldProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: 'text' | 'password';
  placeholder?: string;
  autoComplete?: string;
  readOnly?: boolean;
  hint?: ReactNode;
}

function DemoField({
  id,
  label,
  value,
  onChange,
  type = 'text',
  placeholder,
  autoComplete,
  readOnly = false,
  hint,
}: DemoFieldProps) {
  return (
    <label className="demo-field" htmlFor={id}>
      <span>{label}</span>
      <input
        id={id}
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        autoComplete={autoComplete}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        readOnly={readOnly}
      />
      {hint ? <span className="demo-field-hint">{hint}</span> : null}
    </label>
  );
}

interface DemoTextareaProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  rows?: number;
  readOnly?: boolean;
}

function DemoTextarea({
  id,
  label,
  value,
  onChange,
  placeholder,
  rows = 3,
  readOnly = false,
}: DemoTextareaProps) {
  return (
    <label className="demo-field" htmlFor={id}>
      <span>{label}</span>
      <textarea
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        rows={rows}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        readOnly={readOnly}
      />
    </label>
  );
}

function StaticDemoPrivacyNotice() {
  return (
    <aside
      className="demo-privacy"
      role="note"
      aria-label="Privacy and security"
    >
      <p>
        <strong>Privacy:</strong> This demo runs entirely in your browser, with
        no backend and no analytics. By default it saves no form data: nothing
        is written to localStorage, sessionStorage, the URL, or logs, and all
        fields reset when you reload or close the tab. You may explicitly opt
        in to “Remember non-password fields”, which stores only the non-secret
        form values (server, key, relay, device id and capture choices) in
        localStorage; the password and fetched hash/verifier are never stored.
        Your password is used only in this tab to compute the login response
        for the RustDesk server you enter and is never sent to us or any third
        party; the login response goes only to that server and its relay.
      </p>
      <p>
        This page is served over HTTPS, so it can only connect to{' '}
        <code>wss://</code> endpoints. For <code>ws://</code> LAN servers, run
        the demo locally. Hash/verifier credential mode requires a host backend
        and is not available in this public demo.
      </p>
      <p>
        Source (AGPL-3.0):{' '}
        <a
          href="https://github.com/caiguanhao/rustdesk-web-react"
          target="_blank"
          rel="noreferrer"
        >
          github.com/caiguanhao/rustdesk-web-react
        </a>
        {' · '}
        <a href={`${env.BASE_URL}notices/LICENSE`}>LICENSE</a>
        {' · '}
        <a href={`${env.BASE_URL}notices/THIRD_PARTY_NOTICES.md`}>
          third-party notices
        </a>
        .
      </p>
    </aside>
  );
}

export function App() {
  const [rememberFields, setRememberFields] = useState(loadRememberFields);
  const [form, setForm] = useState<FormValues>(loadForm);
  const [password, setPassword] = useState(
    () => (STATIC_DEMO ? '' : env.VITE_RD_PASSWORD ?? ''),
  );
  const [hashCredential, setHashCredential] =
    useState<HashCredential | null>(null);
  const [hashLoading, setHashLoading] = useState(false);
  const [hashError, setHashError] = useState<string | null>(null);
  const [capturePrefs, setCapturePrefs] = useState<CapturePrefs>(() =>
    loadCapturePrefs(rememberFields),
  );
  const [activeModules, setActiveModules] = useState<
    readonly RustDeskViewerModule<any>[]
  >([]);
  const [modulesLoading, setModulesLoading] = useState(false);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const viewerRef = useRef<RustDeskViewerRef>(null);
  const [active, setActive] = useState<RustDeskSessionConfig | null>(null);

  // Default mode promises "nothing is saved"; remove any legacy keys once.
  useEffect(() => {
    if (!rememberFields) clearDemoStorage();
  }, [rememberFields]);
  const mode = STATIC_DEMO ? 'password' : modeFromValue(form.credentialMode);
  const passwordLabel = STATIC_DEMO
    ? 'Password (not stored or logged; used only in this browser)'
    : mode === 'password'
      ? 'Password (leave empty to use the viewer prompt; not saved)'
      : 'Password (sent to the demo API to build h1; not saved)';
  const [status, setStatus] = useState<RustDeskStatusEvent>({
    status: 'idle',
  });
  const [peerInfo, setPeerInfo] = useState<PeerInfo | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const update = (field: keyof FormValues, value: string): void => {
    setForm((current) => ({ ...current, [field]: value }));
    setFormError(null);
    if (field === 'credentialMode') {
      setHashError(null);
    }
    if (field === 'serverKey' || field === 'salt') {
      setHashCredential(null);
      setHashError(null);
    }
  };

  const updatePassword = (value: string): void => {
    setPassword(value);
    setFormError(null);
    setHashCredential(null);
    setHashError(null);
  };

  const updateCapturePref = (
    key: keyof CapturePrefs,
    enabled: boolean,
  ): void => {
    setCapturePrefs((current) => {
      const next = { ...current, [key]: enabled };
      if (rememberFields) saveCapturePrefs(next);
      return next;
    });
  };

  const updateRememberFields = (enabled: boolean): void => {
    setRememberFields(enabled);
    if (enabled) {
      saveForm(normalized(form), true);
      saveCapturePrefs(capturePrefs);
    } else {
      clearDemoStorage();
    }
  };

  const prepareHashCredential = async (): Promise<void> => {
    if (STATIC_DEMO) return;
    const values = normalized(form);
    if (!values.serverKey) {
      setHashError('Server Key is required to build the verifier.');
      return;
    }
    if (password === '') {
      setHashError('Enter the device password first.');
      return;
    }
    if (!values.salt) {
      setHashError(
        'Password Salt is required. Copy salt = "..." from the controlled ' +
          "device's RustDesk.toml: macOS " +
          '~/Library/Preferences/com.carriez.RustDesk/RustDesk.toml; Linux ' +
          '~/.config/rustdesk/RustDesk.toml.',
      );
      return;
    }

    setHashLoading(true);
    setHashError(null);
    try {
      const response = await fetch('/api/rustdesk/credential', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          serverKey: values.serverKey,
          password,
          salt: values.salt,
        }),
      });
      const payload = (await response.json()) as {
        error?: string;
        passwordHash?: string;
        serverKeyVerifier?: { publicKey?: string; verifier?: string };
      };
      if (!response.ok) {
        throw new Error(payload.error || `HTTP ${response.status}`);
      }
      if (
        !payload.passwordHash ||
        !payload.serverKeyVerifier?.publicKey ||
        !payload.serverKeyVerifier.verifier
      ) {
        throw new Error('The demo API returned an incomplete credential.');
      }
      setHashCredential({
        passwordHash: payload.passwordHash,
        publicKey: payload.serverKeyVerifier.publicKey,
        verifier: payload.serverKeyVerifier.verifier,
      });
      setForm(values);
      saveForm(values, rememberFields);
    } catch (error) {
      setHashCredential(null);
      setHashError(
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      setHashLoading(false);
    }
  };

  const connect = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (modulesLoading) return;
    const values = normalized(form);
    if (STATIC_DEMO) {
      values.credentialMode = 'password';
      values.salt = '';
      values.assetBaseUrl = DEFAULT_ASSET_BASE;
    }
    const selectedMode = STATIC_DEMO
      ? 'password'
      : modeFromValue(values.credentialMode);
    if (!values.server || !values.id) {
      setFormError('Server and Device ID are required.');
      return;
    }
    if (selectedMode === 'hash' && !hashCredential) {
      setFormError(
        'Click "Get passwordHash + serverKeyVerifier" first.',
      );
      return;
    }
    saveForm(values, rememberFields);
    setForm(values);
    setFormError(null);
    setHashError(null);
    setCaptureError(null);
    setStatus({ status: 'connecting' });
    setPeerInfo(null);
    const decoderSimd = decoderSimdFromUrl();
    const relayMode: RelayMode =
      values.relayMode === 'url' ? 'url' : 'server';
    const base = {
      server: values.server,
      ...(relayMode === 'url'
        ? { relayUrl: optional(values.relayUrl) }
        : { relayServer: optional(values.relayServer) }),
      id: values.id,
      assetBaseUrl: optional(values.assetBaseUrl),
      ...(decoderSimd === undefined ? {} : { decoderSimd }),
    };
    const config: RustDeskSessionConfig =
      selectedMode === 'hash'
        ? {
            ...base,
            serverKeyVerifier: {
              publicKey: hashCredential!.publicKey,
              verifier: hashCredential!.verifier,
            },
            passwordHash: hashCredential!.passwordHash,
          }
        : {
            ...base,
            serverKey: optional(values.serverKey),
            password: password === '' ? undefined : password,
          };
    const prefs = { ...capturePrefs };
    setModulesLoading(true);
    setActiveModules([]);
    void (async () => {
      try {
        const modules = await loadCaptureModules(prefs);
        setActiveModules(modules);
        setActive(config);
        // The viewer's config snapshot keeps the credential; the form does not.
        setPassword('');
      } catch (error) {
        setStatus({ status: 'idle' });
        setFormError(
          error instanceof Error
            ? `Failed to load capture modules: ${error.message}`
            : 'Failed to load capture modules.',
        );
      } finally {
        setModulesLoading(false);
      }
    })();
  };

  const closeViewer = (): void => {
    setActive(null);
    setActiveModules([]);
    setCaptureError(null);
    setHashCredential(null);
    setHashError(null);
    setPassword('');
  };

  const captureErrorMessage = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

  const downloadCapture = async (blob: Blob): Promise<void> => {
    // Demonstrates the low-level `./capture` subpath as a lazy chunk.
    const { downloadBlob } = await import('rustdesk-web-react/capture');
    const mime = blob.type.split(';', 1)[0] ?? '';
    const extension =
      mime === 'video/mp4'
        ? 'mp4'
        : mime.startsWith('video/')
          ? 'webm'
          : mime === 'image/jpeg'
            ? 'jpg'
            : 'png';
    downloadBlob(blob, `rustdesk-demo-${Date.now()}.${extension}`);
  };

  const takeExternalScreenshot = async (): Promise<void> => {
    setCaptureError(null);
    try {
      const api =
        viewerRef.current?.getModuleApi<ScreenshotModuleApi>('screenshot');
      if (!api) throw new Error('Screenshot module is not ready yet.');
      await downloadCapture(await api.capture());
    } catch (error) {
      setCaptureError(captureErrorMessage(error));
    }
  };

  const startExternalRecording = (): void => {
    setCaptureError(null);
    try {
      const api =
        viewerRef.current?.getModuleApi<RecordingModuleApi>('recording');
      if (!api) throw new Error('Recording module is not ready yet.');
      api.start();
    } catch (error) {
      setCaptureError(captureErrorMessage(error));
    }
  };

  const stopExternalRecording = async (): Promise<void> => {
    setCaptureError(null);
    try {
      const api =
        viewerRef.current?.getModuleApi<RecordingModuleApi>('recording');
      if (!api) throw new Error('Recording module is not ready yet.');
      const blob = await api.stop();
      if (blob) await downloadCapture(blob);
    } catch (error) {
      setCaptureError(captureErrorMessage(error));
    }
  };

  return (
    <main className="demo">
      <header className="demo-header">
        <h1>rustdesk-web-react</h1>
        <p>Embed a RustDesk session in your own React admin.</p>
      </header>

      {STATIC_DEMO ? <StaticDemoPrivacyNotice /> : null}

      {active ? (
        <section className="viewer-panel">
          <div className="viewer-head">
            <span data-demo-status={status.status}>
              status: <strong>{status.status}</strong>
            </span>
            {peerInfo ? (
              <span className="viewer-peer">
                {peerInfo.username || 'unknown'}@{peerInfo.hostname} ·{' '}
                {peerInfo.platform} · RustDesk {peerInfo.version}
              </span>
            ) : null}
            <button
              id="rd-close"
              type="button"
              className="demo-button secondary"
              onClick={closeViewer}
            >
              Change settings
            </button>
          </div>
          <Suspense
            fallback={<p className="demo-note">Loading viewer…</p>}
          >
            <RustDeskViewer
              ref={viewerRef}
              {...active}
              autoConnect
              modules={activeModules}
              onStatusChange={setStatus}
              onPeerInfo={setPeerInfo}
            />
          </Suspense>
          {!capturePrefs.builtInControls &&
          (capturePrefs.screenshot || capturePrefs.recording) ? (
            <div className="demo-actions" data-demo-external-capture="">
              {capturePrefs.screenshot ? (
                <button
                  id="rd-external-screenshot"
                  type="button"
                  className="demo-button secondary"
                  onClick={() => void takeExternalScreenshot()}
                >
                  Screenshot (external)
                </button>
              ) : null}
              {capturePrefs.recording ? (
                <>
                  <button
                    id="rd-external-record"
                    type="button"
                    className="demo-button secondary"
                    onClick={startExternalRecording}
                  >
                    Start recording (external)
                  </button>
                  <button
                    id="rd-external-stop"
                    type="button"
                    className="demo-button secondary"
                    onClick={() => void stopExternalRecording()}
                  >
                    Stop and download
                  </button>
                </>
              ) : null}
            </div>
          ) : null}
          {captureError ? (
            <p className="demo-error" role="alert">
              {captureError}
            </p>
          ) : null}
        </section>
      ) : (
        <form className="demo-form" onSubmit={connect}>
          {STATIC_DEMO ? null : (
            <label className="demo-field" htmlFor="rd-credential-mode">
              <span>Credential mode</span>
              <select
                id="rd-credential-mode"
                value={form.credentialMode}
                onChange={(event) =>
                  update('credentialMode', event.target.value)
                }
              >
                <option value="password">Plaintext password</option>
                <option value="hash">
                  passwordHash + serverKeyVerifier
                </option>
              </select>
            </label>
          )}
          <DemoField
            id="rd-server"
            label="Server (host:port)"
            value={form.server}
            onChange={(value) => update('server', value)}
            placeholder={
              STATIC_DEMO ? 'your-hbbs.example.com:21116' : '127.0.0.1:12116'
            }
          />
          <DemoField
            id="rd-server-key"
            label={
              mode === 'password'
                ? 'Server Key (hbbs public key, base64; self-hosted)'
                : 'Server Key (hbbs public key; the demo API signs it into the verifier)'
            }
            value={form.serverKey}
            onChange={(value) => update('serverKey', value)}
          />
          <DemoField
            id="rd-password"
            label={passwordLabel}
            value={password}
            onChange={updatePassword}
            type="password"
            autoComplete="off"
          />
          {!STATIC_DEMO && mode === 'hash' ? (
            <>
              <DemoField
                id="rd-salt"
                label="Password Salt (peer Hash.salt; used to build h1)"
                value={form.salt}
                onChange={(value) => update('salt', value)}
                hint={
                  <>
                    On the controlled device, copy <code>salt = "..."</code>{' '}
                    from <code>RustDesk.toml</code>. macOS:{' '}
                    <code>
                      ~/Library/Preferences/com.carriez.RustDesk/RustDesk.toml
                    </code>
                    ; Linux: <code>~/.config/rustdesk/RustDesk.toml</code>.
                  </>
                }
              />
              <div className="demo-actions">
                <button
                  id="rd-get-credential"
                  type="button"
                  className="demo-button secondary"
                  onClick={() => void prepareHashCredential()}
                  disabled={hashLoading}
                >
                  {hashLoading
                    ? 'Preparing…'
                    : 'Get passwordHash + serverKeyVerifier'}
                </button>
                <span className="demo-note">
                  Calls the local demo API with the password; nothing is
                  persisted.
                </span>
              </div>
              {hashError ? (
                <p className="demo-error" role="alert">
                  {hashError}
                </p>
              ) : null}
              <DemoField
                id="rd-password-hash"
                label="Password Hash (returned by the demo API)"
                value={hashCredential?.passwordHash ?? ''}
                onChange={() => {}}
                readOnly
                placeholder="Fetched from /api/rustdesk/credential"
              />
              <DemoField
                id="rd-verifier-public-key"
                label="Verifier Public Key (returned by the demo API)"
                value={hashCredential?.publicKey ?? ''}
                onChange={() => {}}
                readOnly
                placeholder="Fetched from /api/rustdesk/credential"
              />
              <DemoTextarea
                id="rd-verifier"
                label="Verifier (returned by the demo API; contains the server key)"
                value={hashCredential?.verifier ?? ''}
                onChange={() => {}}
                readOnly
                rows={3}
                placeholder="Fetched from /api/rustdesk/credential"
              />
            </>
          ) : null}
          <div
            className="demo-field"
            role="radiogroup"
            aria-label="Relay override"
          >
            <span>Relay override</span>
            <div className="demo-radio-group">
              <label className="demo-radio">
                <input
                  type="radio"
                  name="rd-relay-mode"
                  value="server"
                  checked={form.relayMode !== 'url'}
                  onChange={() => update('relayMode', 'server')}
                />
                Relay Server (fallback)
              </label>
              <label className="demo-radio">
                <input
                  type="radio"
                  name="rd-relay-mode"
                  value="url"
                  checked={form.relayMode === 'url'}
                  onChange={() => update('relayMode', 'url')}
                />
                Relay URL (explicit override)
              </label>
            </div>
          </div>
          {form.relayMode === 'url' ? (
            <DemoField
              id="rd-relay-url"
              label="Relay URL (optional)"
              value={form.relayUrl}
              onChange={(value) => update('relayUrl', value)}
              placeholder="wss://rd.example.com/ws/relay"
              hint={
                <>
                  Always wins over <code>RelayResponse.relay_server</code>.
                  HTTPS pages require <code>wss://</code>.
                </>
              }
            />
          ) : (
            <DemoField
              id="rd-relay"
              label="Relay Server (optional)"
              value={form.relayServer}
              onChange={(value) => update('relayServer', value)}
              placeholder="empty uses RelayResponse / hbbs +3"
              hint={
                <>
                  Fallback only; if hbbs advertises{' '}
                  <code>relay_server</code>, that wins.
                </>
              }
            />
          )}
          <DemoField
            id="rd-id"
            label="Device ID"
            value={form.id}
            onChange={(value) => update('id', value)}
          />
          <div
            className="demo-field"
            role="group"
            aria-label="Capture modules"
          >
            <span>Capture modules (viewer toolbar)</span>
            <div className="demo-radio-group">
              <label className="demo-radio">
                <input
                  id="rd-module-screenshot"
                  type="checkbox"
                  checked={capturePrefs.screenshot}
                  onChange={(event) =>
                    updateCapturePref('screenshot', event.target.checked)
                  }
                />
                Screenshot (protocol-first, canvas fallback)
              </label>
              <label className="demo-radio">
                <input
                  id="rd-module-recording"
                  type="checkbox"
                  checked={capturePrefs.recording}
                  onChange={(event) =>
                    updateCapturePref('recording', event.target.checked)
                  }
                />
                Recording (video-only, MediaRecorder)
              </label>
            </div>
            <span className="demo-field-hint">
              Separate opt-in subpath modules. Unchecked modules are not
              imported into the page.
            </span>
          </div>
          <div
            className="demo-field"
            role="radiogroup"
            aria-label="Capture controls"
          >
            <span>Capture controls</span>
            <div className="demo-radio-group">
              <label className="demo-radio">
                <input
                  type="radio"
                  name="rd-capture-ui"
                  value="builtin"
                  checked={capturePrefs.builtInControls}
                  onChange={() => updateCapturePref('builtInControls', true)}
                />
                Built-in viewer toolbar buttons
              </label>
              <label className="demo-radio">
                <input
                  type="radio"
                  name="rd-capture-ui"
                  value="external"
                  checked={!capturePrefs.builtInControls}
                  onChange={() => updateCapturePref('builtInControls', false)}
                />
                External demo buttons (headless module API)
              </label>
            </div>
          </div>
          {STATIC_DEMO ? null : (
            <DemoField
              id="rd-asset-base"
              label="Asset Base URL (same-origin; empty uses the default)"
              value={form.assetBaseUrl}
              onChange={(value) => update('assetBaseUrl', value)}
              placeholder={DEFAULT_ASSET_BASE}
            />
          )}

          <div
            className="demo-field"
            role="radiogroup"
            aria-label="Browser storage"
          >
            <span>Browser storage</span>
            <div className="demo-radio-group">
              <label className="demo-radio">
                <input
                  type="radio"
                  name="rd-persist"
                  value="none"
                  checked={!rememberFields}
                  onChange={() => updateRememberFields(false)}
                />
                Nothing is saved in this browser; fields reset on reload.
              </label>
              <label className="demo-radio">
                <input
                  type="radio"
                  name="rd-persist"
                  value="local"
                  checked={rememberFields}
                  onChange={() => updateRememberFields(true)}
                />
                Remember non-password fields in localStorage.
              </label>
            </div>
            <span className="demo-field-hint">
              The password and fetched hash/verifier are never stored in either
              mode.
            </span>
          </div>

          {formError ? (
            <p className="demo-error" role="alert">
              {formError}
            </p>
          ) : null}

          <div className="demo-actions">
            <button
              id="rd-connect"
              type="submit"
              className="demo-button"
              disabled={modulesLoading}
            >
              {modulesLoading ? 'Loading modules…' : 'Connect'}
            </button>
            <span className="demo-note">
              {rememberFields
                ? 'Non-password fields are remembered in this browser. The password and fetched hash/verifier are never stored.'
                : 'Nothing is saved in this browser; fields reset on reload. The password is never stored.'}
            </span>
          </div>
        </form>
      )}

      <section className="demo-code-panel">
        <h2>Example: &lt;RustDeskViewer /&gt;</h2>
        <pre className="demo-code">
          <code>{viewerExample(form, mode, hashCredential, capturePrefs)}</code>
        </pre>
        <p className="demo-note">
          {STATIC_DEMO
            ? 'This static demo uses password mode only. The password stays a ' +
              'placeholder and is not saved.'
            : 'The password stays a placeholder. After “Get passwordHash + ' +
              'serverKeyVerifier”, hash mode shows the fetched values in the ' +
              'snippet; treat that snippet as a credential and do not share it.'}
        </p>
      </section>
    </main>
  );
}
