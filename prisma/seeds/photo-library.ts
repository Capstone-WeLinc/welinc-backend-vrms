import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import sharp from 'sharp';

// Spec 0032, AC-17: the seed photo library. sources.json lists each photo; the folder holds the
// stored pairs that `npm run seed:photos` builds (`<file>.jpg` as processImage stores it, plus
// `<file>.webp`, its thumbnail).

export const PHOTO_DIR = join(__dirname, 'photos');

/** The issue categories a proof photo can show, plus Vehicle for the Before shots. */
export type PhotoGroup =
  | 'Brakes'
  | 'Engine'
  | 'Cooling'
  | 'Electrical'
  | 'Suspension'
  | 'Transmission'
  | 'General'
  | 'Vehicle';

export type PhotoSource = {
  file: string;
  group: PhotoGroup;
  title: string;
  /** The page that names the author and license. */
  page: string;
  /** The original the rebuild downloads. */
  image: string;
  author: string | null;
  license: string;
  via: string;
  /** Fractions of the upright original, to keep a plate or logo out of frame. */
  crop?: { left: number; top: number; width: number; height: number };
};

export type LibraryPhoto = {
  file: string;
  group: PhotoGroup;
  display: Buffer;
  thumbnail: Buffer;
  sha256: string;
  width: number;
  height: number;
};

/** Every photo in sources.json, read from disk with the facts the attachment row needs. */
export async function loadPhotoLibrary(): Promise<LibraryPhoto[]> {
  const sources = JSON.parse(
    readFileSync(join(PHOTO_DIR, 'sources.json'), 'utf8'),
  ) as PhotoSource[];
  const photos: LibraryPhoto[] = [];
  for (const source of sources) {
    const display = readFileSync(join(PHOTO_DIR, `${source.file}.jpg`));
    const thumbnail = readFileSync(join(PHOTO_DIR, `${source.file}.webp`));
    const { width, height } = await sharp(display).metadata();
    photos.push({
      file: source.file,
      group: source.group,
      display,
      thumbnail,
      sha256: createHash('sha256').update(display).digest('hex'),
      width: width,
      height: height,
    });
  }
  return photos;
}
