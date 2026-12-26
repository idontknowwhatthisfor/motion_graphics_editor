/**
 * Export frames, the page's side. Chrome 157 and later can paint page content
 * onto a canvas (`content="drawable"`, drawElementImage) on the graphics chip.
 * Reading that canvas gives raw pixels. The way used before, a screenshot per
 * frame, spent most of an export packing and unpacking PNGs.
 *
 * Frames are posted to the exporter that served the page (scripts/lib/
 * frame-server.ts). One that looks like the frame before it is neither drawn
 * nor sent, and of the others only the rows that changed.
 */

/** What the exporter asks for. */
export interface CaptureJob {
  /** Pixels of the exported picture; the page is scaled to it as vectors. */
  width: number;
  height: number;
  fps: number;
  total: number;
}

/**
 * One changed frame, in the address of its request; the changed rows are the
 * body, as RGBA bytes with straight alpha. Requests can overtake each other,
 * so each one names the changed frame before it: those between look like that one.
 */
export interface FrameMessage {
  index: number;
  /** The last frame that changed before this one; -1 for the first. */
  after: number;
  /** First row that changed, and how many rows the body has. */
  first: number;
  rows: number;
}
/** Everything else the page has to say. */
export interface NoteMessage {
  /** Frames up to `until` look like frame `after`, the last one that changed. */
  same?: { after: number; until: number };
  error?: string;
}

/** Frames drawn but not taken by the exporter yet, at most: 8 MB each at 1080p. */
const AHEAD = 3;
/** While nothing changes, tell the exporter how far we are this often (ms). */
const NEWS = 100;
/**
 * Clean up after sending this many bytes, a dozen frames at 1080p. Chrome keeps
 * a copy of them until it does, and left alone it let them pile up to 2 GB.
 */
const CLEAN_UP = 100e6;
/** Only there because the exporter starts Chrome with --expose-gc. */
const cleanUp = (window as unknown as { gc?: () => void }).gc;

/** Chrome's API for drawing page content on a canvas; not in TypeScript's DOM types yet. */
type DrawableCanvas = HTMLCanvasElement & { onpaint: (() => void) | null; requestPaint(): void };
type DrawContext = CanvasRenderingContext2D & { drawElementImage(el: Element, x: number, y: number, width: number, height: number): void };

/** Copies what is on the canvas now into `frame`, as RGBA with straight alpha. The canvas can be drawn over at once. */
type ReadCanvas = (frame: Uint8Array) => Promise<void>;

/** The parts of WebGPU used below; not in TypeScript's DOM types yet. */
interface GpuBuffer {
  mapAsync(mode: number): Promise<void>;
  getMappedRange(): ArrayBuffer;
  unmap(): void;
}
interface GpuDevice {
  limits: { maxTextureDimension2D: number };
  queue: { copyExternalImageToTexture(from: object, to: object, size: number[]): void; submit(commands: unknown[]): void };
  createTexture(options: object): object;
  createBuffer(options: object): GpuBuffer;
  createCommandEncoder(): { copyTextureToBuffer(from: object, to: object, size: number[]): void; finish(): unknown };
  pushErrorScope(filter: "validation"): void;
  popErrorScope(): Promise<object | null>;
  addEventListener(type: "uncapturederror", listener: (e: { error: { message: string } }) => void): void;
}
type Gpu = { requestAdapter(): Promise<{ requestDevice(): Promise<GpuDevice> } | null> };
/** GPUTextureUsage.COPY_SRC, COPY_DST and RENDER_ATTACHMENT; GPUBufferUsage.MAP_READ and COPY_DST; GPUMapMode.READ. */
const [TEXTURE_USE, BUFFER_USE, READ] = [0x01 | 0x02 | 0x10, 0x01 | 0x08, 0x01];

/**
 * Through WebGPU, the graphics chip copies a frame while the page draws the
 * next one. Null when that does not work here.
 */
