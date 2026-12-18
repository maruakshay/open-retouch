/** Adobe/Resolve `.cube` LUTs: 1D and 3D, with DOMAIN_MIN/MAX. Applied to sRGB-encoded values. */
import { RenderError } from './image.js';

export interface Lut {
  kind: '1d' | '3d';
  size: number;
  /** RGB triples. 3D: red varies fastest (the .cube order). */
  table: Float32Array;
  domainMin: [number, number, number];
  domainMax: [number, number, number];
}

export function parseCube(text: string, file = 'LUT'): Lut {
  let size = 0,
    kind: Lut['kind'] | undefined;
  let domainMin: [number, number, number] = [0, 0, 0],
    domainMax: [number, number, number] = [1, 1, 1];
  const values: number[] = [];
  const bad = (msg: string) =>
    new RenderError(
      'invalid_lut',
      `${file}: ${msg}`,
      'Use a valid .cube file (LUT_3D_SIZE or LUT_1D_SIZE followed by RGB rows).',
    );
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [key, ...rest] = line.split(/\s+/);
    if (key === 'TITLE') continue;
    if (key === 'LUT_3D_SIZE' || key === 'LUT_1D_SIZE') {
      size = parseInt(rest[0] ?? '', 10);
      kind = key === 'LUT_3D_SIZE' ? '3d' : '1d';
      if (!(size >= 2 && size <= (kind === '3d' ? 256 : 65536))) throw bad(`bad ${key} ${rest[0]}`);
      continue;
    }
    if (key === 'DOMAIN_MIN' || key === 'DOMAIN_MAX') {
      const v = rest.map(Number) as [number, number, number];
      if (v.length !== 3 || v.some((x) => !Number.isFinite(x))) throw bad(`bad ${key}`);
      if (key === 'DOMAIN_MIN') domainMin = v;
      else domainMax = v;
      continue;
    }
    if (/^[A-Z_]+$/.test(key ?? '')) continue; // unknown keyword (e.g. LUT_3D_INPUT_RANGE handled loosely)
    const nums = line.split(/\s+/).map(Number);
    if (nums.length !== 3 || nums.some((x) => !Number.isFinite(x)))
      throw bad(`cannot read row "${line.slice(0, 40)}"`);
    values.push(...nums);
  }
  if (!kind) throw bad('missing LUT_3D_SIZE or LUT_1D_SIZE');
  const expected = (kind === '3d' ? size ** 3 : size) * 3;
  if (values.length !== expected)
    throw bad(`expected ${expected / 3} rows, found ${values.length / 3}`);
  return { kind, size, table: Float32Array.from(values), domainMin, domainMax };
}

/** Apply a LUT to one sRGB-encoded pixel (inputs are clamped to the LUT domain). */
export function applyLut(l: Lut, r: number, g: number, b: number): [number, number, number] {
  const n = l.size - 1,
    t = l.table;
  const norm = (v: number, c: 0 | 1 | 2) => {
    const x = (v - l.domainMin[c]) / (l.domainMax[c] - l.domainMin[c] || 1);
    return Math.min(1, Math.max(0, x)) * n;
  };
  const x = norm(r, 0),
    y = norm(g, 1),
    z = norm(b, 2);
  if (l.kind === '1d') {
    const one = (v: number, c: number) => {
      const i = Math.min(n - 1, Math.floor(v)),
        f = v - i;
      return t[i * 3 + c]! + (t[(i + 1) * 3 + c]! - t[i * 3 + c]!) * f;
    };
    return [one(x, 0), one(y, 1), one(z, 2)];
  }
  const x0 = Math.min(n - 1, Math.floor(x)),
    y0 = Math.min(n - 1, Math.floor(y)),
    z0 = Math.min(n - 1, Math.floor(z));
  const fx = x - x0,
    fy = y - y0,
    fz = z - z0,
    s = l.size;
  const at = (i: number, j: number, k: number, c: number) => t[((k * s + j) * s + i) * 3 + c]!;
  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const c00 = at(x0, y0, z0, c) * (1 - fx) + at(x0 + 1, y0, z0, c) * fx;
    const c10 = at(x0, y0 + 1, z0, c) * (1 - fx) + at(x0 + 1, y0 + 1, z0, c) * fx;
    const c01 = at(x0, y0, z0 + 1, c) * (1 - fx) + at(x0 + 1, y0, z0 + 1, c) * fx;
    const c11 = at(x0, y0 + 1, z0 + 1, c) * (1 - fx) + at(x0 + 1, y0 + 1, z0 + 1, c) * fx;
    out[c] = (c00 * (1 - fy) + c10 * fy) * (1 - fz) + (c01 * (1 - fy) + c11 * fy) * fz;
  }
  return out;
}
