import path from 'node:path';
import { EXPORT_FORMATS, EXPORT_PRESETS, type EditDocument } from '@openretouch/schema';
import { loadEditFile } from '@openretouch/schema/node';
import { exportRendered, RenderError, renderDocument } from '@openretouch/core';
import { EXIT, printJson, type CliIO } from '../io.js';
import { summarize } from './validate.js';

export interface RenderCliOptions {
  proxy?: string | boolean;
  out?: string;
  root?: string;
  allowOutsideRoot?: boolean;
}

export interface ExportCliOptions {
  format?: string;
  preset?: string;
  out?: string;
  root?: string;
  allowOutsideRoot?: boolean;
}

const rel = (p: string) => {
  const r = path.relative(process.cwd(), p);
  return r.startsWith('..') ? p : r.split(path.sep).join('/') || '.';
};
const baseName = (file: string) => path.basename(file).replace(/\.json$/i, '');

function fail(io: CliIO, e: unknown): number {
  if (e instanceof RenderError) {
    printJson(io, {
      ok: false,
      error: {
        code: e.code,
        message: e.message,
        ...(e.path ? { path: e.path } : {}),
        ...(e.hint ? { hint: e.hint } : {}),
      },
    });
    return EXIT.invalid;
  }
  throw e;
}

async function load(file: string, o: { root?: string; allowOutsideRoot?: boolean }, io: CliIO) {
  const r = await loadEditFile(file, {
    ...(o.root ? { root: o.root } : {}),
    ...(o.allowOutsideRoot ? { allowOutsideRoot: true } : {}),
  });
  if (!r.ok || !r.document || !r.sourcePath) {
    const s = summarize(r);
    printJson(
      io,
      r.kind === 'look' && r.ok
        ? {
            ok: false,
            error: {
              code: 'cannot_render_look',
              message: 'a look file has no source image',
              hint: 'Render an edit file that "extends" this look.',
            },
          }
        : { ...s, ok: false },
    );
    return undefined;
  }
  return r as typeof r & { document: EditDocument; sourcePath: string };
}

/** `openretouch render`: one preview image (a proxy by default with --proxy). */
export async function renderCommand(file: string, o: RenderCliOptions, io: CliIO): Promise<number> {
  const r = await load(file, o, io);
  if (!r) return EXIT.invalid;
  const proxy =
    o.proxy === undefined || o.proxy === false
      ? undefined
      : o.proxy === true
        ? 1600
        : Number(o.proxy);
  if (proxy !== undefined && !(Number.isInteger(proxy) && proxy >= 16 && proxy <= 20000)) {
    printJson(io, {
      ok: false,
      error: {
        code: 'usage',
        message: `--proxy must be a long edge in pixels (16–20000), got "${String(o.proxy)}"`,
        hint: 'Use --proxy (1600 px) or e.g. --proxy 1200.',
      },
    });
    return EXIT.usage;
  }
  const out = path.resolve(
    o.out ?? path.join(path.dirname(r.file), `${baseName(r.file)}.render.jpg`),
  );
  const ext = path
    .extname(out)
    .slice(1)
    .toLowerCase()
    .replace('jpeg', 'jpg')
    .replace('tif', 'tiff');
  const format = (['jpg', 'png', 'webp', 'avif', 'tiff'] as const).find((f) => f === ext);
  if (!format) {
    printJson(io, {
      ok: false,
      error: {
        code: 'usage',
        message: `cannot write "${path.basename(out)}": use .jpg, .png, .webp, .avif or .tif`,
        hint: 'For PSD use `openretouch export`.',
      },
    });
    return EXIT.usage;
  }
  try {
    const t0 = performance.now();
    const res = await renderDocument(r.document, {
      baseDir: path.dirname(r.file),
      sourcePath: r.sourcePath,
      root: r.root,
      ...(o.allowOutsideRoot ? { allowOutsideRoot: true } : {}),
      ...(proxy ? { proxyLongEdge: proxy } : {}),
    });
    const { files, warnings } = await exportRendered(r.document, res, {
      outDir: path.dirname(out),
      name: baseName(out),
      sourcePath: r.sourcePath,
      exports: [
        {
          format,
          filename: path.basename(out),
          ...(format === 'jpg' ? { quality: 90 } : {}),
          metadata: 'none',
        },
      ],
    });
    printJson(io, {
      ok: true,
      file: rel(files[0]!.file),
      width: files[0]!.width,
      height: files[0]!.height,
      proxy: res.proxy,
      source: { width: res.sourceWidth, height: res.sourceHeight },
      ms: Math.round(performance.now() - t0),
      timings: res.timings,
      warnings: [...r.warnings, ...res.warnings, ...warnings],
    });
    return EXIT.ok;
  } catch (e) {
    return fail(io, e);
  }
}

/** `openretouch export`: every export in the file (or one overridden by flags), full resolution. */
export async function exportCommand(file: string, o: ExportCliOptions, io: CliIO): Promise<number> {
  if (o.format && !(EXPORT_FORMATS as readonly string[]).includes(o.format)) {
    printJson(io, {
      ok: false,
      error: {
        code: 'usage',
        message: `unknown format "${o.format}"`,
        hint: `Use one of: ${EXPORT_FORMATS.join(', ')}.`,
      },
    });
    return EXIT.usage;
  }
  if (o.preset && !(o.preset in EXPORT_PRESETS)) {
    printJson(io, {
      ok: false,
      error: {
        code: 'usage',
        message: `unknown preset "${o.preset}"`,
        hint: `Use one of: ${Object.keys(EXPORT_PRESETS).join(', ')}.`,
      },
    });
    return EXIT.usage;
  }
  const r = await load(file, o, io);
  if (!r) return EXIT.invalid;
  const doc = r.document;
  const exports =
    o.format || o.preset
      ? [
          {
            format: (o.format ??
              doc.exports?.[0]?.format ??
              'jpg') as (typeof EXPORT_FORMATS)[number],
            ...(o.preset ? { preset: o.preset as keyof typeof EXPORT_PRESETS } : {}),
          },
        ]
      : undefined;
  const list = exports ?? doc.exports ?? [];
  try {
    const t0 = performance.now();
    const res = await renderDocument(doc, {
      baseDir: path.dirname(r.file),
      sourcePath: r.sourcePath,
      root: r.root,
      ...(o.allowOutsideRoot ? { allowOutsideRoot: true } : {}),
      collectStepLayers: list.some(
        (e) => e.format === 'psd' && 'layered' in e && e.layered === true,
      ),
    });
    const out = await exportRendered(doc, res, {
      outDir: path.resolve(o.out ?? path.dirname(r.file)),
      name: baseName(r.file),
      sourcePath: r.sourcePath,
      ...(exports ? { exports } : {}),
    });
    printJson(io, {
      ok: true,
      files: out.files.map((f) => ({ ...f, file: rel(f.file) })),
      ms: Math.round(performance.now() - t0),
      timings: res.timings,
      warnings: [...r.warnings, ...res.warnings, ...out.warnings],
    });
    return EXIT.ok;
  } catch (e) {
    return fail(io, e);
  }
}
