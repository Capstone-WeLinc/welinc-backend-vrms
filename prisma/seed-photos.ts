import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import sharp from 'sharp';
import { processImage } from '../src/modules/attachments/image-pipeline';
import { PHOTO_DIR, type PhotoSource } from './seeds/photo-library';

// Spec 0032, AC-17: rebuilds the seed photo library from the originals listed in
// prisma/seeds/photos/sources.json. Each original is downloaded, cropped where the list says
// (a plate or a logo out of frame), shrunk to SOURCE_EDGE and run through processImage, so the
// committed pair is exactly what an upload of that photo would store: a JPEG with no metadata
// plus its WebP thumbnail. CREDITS.md is written from the same list.
//
//   npm run seed:photos                 every photo
//   npm run seed:photos -- brakes-01    only the named ones
//
// Needs the internet. The seed itself never downloads anything.

/** Longest edge of the shrunk original. A phone shot this size keeps the library a few MB. */
const SOURCE_EDGE = 1280;
const MAX_DOWNLOAD_BYTES = 30 * 1024 * 1024;
const PAUSE_MS = 3_000;
// Wikimedia refuses requests without a client name (HTTP 429)
const HEADERS = { 'User-Agent': 'welinc-vrms-seed-photos/1.0' };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function download(url: string): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, {
      headers: HEADERS,
      signal: AbortSignal.timeout(60_000),
    });
    if (res.status === 429 && attempt < 6) {
      // Wikimedia says how long to wait; otherwise back off a little more each time
      const wait = Number(res.headers.get('retry-after')) || attempt * 30;
      await sleep(Math.min(wait, 300) * 1000);
      continue;
    }
    if (!res.ok) throw new Error(`${res.status} from ${url}`);
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > MAX_DOWNLOAD_BYTES) throw new Error(`Too large: ${url}`);
    return body;
  }
}

/**
 * Wikimedia Commons originals can be 20 MB and are rate limited, so a Commons file is fetched
 * through its official resize at FETCH_EDGE (never enlarged), which still leaves room for a crop.
 */
const FETCH_EDGE = 2048;
export function fetchUrl(image: string): string {
  const commons =
    /^https:\/\/upload\.wikimedia\.org\/wikipedia\/commons\/[0-9a-f]\/[0-9a-f]{2}\/([^?]+)/.exec(
      image,
    );
  return commons
    ? `https://commons.wikimedia.org/wiki/Special:FilePath/${commons[1]}?width=${FETCH_EDGE}`
    : image;
}

async function build(source: PhotoSource) {
  const original = await download(fetchUrl(source.image));
  // Some hosts serve WebP; the shrink below turns every original into the JPEG a phone sends
  const { format } = await sharp(original).metadata();
  if (!format || !['jpeg', 'png', 'webp'].includes(format)) {
    throw new Error(
      `${source.file}: not a JPEG, PNG or WebP (${format ?? 'unknown'})`,
    );
  }
  let image = sharp(original).rotate();
  if (source.crop) {
    const { width = 0, height = 0 } = await sharp(original)
      .rotate()
      .metadata()
      .then((m) =>
        (m.orientation ?? 1) >= 5
          ? { width: m.height, height: m.width }
          : { width: m.width, height: m.height },
      );
    image = image.extract({
      left: Math.round(source.crop.left * width),
      top: Math.round(source.crop.top * height),
      width: Math.round(source.crop.width * width),
      height: Math.round(source.crop.height * height),
    });
  }
  const shrunk = await image
    .resize(SOURCE_EDGE, SOURCE_EDGE, {
      fit: 'inside',
      withoutEnlargement: true,
    })
    .jpeg({ quality: 95 })
    .toBuffer();
  const stored = await processImage(shrunk, 'image/jpeg');
  writeFileSync(join(PHOTO_DIR, `${source.file}.jpg`), stored.display);
  writeFileSync(join(PHOTO_DIR, `${source.file}.webp`), stored.thumbnail);
  console.log(
    `  ${source.file}: ${stored.width}x${stored.height}, ${Math.round(stored.display.length / 1024)} KB`,
  );
}

function credits(sources: PhotoSource[]): string {
  const lines = [
    '# Seed photo credits',
    '',
    'Spec 0032, AC-17. Every photo here is free to use under CC0 1.0 (public domain dedication),',
    'so no credit is required; it is given anyway. Each file is the original shrunk, cropped where',
    'noted and run through the upload pipeline (`processImage`), with all metadata removed.',
    'Rebuild them with `npm run seed:photos` after changing `sources.json`.',
    '',
    '| File | Repair group | Source | Author | License | Crop |',
    '|---|---|---|---|---|---|',
  ];
  for (const s of sources) {
    const title = s.title.replace(/\|/g, '/');
    lines.push(
      `| \`${s.file}.jpg\` | ${s.group} | [${title}](${s.page}) (${s.via}) | ${s.author ?? 'Not given'} | ${s.license} | ${s.crop ? 'yes' : 'no'} |`,
    );
  }
  return lines.join('\n') + '\n';
}

async function main() {
  const sources = JSON.parse(
    readFileSync(join(PHOTO_DIR, 'sources.json'), 'utf8'),
  ) as PhotoSource[];
  const only = new Set(process.argv.slice(2));
  const todo = only.size ? sources.filter((s) => only.has(s.file)) : sources;
  const unknown = [...only].filter((f) => !sources.some((s) => s.file === f));
  if (unknown.length)
    throw new Error(`Not in sources.json: ${unknown.join(', ')}`);

  console.log(`Rebuilding ${todo.length} seed photos...`);
  for (const source of todo) {
    await build(source);
    await sleep(PAUSE_MS);
  }
  writeFileSync(join(PHOTO_DIR, 'CREDITS.md'), credits(sources));
  console.log('Done. CREDITS.md written.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
