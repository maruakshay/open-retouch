/**
 * Decode and encode (D3, D4). sharp/libvips only does I/O and ICC transforms; every pixel
 * operation in between is ours, in Float32.
 */
import { deflateSync } from 'node:zlib';
import sharp, { type Metadata } from 'sharp';
import { initializeCanvas, writePsdBuffer, type Layer as PsdLayer } from 'ag-psd';
import {
  apply3,
  encoder,
  perceptualDecodeTable16,
  SPACES,
  workingTo,
  type RgbSpace,
} from './color.js';
import { iccProfilePath, makeIccProfile } from './icc.js';
import { newImg, RenderError, type Img, type Plane } from './image.js';

export interface Decoded {
  img: Img;
  /** Straight (unpremultiplied) alpha 0–1, when the file has an alpha channel and it was asked for. */
  alpha?: Plane;
  /** Size of the full-resolution, orientation-corrected image. */
  fullWidth: number;
  fullHeight: number;
}

/** Decode any sharp-supported file into linear Rec.2020 Float32, honoring its ICC profile and EXIF orientation. */
export async function decode(
  file: string | Buffer,
  options: { longEdge?: number; alpha?: boolean } = {},
): Promise<Decoded> {
  let meta: Metadata;
  try {
    meta = await sharp(file).metadata();
  } catch (e) {
    throw new RenderError(
      'decode_failed',
      `cannot read image${typeof file === 'string' ? ` "${file}"` : ''}: ${e instanceof Error ? e.message : String(e)}`,
      'Use a JPEG, PNG, WebP, AVIF, HEIF, TIFF or GIF file.',
    );
  }
  const swap = (meta.orientation ?? 1) >= 5;
  const fullWidth = (swap ? meta.height : meta.width) ?? 0;
  const fullHeight = (swap ? meta.width : meta.height) ?? 0;
  let p = sharp(file).rotate();
  if (options.longEdge && Math.max(fullWidth, fullHeight) > options.longEdge) {
    p = p.resize({
      width: options.longEdge,
      height: options.longEdge,
      fit: 'inside',
      kernel: 'lanczos3',
    });
  }
  const wantAlpha = options.alpha === true && meta.hasAlpha === true;
  // Note: no pipelineColourspace('rgb16') — with it, libvips mis-converts files without an
  // embedded profile. 16-bit sources keep 16-bit precision on this path (tested).
  p = p.withIccProfile(iccProfilePath(SPACES.rec2020)).toColourspace('rgb16');
  p = wantAlpha ? p.ensureAlpha() : p.removeAlpha();
  const { data, info } = await p.raw({ depth: 'ushort' }).toBuffer({ resolveWithObject: true });
  const u16 = new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2);
  const ch = info.channels;
  const n = info.width * info.height;
  const img = newImg(info.width, info.height);
  const table = perceptualDecodeTable16();
  const alpha = wantAlpha ? new Float32Array(n) : undefined;
  for (let i = 0; i < n; i++) {
    img.data[i * 3] = table[u16[i * ch]!]!;
    img.data[i * 3 + 1] = table[u16[i * ch + 1]!]!;
    img.data[i * 3 + 2] = table[u16[i * ch + 2]!]!;
    if (alpha) alpha[i] = u16[i * ch + 3]! / 65535;
  }
  return { img, ...(alpha ? { alpha } : {}), fullWidth, fullHeight };
}

export interface EncodeOptions {
  format: 'jpg' | 'png' | 'webp' | 'avif' | 'tiff';
  space: RgbSpace;
  bitDepth: 8 | 16;
  quality?: number;
  dpi?: number;
  exif?: Record<string, string>;
}

