/**
 * @openretouch/core — the render engine. Decode → retouch → steps → layers → geometry → export,
 * in linear Rec.2020 Float32 (decisions D2–D4).
 */
export {
  renderDocument,
  exportRendered,
  sizeForExport,
  resolver,
  type RenderOptions,
  type RenderResult,
  type RenderWarning,
  type StepLayer,
  type ExportOptions,
  type ExportedFile,
} from './render.js';
export { decode, encode, encodePsd, quantize, type Decoded, type EncodeOptions } from './io.js';
export { MaskContext, type MaskResult } from './masks.js';
export { runOp, curveTable, type OpContext } from './ops.js';
export { applyStep, applySteps } from './steps.js';
export { applyGeometry } from './geometry.js';
export { parseCube, applyLut, type Lut } from './lut.js';
export { makeIccProfile, iccProfilePath } from './icc.js';
export { blendPixel, type BlendMode } from './blend.js';
export * as color from './color.js';
export { RenderError, newImg, type Img, type Plane } from './image.js';
