import { describe, expect, it } from 'vitest';
import {
  MIN_SCREENSHOT_PEER_VERSION,
  isScreenshotSupportedVersion,
} from '../src/session/screenshot';

describe('isScreenshotSupportedVersion', () => {
  it('requires RustDesk 1.4.0 without string-comparison bugs', () => {
    expect(MIN_SCREENSHOT_PEER_VERSION).toBe('1.4.0');
    expect(isScreenshotSupportedVersion('1.4.0')).toBe(true);
    expect(isScreenshotSupportedVersion('1.4')).toBe(true);
    expect(isScreenshotSupportedVersion('1.4.9')).toBe(true);
    expect(isScreenshotSupportedVersion('1.5.3')).toBe(true);
    expect(isScreenshotSupportedVersion('1.10.0')).toBe(true);
    expect(isScreenshotSupportedVersion('2.0.0')).toBe(true);
    expect(isScreenshotSupportedVersion('1.3.9')).toBe(false);
    expect(isScreenshotSupportedVersion('1.3.10')).toBe(false);
    expect(isScreenshotSupportedVersion('0.9.9')).toBe(false);
  });

  it('treats missing or malformed versions as unsupported', () => {
    expect(isScreenshotSupportedVersion(undefined)).toBe(false);
    expect(isScreenshotSupportedVersion('')).toBe(false);
    expect(isScreenshotSupportedVersion('RustDesk')).toBe(false);
    expect(isScreenshotSupportedVersion('v1.5.3')).toBe(false);
  });
});