/** Working-space image → integer pixels in `space` (clipped). */
export function quantize(img: Img, space: RgbSpace, bitDepth: 8 | 16): Uint8Array | Uint16Array {
  const m = workingTo(space);
  const enc = encoder(space.curve);
  const n = img.width * img.height;
  const max = bitDepth === 16 ? 65535 : 255;
  const out = bitDepth === 16 ? new Uint16Array(n * 3) : new Uint8Array(n * 3);
  const d = img.data;
  for (let i = 0; i < n; i++) {
    const [r, g, b] = apply3(m, d[i * 3]!, d[i * 3 + 1]!, d[i * 3 + 2]!);
    out[i * 3] = Math.round(Math.min(1, Math.max(0, enc(r))) * max);
    out[i * 3 + 1] = Math.round(Math.min(1, Math.max(0, enc(g))) * max);
    out[i * 3 + 2] = Math.round(Math.min(1, Math.max(0, enc(b))) * max);
  }
  return out;
}

// --- PNG iCCP injection --------------------------------------------------------------------
// sharp converts pixels when it attaches a profile to raw input (it assumes the input is sRGB).
// So we write a profile-less PNG, insert our iCCP chunk, and let sharp re-encode from that file:
// its "convert from the embedded profile to the same profile" step is then an identity.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}
function withIccChunk(png: Buffer, icc: Buffer, name: string): Buffer {
  const ihdrEnd = 8 + 8 + 13 + 4; // signature + IHDR chunk
  const data = Buffer.concat([
    Buffer.from(`${name.slice(0, 79)}\0`, 'latin1'),
    Buffer.from([0]),
    deflateSync(icc),
  ]);
  return Buffer.concat([png.subarray(0, ihdrEnd), pngChunk('iCCP', data), png.subarray(ihdrEnd)]);
}

/** A PNG holding `pixels` tagged with `space`'s profile, with no color conversion applied. */
async function taggedPng(
  pixels: Uint8Array | Uint16Array,
  w: number,
  h: number,
  space: RgbSpace,
  bitDepth: 8 | 16,
): Promise<Buffer> {
  const png = await sharp(pixels, { raw: { width: w, height: h, channels: 3 } })
    .toColourspace(bitDepth === 16 ? 'rgb16' : 'srgb')
    .png({ compressionLevel: 6 })
    .toBuffer();
  return withIccChunk(png, makeIccProfile(space), space.description);
}

/** Encode a working-space image to a file format (not PSD). */
export async function encode(img: Img, o: EncodeOptions): Promise<Buffer> {
  const pixels = quantize(img, o.space, o.bitDepth);
  const tagged = await taggedPng(pixels, img.width, img.height, o.space, o.bitDepth);
  if (o.format === 'png' && !o.dpi && !o.exif) return tagged;
  let p = sharp(tagged).withIccProfile(iccProfilePath(o.space));
  if (o.bitDepth === 16) p = p.toColourspace('rgb16');
  if (o.dpi) p = p.withMetadata({ density: o.dpi });
  if (o.exif) p = p.withExif({ IFD0: o.exif });
  switch (o.format) {
    case 'jpg':
      return p
        .jpeg({ quality: o.quality ?? 90, mozjpeg: true, chromaSubsampling: '4:4:4' })
        .toBuffer();
    case 'webp':
      return p.webp({ quality: o.quality ?? 90 }).toBuffer();
    case 'avif':
      return p.avif({ quality: o.quality ?? 70 }).toBuffer();
    case 'tiff':
      return p.tiff({ compression: 'lzw' }).toBuffer();
    case 'png':
      return p.png({ compressionLevel: 6 }).toBuffer();
  }
}

// --- PSD -----------------------------------------------------------------------------------

