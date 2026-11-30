import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { imageSize } from 'image-size';
import type { Deck } from '../../schema/src/index.js';
import { maxInputBytes, RequestError, type ToolInput } from './contracts.js';

const pathError = () => new RequestError('INPUT_PATH', 'Use an available regular .md or .json file under the configured input root.');

export async function readDocument(root: string, source: ToolInput['document']): Promise<{ text: string; format: 'markdown' | 'json' }> {
  if (source.kind === 'inline') {
    if (Buffer.byteLength(source.text) > maxInputBytes) throw new RequestError('INPUT_LIMIT', 'Document exceeds 2 MiB.');
    return source;
  }
  const segments = source.path.split('/');
  const extension = extname(source.path).toLowerCase();
  if (!['.md', '.json'].includes(extension) || segments.some(part => !/^[\p{L}\p{N}_][\p{L}\p{N}_. -]*$/u.test(part) || /[. ]$/.test(part) || /^(con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)/i.test(part))) throw pathError();
  try {
    let candidate = root;
    for (const segment of segments) {
      candidate = join(candidate, segment);
      if ((await lstat(candidate)).isSymbolicLink()) throw pathError();
    }
    const canonical = await realpath(candidate);
    const subpath = relative(root, canonical);
    if (!subpath || subpath === '..' || subpath.startsWith(`..${sep}`) || isAbsolute(subpath)) throw pathError();
    const expected = await lstat(canonical, { bigint: true });
    if (!expected.isFile() || expected.nlink !== 1n) throw pathError();
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const handle = await open(canonical, flags);
    try {
      const file = await handle.stat({ bigint: true });
      if (!file.isFile() || file.nlink !== 1n || file.dev !== expected.dev || file.ino !== expected.ino) throw pathError();
      if (file.size > maxInputBytes) throw new RequestError('INPUT_LIMIT', 'Document exceeds 2 MiB.');
      const bytes = Buffer.alloc(maxInputBytes + 1);
      let used = 0;
      while (used < bytes.length) {
        const { bytesRead } = await handle.read(bytes, used, bytes.length - used, used);
        if (!bytesRead) break;
        used += bytesRead;
      }
      if (used > maxInputBytes) throw new RequestError('INPUT_LIMIT', 'Document exceeds 2 MiB.');
      return { text: bytes.subarray(0, used).toString('utf8'), format: extension === '.md' ? 'markdown' : 'json' };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw pathError();
  }
}

export function checkResourceLimits(deck: Deck): void {
  if (deck.slides.length > 50) throw new RequestError('INPUT_LIMIT', 'A deck can have at most 50 slides.');
  for (const slide of deck.slides) {
    if (slide.blocks.length > 40) throw new RequestError('INPUT_LIMIT', 'A slide can have at most 40 blocks.');
    for (const block of slide.blocks) {
      if ((block.type === 'table' && (block.rows.length > 100 || block.columns.length > 24)) ||
          (block.type === 'chart' && (block.labels.length > 100 || block.series.length > 12)) ||
          (block.type === 'formula' && block.latex.length > 2_000) ||
          (block.type === 'architecture' && block.edges.length > 96)) {
        throw new RequestError('INPUT_LIMIT', 'A table, chart, formula, or diagram exceeds its resource limits.');
      }
      if (block.type === 'image') {
        const payload = block.src.slice(block.src.indexOf(',') + 1);
        try {
          const image = imageSize(Buffer.from(payload, 'base64'));
          const expectedType = block.src.startsWith('data:image/png;') ? 'png' : 'jpg';
          if (image.type !== expectedType || !image.width || !image.height) throw new Error('Invalid raster');
          if (image.width * image.height > 16_000_000 || image.width > 8192 || image.height > 8192) {
            throw new RequestError('INPUT_LIMIT', 'A decoded image exceeds 16 megapixels or 8192 pixels per side.');
          }
        } catch (error) {
          if (error instanceof RequestError) throw error;
          throw new RequestError('IMAGE_INVALID', 'Use an embedded PNG or JPEG with a valid raster header.');
        }
      }
    }
  }
}
