import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

// next/font/google only works under the Next compiler; the metadata object is
// all this test needs from the root layout.
vi.mock('next/font/google', () => ({
  Sora: () => ({ variable: '--font-display' }),
  IBM_Plex_Mono: () => ({ variable: '--font-mono' }),
}));

import { metadata } from '../app/layout';

const PUBLIC_DIR = path.resolve(__dirname, '..', '..', 'public');

/** Width and height from a PNG's IHDR chunk. */
function pngSize(file: string): { width: number; height: number } {
  const buf = fs.readFileSync(file);
  expect(buf.subarray(1, 4).toString('ascii')).toBe('PNG');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function imageUrls(images: unknown): string[] {
  const list = Array.isArray(images) ? images : [images];
  return list.map((img) => (typeof img === 'string' ? img : String((img as { url: unknown }).url)));
}

describe('social card image (#2113)', () => {
  const ogImages = imageUrls(metadata.openGraph?.images);
  const twitterImages = imageUrls(metadata.twitter?.images);

  it('references the same image for Open Graph and Twitter', () => {
    expect(ogImages).toEqual(['/opengraph-image.png']);
    expect(twitterImages).toEqual(['/opengraph-image.png']);
  });

  it.each([...new Set([...ogImages, ...twitterImages])])(
    'serves %s from public/ at the declared 1200x630 size',
    (url) => {
      const file = path.join(PUBLIC_DIR, url);
      expect(fs.existsSync(file)).toBe(true);
      expect(pngSize(file)).toEqual({ width: 1200, height: 630 });
    },
  );

  it('declares the dimensions the image file actually has', () => {
    const [declared] = metadata.openGraph!.images as Array<{ width: number; height: number }>;
    expect({ width: declared!.width, height: declared!.height }).toEqual(
      pngSize(path.join(PUBLIC_DIR, 'opengraph-image.png')),
    );
  });
});