let canvasReady = false;
function ensurePsdShim() {
  if (canvasReady) return;
  initializeCanvas(
    () => {
      throw new Error('canvas is not available');
    },
    (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
  );
  canvasReady = true;
}

export interface PsdLayerInput {
  name: string;
  img: Img;
  mask?: Plane;
  opacity?: number;
  hidden?: boolean;
}

function rgba(img: Img, space: RgbSpace, bitDepth: 8 | 16): Uint8Array | Uint16Array {
  const rgb = quantize(img, space, bitDepth);
  const n = img.width * img.height;
  const out = bitDepth === 16 ? new Uint16Array(n * 4) : new Uint8Array(n * 4);
  const max = bitDepth === 16 ? 65535 : 255;
  for (let i = 0; i < n; i++) {
    out[i * 4] = rgb[i * 3]!;
    out[i * 4 + 1] = rgb[i * 3 + 1]!;
    out[i * 4 + 2] = rgb[i * 3 + 2]!;
    out[i * 4 + 3] = max;
  }
  return out;
}

/** Write a PSD: the flattened composite plus, when given, pixel layers with layer masks. */
export function encodePsd(
  composite: Img,
  layers: PsdLayerInput[],
  space: RgbSpace,
  bitDepth: 8 | 16,
): Buffer {
  ensurePsdShim();
  const { width, height } = composite;
  const max = bitDepth === 16 ? 65535 : 255;
  const children: PsdLayer[] = layers.map((l) => {
    const layer: PsdLayer = {
      name: l.name,
      top: 0,
      left: 0,
      imageData: { width, height, data: rgba(l.img, space, bitDepth) },
      ...(l.opacity !== undefined ? { opacity: l.opacity } : {}),
      ...(l.hidden ? { hidden: true } : {}),
    };
    if (l.mask) {
      const m =
        bitDepth === 16 ? new Uint16Array(width * height * 4) : new Uint8Array(width * height * 4);
      for (let i = 0; i < width * height; i++) {
        const v = Math.round(Math.min(1, Math.max(0, l.mask[i]!)) * max);
        m[i * 4] = m[i * 4 + 1] = m[i * 4 + 2] = v;
        m[i * 4 + 3] = max;
      }
      layer.mask = { top: 0, left: 0, defaultColor: 0, imageData: { width, height, data: m } };
    }
    return layer;
  });
  const buf = writePsdBuffer(
    {
      width,
      height,
      bitsPerChannel: bitDepth,
      imageData: { width, height, data: rgba(composite, space, bitDepth) },
      ...(children.length ? { children } : {}),
      imageResources: { iccProfile: new Uint8Array(makeIccProfile(space)) },
    },
    { generateThumbnail: false },
  );
  return Buffer.from(buf);
}

/** Read the IFD0 text tags (Artist, Copyright, …) from a source file's EXIF. */
export async function readExifText(file: string): Promise<Record<string, string>> {
  const meta = await sharp(file).metadata();
  const exif = meta.exif;
  if (!exif || exif.length < 14) return {};
  // Skip the "Exif\0\0" header when present.
  const start = exif.subarray(0, 6).toString('latin1') === 'Exif\0\0' ? 6 : 0;
  const t = exif.subarray(start);
  const le = t.subarray(0, 2).toString('latin1') === 'II';
  const u16 = (o: number) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const u32 = (o: number) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  const names: Record<number, string> = {
    0x010e: 'ImageDescription',
    0x010f: 'Make',
    0x0110: 'Model',
    0x0131: 'Software',
    0x0132: 'DateTime',
    0x013b: 'Artist',
    0x8298: 'Copyright',
  };
  const out: Record<string, string> = {};
  try {
    const ifd = u32(4);
    const count = u16(ifd);
    for (let k = 0; k < count; k++) {
      const e = ifd + 2 + k * 12;
      const tag = u16(e),
        type = u16(e + 2),
        n = u32(e + 4);
      const name = names[tag];
      if (!name || type !== 2) continue;
      const off = n <= 4 ? e + 8 : u32(e + 8);
      const s = t
        .subarray(off, off + n)
        .toString('latin1')
        .replace(/\0+$/, '')
        .trim();
      if (s) out[name] = s;
    }
  } catch {
    return {};
  }
  return out;
}
