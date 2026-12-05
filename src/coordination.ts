import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

// 全HTTP要求で共用する。パスの親子関係も競合として扱い、異なるフォルダーは並行可能にする。
const pathLocks = new Map<symbol, string[]>();
async function canonicalPath(value: string): Promise<string> {
  let candidate = path.resolve(value);
  const tail: string[] = [];
  for (;;) {
    try { return path.join(await fs.realpath(candidate), ...tail).toLowerCase(); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      const parent = path.dirname(candidate);
      if (parent === candidate) throw error;
      tail.unshift(path.basename(candidate)); candidate = parent;
    }
  }
}
function overlaps(a: string, b: string) {
  const below = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep));
  };
  return below(a, b) || below(b, a);
}
export async function lockPaths(paths: string[]): Promise<() => void> {
  const normalized = await Promise.all(paths.map(canonicalPath));
  for (const held of pathLocks.values()) {
    if (normalized.some(a => held.some(b => overlaps(a, b)))) {
      throw new Error("RESOURCE_BUSY: Another operation holds this file/folder. Wait, then re-read its state before retrying.");
    }
  }
  const id = Symbol();
  pathLocks.set(id, normalized);
  return () => { pathLocks.delete(id); };
}
export async function withPaths<T>(paths: string[], action: () => Promise<T>): Promise<T> {
  const release = await lockPaths(paths);
  try { return await action(); } finally { release(); }
}

// マウス・フォーカスはPCで1つ。観測→入力→再観測を同じ利用権でまとめ、他チャットは待機させる。
const leaseMs = 120000;
let desktop: { token: string; expiresAt: number; inFlight: number } | null = null;
function expireDesktop() {
  if (desktop && desktop.inFlight === 0 && Date.now() >= desktop.expiresAt) desktop = null;
}
export function acquireDesktop(controlToken?: string) {
  expireDesktop();
  if (controlToken) {
    if (!desktop || desktop.token !== controlToken) throw new Error("DESKTOP_LEASE_EXPIRED: Acquire a new lease and inspect again.");
  } else if (desktop) {
    throw new Error("DESKTOP_BUSY: Another task owns the desktop/browser. Wait and retry pc_acquire_desktop in a few seconds; do not use another tool to bypass the lease.");
  } else {
    desktop = { token: randomUUID(), expiresAt: Date.now() + leaseMs, inFlight: 0 };
  }
  desktop!.expiresAt = Date.now() + leaseMs;
  return { controlToken: desktop!.token, expiresAt: new Date(desktop!.expiresAt).toISOString(), idleTimeoutSeconds: leaseMs / 1000 };
}
export function holdDesktop(controlToken?: string): () => void {
  if (!controlToken) throw new Error("DESKTOP_LEASE_REQUIRED: Call pc_acquire_desktop first and pass its controlToken.");
  acquireDesktop(controlToken);
  const held = desktop!;
  if (held.inFlight) throw new Error("DESKTOP_BUSY: Finish the current desktop operation before starting another.");
  held.inFlight++;
  return () => { held.inFlight--; held.expiresAt = Date.now() + leaseMs; };
}
export function releaseDesktop(controlToken: string) {
  expireDesktop();
  if (!desktop || desktop.token !== controlToken) throw new Error("DESKTOP_LEASE_EXPIRED");
  if (desktop.inFlight) throw new Error("DESKTOP_BUSY: Finish or stop the current operation before releasing.");
  desktop = null;
}
export async function withDesktop<T>(controlToken: string | undefined, action: () => Promise<T>): Promise<T> {
  const release = holdDesktop(controlToken);
  try { return await action(); } finally { release(); }
}
