// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// The viewer must be renderable by a host's SSR pass: no effects run, so no
// session/socket, renderer or DOM access; the first paint is the idle shell.
vi.mock('yuv-canvas', async () => import('./mocks/fake-yuv-canvas'));

import { RustDeskViewer } from '../src/react/RustDeskViewer';
import { createRecordingModule } from '../src/react/modules/recording';
import { createScreenshotModule } from '../src/react/modules/screenshot';
import type { RustDeskViewerModule } from '../src/react/modules/types';

describe('RustDeskViewer SSR', () => {
  it('renders the idle shell without creating a session', () => {
    const html = renderToString(
      <RustDeskViewer
        server="rd.example.com"
        serverKey="base64-key"
        id="123456789"
        autoConnect
      />,
    );

    expect(html).toContain('data-rustdesk-viewer');
    expect(html).toContain('data-status="idle"');
    expect(html).toContain('data-rustdesk-canvas');
    expect(html).toContain('data-rustdesk-toolbar');
    expect(html).toContain('Connect');
  });

  it('renders controls:true module placeholders without running setup', () => {
    const setup = vi.fn(() => ({ api: { ok: true } }));
    const custom: RustDeskViewerModule<{ ok: boolean }> = {
      id: 'ssr-module',
      setup,
      Toolbar: ({ api }) => (
        <button type="button" disabled={!api}>
          SSR module
        </button>
      ),
    };
    const html = renderToString(
      <RustDeskViewer
        server="rd.example.com"
        serverKey="base64-key"
        id="123456789"
        modules={[
          createScreenshotModule({ controls: true }),
          createRecordingModule({ controls: true }),
          custom,
        ]}
      />,
    );

    expect(html).toContain('Screenshot');
    expect(html).toContain('Record');
    expect(html).toContain('SSR module');
    expect(html).toContain('disabled');
    expect(setup).not.toHaveBeenCalled();
  });

  it('does not render headless module UI', () => {
    const html = renderToString(
      <RustDeskViewer
        server="rd.example.com"
        serverKey="base64-key"
        id="123456789"
        modules={[createScreenshotModule(), createRecordingModule()]}
      />,
    );
    expect(html).not.toContain('Screenshot');
    expect(html).not.toContain('Record');
  });
});
