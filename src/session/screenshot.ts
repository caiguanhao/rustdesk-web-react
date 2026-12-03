/**
 * RustDesk protocol screenshot support.
 *
 * The peer returns a PNG of the requested display via `ScreenshotRequest` /
 * `ScreenshotResponse`; upstream gates the feature on the controlled peer
 * version (1.4.0) rather than a capability flag in `PeerInfo`.
 */

/** First controlled-peer version that implements ScreenshotRequest/Response. */
export const MIN_SCREENSHOT_PEER_VERSION = '1.4.0';

/** Default budget for one protocol screenshot round trip. */
export const DEFAULT_SCREENSHOT_TIMEOUT_MS = 5_000;

export interface TakeScreenshotOptions {
  /** Display index from `PeerInfo.displays`; defaults to the current display. */
  display?: number;
  /** Response budget in milliseconds; defaults to 5 s. */
  timeoutMs?: number;
}

function versionTuple(value: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(value.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = match[3] === undefined ? 0 : Number(match[3]);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return null;
  }
  return [major, minor, patch];
}

/**
 * True when the peer version implements the screenshot protocol.
 * Missing/invalid versions (older peers often omit the field) are unsupported.
 */
export function isScreenshotSupportedVersion(version: string | undefined): boolean {
  if (!version) return false;
  const peer = versionTuple(version);
  if (!peer) return false;
  const minimum = versionTuple(MIN_SCREENSHOT_PEER_VERSION);
  if (!minimum) return false;
  const [peerMajor, peerMinor, peerPatch] = peer;
  const [minMajor, minMinor, minPatch] = minimum;
  if (peerMajor !== minMajor) return peerMajor > minMajor;
  if (peerMinor !== minMinor) return peerMinor > minMinor;
  return peerPatch >= minPatch;
}
