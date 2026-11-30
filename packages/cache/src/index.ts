import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deserialize, serialize } from 'node:v8';

export const cacheFolder = 'renderkit-v1';
const maxEntryBytes = 16 * 1024 * 1024;
const extension = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
const engineFiles = ['cache/src/index', 'cache/src/compiler', 'schema/src/index', 'narrative/src/index', 'core/src/index',
  'design-system/src/index', 'renderer-web/src/index', 'renderer-web/src/components', 'renderer-pptx/src/index', 'auditor/src/audit'];

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => item === undefined ? 'null' : canonical(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object).filter(key => object[key] !== undefined).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`;
  }
  return Object.is(value, -0) ? '-0' : JSON.stringify(value) ?? 'undefined';
}

export function contentHash(value: unknown): string {
  return sha256(canonical(value));
}

function requireDirectory(path: string) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Cache namespace must be a regular directory.');
}

function engineFingerprint(): string | undefined {
  try {
    const packageRoot = extension === '.ts' ? '../../../package-lock.json' : '../../../../package-lock.json';
    const files = engineFiles.map(file => {
      const suffix = file.endsWith('components') && extension === '.ts' ? '.tsx' : extension;
      return sha256(readFileSync(new URL(`../../${file}${suffix}`, import.meta.url)));
    });
    return contentHash([cacheFolder, process.versions.node, process.platform, process.arch, sha256(readFileSync(new URL(packageRoot, import.meta.url))), files]);
  } catch {
    return undefined;
  }
}

export type CacheStage = 'layout' | 'html' | 'audit' | 'pptx-formula' | 'pptx-image';
type Dependencies = Record<string, unknown>;
export interface CacheEvent {stage: CacheStage; state: 'hit' | 'miss' | 'bypass'; reason?: string; elapsedMs: number; writeFailed?: boolean }
interface CacheEntry {key: string; dependencies: Record<string, string>; payload: string; digest: string }

export class RenderCache {
  readonly events: CacheEvent[] = [];
  private readonly root: string;
  private readonly engine = engineFingerprint();

  constructor(directory: string) { this.root = join(resolve(directory), cacheFolder); }

  static clear(directory: string) {
    // The requested root is host-owned. Only its RenderKit-owned namespace is removed.
    const path = join(resolve(directory), cacheFolder);
    try {
      requireDirectory(path);
      rmSync(path, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  bypass(stage: CacheStage, reason: string) {
    this.events.push({ stage, state: 'bypass', reason, elapsedMs: 0 });
  }

  get<T>(stage: CacheStage, identity: unknown, dependencies: Dependencies, compute: () => T): T {
    if (!this.engine) {
      this.bypass(stage, 'dependencies-unavailable');
      return compute();
    }
    const started = performance.now();
    const hashes = Object.fromEntries(Object.entries({ engine: this.engine, ...dependencies }).map(([label, value]) => [label, contentHash(value)]));
    const key = contentHash(hashes);
    const directory = join(this.root, stage);
    const target = join(directory, `${contentHash(identity)}.json`);
    let reason = 'empty';
    try {
      requireDirectory(this.root);
      requireDirectory(directory);
      const info = lstatSync(target);
      if (!info.isFile() || info.isSymbolicLink() || info.size > maxEntryBytes) throw new Error('Invalid cache file');
      const entry = JSON.parse(readFileSync(target, 'utf8')) as CacheEntry;
      if (!entry.dependencies || entry.key !== contentHash(entry.dependencies) || typeof entry.payload !== 'string' || entry.digest !== sha256(entry.payload)) throw new Error('Invalid cache entry');
      if (entry.key === key) {
        const value = deserialize(Buffer.from(entry.payload, 'base64')) as T;
        this.events.push({ stage, state: 'hit', elapsedMs: performance.now() - started });
        return value;
      }
      const changed = Object.keys(hashes).filter(label => hashes[label] !== entry.dependencies[label]);
      reason = `changed:${changed.join(',') || 'dependency-set'}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') reason = 'corrupt-or-unreadable';
    }
    const result = compute();
    const event: CacheEvent = { stage, state: 'miss', reason, elapsedMs: 0 };
    const temporary = join(directory, `${randomUUID()}.tmp`);
    try {
      const payload = serialize(result).toString('base64');
      const entry = JSON.stringify({ key, dependencies: hashes, payload, digest: sha256(payload) });
      if (Buffer.byteLength(entry) <= maxEntryBytes) {
        mkdirSync(this.root, { recursive: true });
        requireDirectory(this.root);
        mkdirSync(directory, { recursive: true });
        requireDirectory(directory);
        writeFileSync(temporary, entry, { flag: 'wx', mode: 0o600 });
        renameSync(temporary, target);
      } else event.reason = `${reason};entry-too-large`;
    } catch {
      event.writeFailed = true;
      try { rmSync(temporary, { force: true }); } catch { /* The render result remains usable. */ }
    }
    event.elapsedMs = performance.now() - started;
    this.events.push(event);
    return result;
  }

  stats() {
    const hits = this.events.filter(event => event.state === 'hit').length;
    const misses = this.events.filter(event => event.state === 'miss').length;
    return { hits, misses, bypasses: this.events.length - hits - misses, hitRate: hits + misses ? hits / (hits + misses) : null, events: this.events };
  }
}
