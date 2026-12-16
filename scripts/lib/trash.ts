/** Move a file or folder to the Trash, never deleting it. */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

/** MGE_TRASH: a folder to use instead of the real Trash (tests). */
export async function moveToTrash(path: string): Promise<void> {
  // Apple's own tool (macOS 14+) works without access to ~/.Trash and renames on a clash.
  if (!process.env.MGE_TRASH && existsSync("/usr/bin/trash"))
    return new Promise((res, rej) => execFile("/usr/bin/trash", [path], (e, _out, err) => (e ? rej(new Error(err.trim() || e.message)) : res())));
  const dir = process.env.MGE_TRASH ?? (process.platform === "darwin" ? join(homedir(), ".Trash") : join(homedir(), ".local/share/Trash/files"));
  mkdirSync(dir, { recursive: true });
  let to = join(dir, basename(path));
  for (let i = 2; existsSync(to); i++) to = join(dir, `${basename(path)} ${i}`);
  renameSync(path, to);
}