async function readWithGpu(canvas: HTMLCanvasElement, fail: (e: Error) => void): Promise<ReadCanvas | null> {
  const { width, height } = canvas;
  const device = await (await (navigator as unknown as { gpu?: Gpu }).gpu?.requestAdapter())?.requestDevice();
  if (!device || Math.max(width, height) > device.limits.maxTextureDimension2D) return null;
  const size = [width, height];
  const texture = device.createTexture({ size, format: "rgba8unorm", usage: TEXTURE_USE });
  const row = width * 4;
  const bytesPerRow = Math.ceil(row / 256) * 256; // rows have to start at a multiple of 256
  const spare: GpuBuffer[] = [];
  const read: ReadCanvas = async (frame) => {
    const buffer = spare.pop() ?? device.createBuffer({ size: bytesPerRow * height, usage: BUFFER_USE });
    device.queue.copyExternalImageToTexture({ source: canvas }, { texture, premultipliedAlpha: false }, size);
    const commands = device.createCommandEncoder();
    commands.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, size);
    device.queue.submit([commands.finish()]);
    await buffer.mapAsync(READ);
    const pixels = new Uint8Array(buffer.getMappedRange());
    if (bytesPerRow === row) frame.set(pixels);
    else for (let y = 0; y < height; y++) frame.set(pixels.subarray(y * bytesPerRow, y * bytesPerRow + row), y * row);
    buffer.unmap();
    spare.push(buffer);
  };
  // WebGPU does not throw what it refuses to do, and the frames would come out empty. So try it once, and listen from then on.
  device.pushErrorScope("validation");
  await read(new Uint8Array(row * height));
  if (await device.popErrorScope()) return null;
  device.addEventListener("uncapturederror", (e) => fail(new Error(e.error.message)));
  return read;
}

const RGBA = { format: "RGBA" } as VideoFrameCopyToOptions;
/** Without WebGPU. The page stands still until the chip has drawn and copied the frame: 28 of 64 ms on kp's heaviest film. */
const readWithVideoFrame =
  (canvas: HTMLCanvasElement): ReadCanvas =>
  async (frame) => {
    const picture = new VideoFrame(canvas, { timestamp: 0 });
    try {
      if (picture.allocationSize(RGBA) !== frame.length) throw new Error(`the canvas is ${picture.codedWidth} x ${picture.codedHeight} instead of ${canvas.width} x ${canvas.height}`);
      await picture.copyTo(frame, RGBA);
    } finally {
      picture.close();
    }
  };

async function post(address: string, body: BodyInit): Promise<void> {
  const r = await fetch(address, { method: "POST", body });
  if (!r.ok) throw new Error("the exporter stopped listening");
}
const note = (message: NoteMessage) => post("note", JSON.stringify(message));

export async function capture(job: CaptureJob): Promise<void> {
  try {
    await captureFrames(job);
  } catch (e) {
    await note({ error: e instanceof Error ? e.message : String(e) });
  }
}

