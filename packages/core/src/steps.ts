/** Applying steps: op result → mask × opacity → blend mode, with Decontaminate Colors. */
import { compositeInto, type BlendMode } from './blend.js';
import { cloneImg, type Img } from './image.js';
import { decontaminate, type MaskContext } from './masks.js';
import { runOp, type OpContext, type StepDef } from './ops.js';

export interface StepEnv {
  masks: MaskContext;
  ops: OpContext;
  /** Called after each step (used for layered PSD export). */
  onStep?: (step: StepDef, after: Img, full: Img, mask: Float32Array | undefined) => void;
}

/**
 * Apply one step and return the new image. With a mask that has `decontaminate`, edge pixels
 * are treated as a mix of subject (F) and background (B) colors: the step is applied to F only,
 * so the background color showing through an edge never gets the subject's adjustment (no halo).
 */
export function applyStep(cur: Img, step: StepDef, env: StepEnv): Img {
  const mask = step.mask ? env.masks.get(step.mask) : undefined;
  const opacity = step.opacity ?? 1;
  const blend: BlendMode = step.blend ?? 'normal';
  let base = cloneImg(cur);
  let input = cur;
  if (mask && mask.decontaminate > 0) {
    const { fg, bg } = decontaminate(cur, mask.plane, mask.decontaminate, env.masks.long);
    base = bg;
    input = fg;
  }
  const full = runOp(input, step, env.ops);
  const plane = mask?.plane;
  compositeInto(base, full, blend, plane ? (i) => plane[i]! * opacity : () => opacity);
  env.onStep?.(step, base, full, plane);
  return base;
}

export function applySteps(img: Img, steps: readonly StepDef[] | undefined, env: StepEnv): Img {
  let cur = img;
  for (const s of steps ?? []) {
    if (s.enabled === false) continue;
    cur = applyStep(cur, s, env);
  }
  return cur;
}
