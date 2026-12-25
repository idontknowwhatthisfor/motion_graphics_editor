/**
 * Export frames, the exporter's side. Serves the compiled page to Chrome and
 * takes the pixels it posts back (src/compiler/capture.ts draws them).
 *
 * The page opens in a browser context Playwright did not make, so Playwright
 * leaves it alone. On its own pages it watches everything that is sent, and a
 * frame then takes many times as long.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";
import type { Browser } from "playwright";
import type { CaptureJob, FrameMessage, NoteMessage } from "../../src/compiler/capture";
import type { ClipReader } from "./clips";

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml", ".gif": "image/gif", ".webp": "image/webp" };
/** Nothing from Chrome for this long means it is stuck; the slowest real frames take a second or two. */
const PATIENCE = 30_000;

export interface Frame {
  /** The whole picture, RGBA with straight alpha. The next frame is written over it. */
  pixels: Buffer;
  /** It looks exactly like the frame before it. */
  same: boolean;
}

/** Chrome failed to deliver, so another way of getting the frames may still work. */
export class CaptureError extends Error {}

export class FrameServer {
  private token = randomUUID(); // only the page opened here knows the address
  private http: Server;
  private job: CaptureJob = { width: 0, height: 0, fps: 0, total: 0 };
  private clips = new Map<string, ClipReader>();
  private folders = new Map<string, string>();
  /** Frames that arrived, by the changed frame before them. */
  private arrived = new Map<number, FrameMessage & { body: Buffer; taken: () => void }>();
  private same = { after: -1, until: -1 };
  private spare: Buffer[] = [];
  private failure: Error | null = null;
  private wake: (() => void) | null = null;

  private constructor(private dir: string) {
    this.http = createServer((req, res) => void this.serve(req, res).catch(() => res.destroy()));
  }
  static async start(dir: string): Promise<FrameServer> {
    const s = new FrameServer(dir);
    await new Promise<void>((ok, fail) => s.http.once("error", fail).listen(0, "127.0.0.1", ok));
    return s;
  }

  private get address(): string {
    return `http://127.0.0.1:${(this.http.address() as AddressInfo).port}/${this.token}`;
  }
  /** Address of the compiled page itself. */
  get page(): string {
    return `${this.address}/index.html`;
  }
  /** Let the page load a clip's frames. Returns their address, with %05d for the frame number (from 1). */
  addClip(id: string, clip: ClipReader): string {
    this.clips.set(id, clip);
    return `${this.address}/clip/${encodeURIComponent(id)}/%05d.bmp`;
  }
  /** The same for a folder of numbered PNG files. */
  addFolder(id: string, dir: string): string {
    this.folders.set(id, dir);
    return `${this.address}/folder/${encodeURIComponent(id)}/%05d.png`;
  }

  private async serve(req: IncomingMessage, res: ServerResponse) {
    const end = (status: number, body: Buffer | string = "", type = "text/plain") => {
      res.writeHead(status, { "content-type": type, "content-length": Buffer.byteLength(body), "cache-control": "no-store" });
      res.end(body);
    };
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = decodeURIComponent(url.pathname);
    if (!path.startsWith(`/${this.token}/`)) return end(404);
    const name = path.slice(this.token.length + 2);
    if (req.method === "POST") {
      if (name === "frame") {
        const body = await this.receive(req, this.spare.pop() ?? Buffer.allocUnsafeSlow(this.job.width * this.job.height * 4));
        const [index, after, first, rows] = ["index", "after", "first", "rows"].map((k) => Number(url.searchParams.get(k)));
        this.arrived.set(after, { index, after, first, rows, body, taken: () => end(200) });
      } else {
        const m = JSON.parse((await this.receive(req)).toString("utf8")) as NoteMessage;
        if (m.error) this.stop(new CaptureError(m.error));
        // An older note can come in late.
        if (m.same && m.same.until > this.same.until) this.same = m.same;
        end(200);
      }
      return this.wake?.();
    }
    const clip = /^clip\/(.+)\/(\d+)\.bmp$/.exec(name);
    if (clip) {
      const reader = this.clips.get(clip[1]);
      if (!reader) return end(404);
      try {
        return end(200, await reader.frame(Number(clip[2]) - 1), "image/bmp");
      } catch (e) {
        this.stop(new Error(`A video layer cannot be read: ${(e as Error).message}`));
        return end(500);
      }
    }
    if (name === "capture.html") {
      const start = `<script>MGE.capture(${JSON.stringify(this.job)});</script>`;
      return end(200, readFileSync(resolve(this.dir, "index.html"), "utf8").replace(/<\/body>\s*<\/html>\s*$/, () => `${start}</body></html>`), TYPES[".html"]);
    }
    const still = /^folder\/(.+)\/(\d+\.png)$/.exec(name);
    const file = still ? resolve(this.folders.get(still[1]) ?? this.dir, still[2]) : resolve(this.dir, name);
    if ((!still && !file.startsWith(this.dir + sep)) || !existsSync(file) || !statSync(file).isFile()) return end(404);
    end(200, readFileSync(file), TYPES[extname(file).toLowerCase()] ?? "application/octet-stream");
  }

  /** A request's body, in memory that is large enough for it. */
  private receive(req: IncomingMessage, memory = Buffer.alloc(Number(req.headers["content-length"] ?? 0))): Promise<Buffer> {
    return new Promise((ok, fail) => {
      let at = 0;
      req.on("data", (d: Buffer) => (at += d.copy(memory, at)));
      req.on("end", () => ok(memory.subarray(0, at)));
      req.on("error", fail);
    });
  }

  /** Make the export end with this error. */
  stop(e: Error) {
    this.failure ??= e;
    this.wake?.();
  }

  /** Every frame of the job, in order. `pixels` stays as it is until the caller asks for the next one. */
  async *frames(browser: Browser, job: CaptureJob): AsyncGenerator<Frame> {
    this.job = job;
    const { width, height, total } = job;
    const row = width * 4;
    const control = await browser.newBrowserCDPSession();
    const gone = () => this.stop(new CaptureError("Chrome closed"));
    browser.once("disconnected", gone);
    control.on("Target.targetCrashed", () => this.stop(new CaptureError("the page crashed")));
    await control.send("Target.setDiscoverTargets", { discover: true });
    const { browserContextId } = await control.send("Target.createBrowserContext");
    await control.send("Target.createTarget", { url: `${this.address}/capture.html`, browserContextId });
    let pixels: Buffer = Buffer.alloc(row * height);
    let last = -1; // the last frame that changed
    for (let i = 0; i < total; ) {
      if (this.failure) throw this.failure;
      const next = this.arrived.get(last);
      if (next?.index === i) {
        const { first, rows, body } = next;
        if (body.length !== rows * row || first + rows > height) throw new CaptureError(`frame ${i} did not arrive whole`);
        if (rows === height) [pixels, next.body] = [body, pixels];
        else body.copy(pixels, first * row);
        yield { pixels, same: false };
        next.taken();
        this.arrived.delete(last);
        this.spare.push(Buffer.from(next.body.buffer)); // the next frame goes in the same memory
        last = i++;
      } else if (next || (this.same.after === last && this.same.until >= i)) {
        yield { pixels, same: true };
        i++;
      } else {
        const timer = setTimeout(() => this.stop(new CaptureError("Chrome stopped sending frames")), PATIENCE);
        await new Promise<void>((r) => (this.wake = r));
        clearTimeout(timer);
      }
    }
    browser.off("disconnected", gone);
  }

  close() {
    this.clips.forEach((c) => c.close());
    this.http.close();
    this.http.closeAllConnections();
  }
}
