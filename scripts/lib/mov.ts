/**
 * Frames that stay on screen, in a QuickTime file. In ProRes every frame stands
 * on its own, so a picture that stays for 200 frames only has to be drawn and
 * compressed once: the file's index then lists it 200 times. FFmpeg copies the
 * result into a normal file afterwards, with every frame written out.
 */
import { closeSync, ftruncateSync, openSync, readSync, fstatSync, writeSync } from "node:fs";

interface Atom {
  type: string;
  /** Where its content starts and ends in the buffer it was read from. */
  start: number;
  end: number;
}

function atoms(b: Buffer, start = 0, end = b.length): Atom[] {
  const out: Atom[] = [];
  for (let at = start; at + 8 <= end; ) {
    const size = b.readUInt32BE(at);
    if (size < 8 || at + size > end) throw new Error("this .mov has an index that cannot be read");
    out.push({ type: b.toString("latin1", at + 4, at + 8), start: at + 8, end: at + size });
    at += size;
  }
  return out;
}
const atom = (type: string, ...content: Buffer[]): Buffer => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + content.reduce((n, c) => n + c.length, 0), 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, ...content]);
};
const u32 = (...n: number[]) => {
  const b = Buffer.alloc(n.length * 4);
  n.forEach((v, i) => b.writeUInt32BE(v, i * 4));
  return b;
};

/** The numbers of the sample table: how long each frame lasts, and where its bytes are. */
function readSamples(b: Buffer, table: Atom[]): { duration: number; sizes: number[]; offsets: number[] } {
  const find = (type: string) => table.find((a) => a.type === type);
  const [stts, stsc, stsz] = ["stts", "stsc", "stsz"].map((t) => find(t));
  const chunks = find("co64") ?? find("stco");
  if (!stts || !stsc || !stsz || !chunks || find("ctts") || find("stss")) throw new Error("this .mov has no simple list of frames");
  if (b.readUInt32BE(stts.start + 4) !== 1) throw new Error("the frames of this .mov do not all last equally long");
  const duration = b.readUInt32BE(stts.start + 12);
  const [same, count] = [b.readUInt32BE(stsz.start + 4), b.readUInt32BE(stsz.start + 8)];
  const sizes = Array.from({ length: count }, (_, i) => same || b.readUInt32BE(stsz.start + 12 + i * 4));
  const wide = chunks.type === "co64";
  const chunkCount = b.readUInt32BE(chunks.start + 4);
  const runs = Array.from({ length: b.readUInt32BE(stsc.start + 4) }, (_, i) => [b.readUInt32BE(stsc.start + 8 + i * 12), b.readUInt32BE(stsc.start + 12 + i * 12)]);
  const offsets: number[] = [];
  for (let c = 0, run = 0; c < chunkCount && offsets.length < count; c++) {
    while (run + 1 < runs.length && runs[run + 1][0] <= c + 1) run++;
    let at = wide ? Number(b.readBigUInt64BE(chunks.start + 8 + c * 8)) : b.readUInt32BE(chunks.start + 8 + c * 4);
    for (let k = 0; k < runs[run][1] && offsets.length < count; k++) {
      offsets.push(at);
      at += sizes[offsets.length - 1];
    }
  }
  if (offsets.length !== count) throw new Error("this .mov lists frames it does not have");
  return { duration, sizes, offsets };
}

