/**
 * React-free canvas capture entry point (`rustdesk-web-react/capture`).
 *
 * Kept separate from `.` / `./core` so hosts that do not use screenshots or
 * recording never download the MediaRecorder/capture helpers.
 */
export * from './media/capture.js';
export * from './media/download.js';
