// Playwright canvas acceptance (P2-5), driven by tests/e2e/canvas.spec.ts.
// Decodes the pre-generated VP9 fixtures, draws them through VideoRenderer and
// returns pixel samples, letterbox geometry and FPS stats to the test.
import { VP9_FIXTURES } from '../../test-fixtures/vp9';
import { CanvasRecorder, captureCanvas } from '../../src/media/capture';
import {
  bytesFromBase64,
  createCheckDecoder,
  drawVp9Frame,
  measureFps,
  mountRenderer,
  readPixel,
  setStatus,
  snapshot,
  type CanvasSnapshot,
} from './check-harness';

const ITERATIONS = 60;

export interface CanvasFixtureResult {
  name: string;
  width: number;
  height: number;
  pixel: number[];
}

export interface CanvasScreenshotResult {
  type: string;
  size: number;
  /** First 8 bytes; a PNG capture must match the PNG signature. */
  signature: number[];
  /** Top-left RGBA sampled from the captured Blob. */
  pixel: number[];
}

export interface CanvasRecordingResult {
  supported: boolean;
  mimeType: string;
  size: number;
}

export interface CanvasCheckResult {
  usingWebGL: boolean;
  released: number;
  frames: CanvasFixtureResult[];
  first: CanvasSnapshot;
  portrait: CanvasSnapshot;
  screenshot: CanvasScreenshotResult;
  recording: CanvasRecordingResult;
  recordingFrames: number;
  /** 64x64 decode+draw microbenchmark, not remote-video throughput. */
  fps: number;
  fpsFrames: number;
}

async function readBlobPixel(blob: Blob): Promise<number[]> {
  const bitmap = await createImageBitmap(blob);
  try {
    const scratch = document.createElement('canvas');
    scratch.width = 1;
    scratch.height = 1;
    const context = scratch.getContext('2d');
    if (!context) throw new Error('canvas test: no 2D context for Blob readback');
    context.drawImage(bitmap, 0, 0);
    return Array.from(context.getImageData(0, 0, 1, 1).data);
  } finally {
    bitmap.close();
  }
}

declare global {
  interface Window {
    canvasTestReady?: boolean;
    runCanvasTest?: () => Promise<CanvasCheckResult>;
  }
}

async function runCanvasTest(): Promise<CanvasCheckResult> {
  setStatus('loading decoder…');
  const decoder = await createCheckDecoder();
  const stage = document.getElementById('stage');
  if (!stage) throw new Error('canvas test: #stage is missing');
  stage.style.width = '640px';
  stage.style.height = '360px';
  stage.replaceChildren();

  const { canvas, renderer } = mountRenderer(stage);

  let released = 0;
  const drawFrame = (value: Uint8Array) =>
    drawVp9Frame(renderer, decoder, value, () => {
      released += 1;
    });

  setStatus('drawing fixtures…');
  const encoded = VP9_FIXTURES.map((entry) => ({
    entry,
    bytes: bytesFromBase64(entry.keyframeBase64),
  }));
  const frames: CanvasFixtureResult[] = [];
  for (const { entry, bytes } of encoded) {
    const size = await drawFrame(bytes);
    frames.push({
      name: entry.name,
      width: size.width,
      height: size.height,
      pixel: await readPixel(canvas),
    });
  }
  const first = snapshot(canvas, stage, renderer);

  setStatus('capturing canvas screenshot…');
  const screenshotBlob = await captureCanvas(canvas);
  const screenshotBytes = new Uint8Array(await screenshotBlob.arrayBuffer());
  const screenshot: CanvasScreenshotResult = {
    type: screenshotBlob.type,
    size: screenshotBlob.size,
    signature: Array.from(screenshotBytes.slice(0, 8)),
    pixel: await readBlobPixel(screenshotBlob),
  };

  stage.style.width = '360px';
  stage.style.height = '640px';
  renderer.resize();
  const portrait = snapshot(canvas, stage, renderer);

  const fpsFixture = encoded[0];
  if (!fpsFixture) throw new Error('canvas test: no VP9 fixtures');
  setStatus('measuring FPS…');
  const { fps } = await measureFps(
    () => drawFrame(fpsFixture.bytes),
    ITERATIONS,
  );

  let recording: CanvasRecordingResult = {
    supported: false,
    mimeType: '',
    size: 0,
  };
  let recordingFrames = 0;
  if (CanvasRecorder.isSupported()) {
    setStatus('recording canvas frames…');
    const recorder = new CanvasRecorder(canvas, {
      frameRate: 30,
      videoBitsPerSecond: 1_000_000,
    });
    recorder.start();
    try {
      for (let index = 0; index < 6; index += 1) {
        await drawFrame(fpsFixture.bytes);
        recordingFrames += 1;
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      const blob = await recorder.stop();
      recording = {
        supported: true,
        mimeType: blob.type,
        size: blob.size,
      };
    } finally {
      recorder.dispose();
    }
  }

  setStatus(`done: ${frames.length} fixtures, ${fps.toFixed(1)} fps`);
  return {
    usingWebGL: renderer.usingWebGL,
    released,
    frames,
    first,
    portrait,
    screenshot,
    recording,
    recordingFrames,
    fps,
    fpsFrames: ITERATIONS,
  };
}

window.runCanvasTest = runCanvasTest;
window.canvasTestReady = true;