/** Rewrite a one-track .mov so that its frame i is shown `times[i]` times. Its frames must not depend on each other. */
export function repeatFrames(file: string, times: number[]): void {
  const fd = openSync(file, "r+");
  try {
    // The index ("moov") is the last atom FFmpeg writes.
    const size = fstatSync(fd).size;
    let at = 0;
    let moov: Buffer | null = null;
    while (at < size) {
      const head = Buffer.alloc(16);
      readSync(fd, head, 0, 16, at);
      const small = head.readUInt32BE(0);
      const length = small === 1 ? Number(head.readBigUInt64BE(8)) : small || size - at;
      if (head.toString("latin1", 4, 8) === "moov") {
        if (at + length !== size) throw new Error("this .mov does not end with its index");
        moov = Buffer.alloc(length - 8);
        readSync(fd, moov, 0, moov.length, at + 8);
        break;
      }
      at += length;
    }
    if (!moov) throw new Error("this .mov has no index");
    const b = moov;
    const total = times.reduce((n, t) => n + t, 0);
    const timescale = b.readUInt32BE(atoms(b).find((a) => a.type === "mvhd")!.start + 12);

    /** Same atom with a new length of time; `field` is where that number sits in a version 0 atom. */
    const timed = (a: Atom, field: number, value: number) => {
      const c = Buffer.from(b.subarray(a.start, a.end));
      if (c[0] !== 0) throw new Error(`this .mov has a long "${a.type}" atom`);
      c.writeUInt32BE(value, field);
      return atom(a.type, c);
    };
    const rebuild = (list: Atom[], change: (a: Atom) => Buffer | null | undefined) =>
      Buffer.concat(
        list.map((a) => {
          const c = change(a);
          return c === null ? Buffer.alloc(0) : (c ?? atom(a.type, b.subarray(a.start, a.end)));
        }),
      );
    const top = atoms(b);
    if (top.filter((a) => a.type === "trak").length !== 1) throw new Error("this .mov has more than one track");
    const trak = atoms(b, ...range(top, "trak"));
    const mdia = atoms(b, ...range(trak, "mdia"));
    const minf = atoms(b, ...range(mdia, "minf"));
    const stbl = atoms(b, ...range(minf, "stbl"));
    const { duration, sizes, offsets } = readSamples(b, stbl);
    if (sizes.length !== times.length) throw new Error(`this .mov has ${sizes.length} frames instead of ${times.length}`);
    const mediaScale = b.readUInt32BE(mdia.find((a) => a.type === "mdhd")!.start + 12);
    const inMovie = Math.round((total * duration * timescale) / mediaScale);

    const list = Buffer.alloc(total * 4);
    const places = Buffer.alloc(total * 8);
    let n = 0;
    times.forEach((count, i) => {
      for (let k = 0; k < count; k++, n++) {
        list.writeUInt32BE(sizes[i], n * 4);
        places.writeBigUInt64BE(BigInt(offsets[i]), n * 8);
      }
    });
    const table = rebuild(stbl, (a) => {
      if (a.type === "stts") return atom("stts", u32(0, 1, total, duration));
      if (a.type === "stsc") return atom("stsc", u32(0, 1, 1, 1, 1)); // one frame per chunk
      if (a.type === "stsz") return atom("stsz", u32(0, 0, total), list);
      if (a.type === "stco" || a.type === "co64") return atom("co64", u32(0, total), places);
      return undefined;
    });
    const next = rebuild(top, (a) => {
      if (a.type === "mvhd") return timed(a, 16, inMovie);
      if (a.type !== "trak") return undefined;
      return atom(
        "trak",
        rebuild(trak, (x) => {
          if (x.type === "tkhd") return timed(x, 20, inMovie);
          if (x.type === "edts") return null; // starts at 0 and plays to the end, as without it
          if (x.type !== "mdia") return undefined;
          return atom(
            "mdia",
            rebuild(mdia, (y) => {
              if (y.type === "mdhd") return timed(y, 16, total * duration);
              return y.type === "minf" ? atom("minf", rebuild(minf, (z) => (z.type === "stbl" ? atom("stbl", table) : undefined))) : undefined;
            }),
          );
        }),
      );
    });
    const out = atom("moov", next);
    ftruncateSync(fd, at);
    writeSync(fd, out, 0, out.length, at);
  } finally {
    closeSync(fd);
  }
}

function range(list: Atom[], type: string): [number, number] {
  const a = list.find((x) => x.type === type);
  if (!a) throw new Error(`this .mov has no "${type}"`);
  return [a.start, a.end];
}