async function captureFrames({ width, height, fps, total }: CaptureJob): Promise<void> {
  if (!("drawElementImage" in CanvasRenderingContext2D.prototype) || !("requestPaint" in HTMLCanvasElement.prototype)) throw new Error("this Chrome cannot draw page content on a canvas");
  const player = (window as unknown as { __mgePlayer: { seek(t: number): boolean; forExport(density: number): void } }).__mgePlayer;

  // Put the composition inside a canvas that may draw it.
  const root = document.getElementById("root")!;
  player.forExport(width / root.offsetWidth);
  const canvas = document.createElement("canvas") as DrawableCanvas;
  canvas.width = width;
  canvas.height = height;
  canvas.style.cssText = `display:block;width:${root.offsetWidth}px;height:${root.offsetHeight}px`;
  canvas.setAttribute("content", "drawable");
  canvas.setAttribute("layoutsubtree", ""); // its name before Chrome 155
  root.setAttribute("drawable", "");
  root.replaceWith(canvas);
  canvas.append(root);
  let fail!: (e: unknown) => void;
  const failure = new Promise<never>((_, reject) => (fail = reject));
  failure.catch(() => undefined); // awaited below
  canvas.addEventListener("contextlost", () => fail(new Error("Chrome lost the graphics chip")));

  /** Wait for pictures that are new since last time. Call it right after they were set, or their "load" may be over already. */
  const asked = new WeakMap<Element, string>();
  const pictures = (arrival = (el: SVGImageElement, _href: string): Promise<unknown> => new Promise((done) => (el.onload = el.onerror = done))) =>
    Promise.all(
      Array.from(root.querySelectorAll("image"), (el) => {
        const href = el.getAttribute("href") ?? "";
        if (!href || asked.get(el) === href) return;
        asked.set(el, href);
        return arrival(el, href);
      }),
    );
  /** Draw what is inside a canvas on it, as it is now. Chrome only allows that while it paints. */
  const paint = (on: DrawableCanvas) =>
    new Promise<void>((done) => {
      on.onpaint = () => {
        on.onpaint = null;
        try {
          const ctx = on.getContext("2d") as DrawContext;
          ctx.reset();
          ctx.drawElementImage(on.firstElementChild!, 0, 0, on.width, on.height);
          done();
        } catch (e) {
          fail(e);
        }
      };
      on.requestPaint();
    });
  /** The whole picture. Tilted sheets have a canvas of their own (renderer.ts, flatSheet), and the innermost go first. */
  const draw = async () => {
    const depth = (el: Element): number => (el === canvas ? 0 : depth(el.parentElement!.closest("canvas")!) + 1);
    const levels: DrawableCanvas[][] = [[canvas]];
    for (const sheet of canvas.querySelectorAll("canvas")) (levels[depth(sheet)] ??= []).push(sheet as DrawableCanvas);
    for (const level of levels.reverse()) await Promise.all(level.map(paint));
  };

  const bytes = width * height * 4;
  const spare: Uint8Array[] = [];
  let sent: Uint8Array | null = null; // the last frame the exporter got
  let changed = -1; // and its index
  let uncleaned = 0; // bytes sent since the last cleanup
  let waiting = 0;
  let wake: (() => void) | undefined;
  const taken = () => {
    waiting--;
    wake?.();
  };
  /** Send what differs from the last frame sent. */
  const send = (index: number, frame: Uint8Array) => {
    let [first, end] = [0, height];
    if (sent) {
      const [a, b] = [new Uint32Array(sent.buffer), new Uint32Array(frame.buffer)];
      let i = 0;
      while (i < a.length && a[i] === b[i]) i++;
      let j = a.length;
      while (j > i && a[j - 1] === b[j - 1]) j--;
      [first, end] = i === j ? [0, 0] : [Math.floor(i / width), Math.ceil(j / width)];
      spare.push(end ? sent : frame);
    }
    if (!end) return taken(); // drawn again, but nothing came out different
    const message: FrameMessage = { index, after: changed, first, rows: end - first };
    // The body is copied right here, so the frame can be compared with and drawn over from now on.
    post(`frame?${new URLSearchParams(Object.entries(message).map(([k, v]) => [k, String(v)]))}`, frame.subarray(first * width * 4, end * width * 4)).then(taken, fail);
    sent = frame;
    changed = index;
    uncleaned += message.rows * width * 4;
    if (uncleaned >= CLEAN_UP) {
      uncleaned = 0;
      cleanUp?.();
    }
  };

  canvas.getContext("2d"); // it cannot be read before it has one
  const read = (await readWithGpu(canvas, fail).catch(() => null)) ?? readWithVideoFrame(canvas);
  await document.fonts.ready;
  player.seek(0);
  // Those of the first frame have been loading since the page opened.
  await pictures(async (_, href) => {
    const again = new Image();
    again.src = href;
    await again.decode().catch(() => undefined);
  });
  let order: Promise<unknown> = Promise.resolve(); // reading back overlaps with drawing, but frames are compared in order
  let news = performance.now();
  const same = (until: number) => {
    news = performance.now();
    order = order.then(() => void note({ same: { after: changed, until } }).catch(fail));
  };
  for (let i = 0; i < total; i++) {
    if (!player.seek(i / fps) && i > 0) {
      if (performance.now() - news > NEWS) {
        same(i);
        await new Promise((r) => setTimeout(r)); // let it go out
      }
      continue;
    }
    await pictures();
    await Promise.race([draw(), failure]);
    const frame = spare.pop() ?? new Uint8Array(bytes);
    const copied = read(frame);
    waiting++;
    order = Promise.all([order, copied]).then(() => send(i, frame));
    order.catch(fail);
    while (waiting >= AHEAD) await Promise.race([new Promise<void>((r) => (wake = r)), failure]);
    news = performance.now();
  }
  same(total - 1);
  await Promise.race([order, failure]);
}
