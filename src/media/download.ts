/**
 * Small browser-only file helpers shared by the viewer and the capture
 * modules. Kept separate from `capture.ts` so the viewer can offer
 * `runtime.download()` without pulling in MediaRecorder/canvas capture code.
 */
import { RustDeskError } from '../session/errors.js';

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'video/webm': 'webm',
  'video/mp4': 'mp4',
  'video/x-matroska': 'mkv',
};

/** File extension for a Blob/MediaRecorder MIME type (parameters ignored). */
export function extensionForMimeType(mimeType: string): string {
  const base = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const known = EXTENSIONS[base];
  if (known) return known;
  if (base.startsWith('image/')) return 'png';
  return 'webm';
}

export interface CaptureFileNameOptions {
  kind: 'screenshot' | 'recording';
  /** Viewer config id; sanitized and length-capped. */
  targetId: string;
  /** Blob type or MediaRecorder mimeType. */
  mimeType: string;
  date?: Date;
}

function sanitizePart(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (cleaned || 'peer').slice(0, 64);
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

/** Local timestamp: YYYYMMDD-HHmmss-SSS. */
function timestamp(date: Date): string {
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}` +
    `-${pad(date.getMilliseconds(), 3)}`
  );
}

/** `rustdesk-<kind>-<targetId>-YYYYMMDD-HHmmss-SSS.<ext>` */
export function captureFileName(options: CaptureFileNameOptions): string {
  const date = options.date ?? new Date();
  const extension = extensionForMimeType(options.mimeType);
  return [
    'rustdesk',
    options.kind,
    sanitizePart(options.targetId),
    timestamp(date),
  ].join('-') + `.${extension}`;
}

/**
 * Trigger a browser download. The anchor click is intentionally synchronous
 * with the caller's user gesture where possible; some browsers still block
 * downloads that resolve after a long async operation.
 */
export function downloadBlob(blob: Blob, fileName: string): void {
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    throw new RustDeskError(
      'capture-unavailable',
      'File downloads require a browser environment',
    );
  }
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  const parent = document.body ?? document.documentElement;
  if (!parent) {
    URL.revokeObjectURL(url);
    throw new RustDeskError(
      'capture-unavailable',
      'The document has no element to attach the download to',
    );
  }
  parent.append(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    // Give the browser time to start the download before revoking.
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}
