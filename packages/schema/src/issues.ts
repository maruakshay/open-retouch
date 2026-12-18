/** Machine-readable problems found in an edit file. Agents branch on `code`, humans read `message`. */
export type IssueCode =
  | 'invalid_json'
  | 'not_an_object'
  | 'unknown_kind'
  | 'schema'
  | 'unknown_field'
  | 'unknown_op'
  | 'wrong_list'
  | 'unknown_mask_type'
  | 'unknown_mask'
  | 'duplicate_id'
  | 'mask_cycle'
  | 'file_not_found'
  | 'path_outside_root'
  | 'unsupported_version'
  | 'outdated_version'
  | 'extends_cycle'
  | 'source_hash_mismatch'
  | 'unused_mask'
  | 'no_effect'
  | 'disabled_step'
  | 'no_exports'
  | 'image_specific_in_look'
  | 'unknown_layer_type'
  | 'clip_without_base'
  | 'smooth_handles_adjusted';

export type Severity = 'error' | 'warning';

export interface Issue {
  severity: Severity;
  code: IssueCode;
  /** JSON path inside the file, e.g. `steps[2].ev` or `masks.sky.refine.feather`. Empty for the whole file. */
  path: string;
  message: string;
  /** Concrete next action for the agent. */
  hint?: string;
  /** File the issue was found in, when it differs from the file being validated (e.g. an extended look). */
  file?: string;
  /** Id of the step or retouch operation the issue is about. Prefer it over the array index. */
  stepId?: string;
  /** Name of the mask the issue is about. */
  maskName?: string;
  /** Id of the (innermost) layer the issue is about. */
  layerId?: string;
}

export function formatPath(path: readonly PropertyKey[]): string {
  let out = '';
  for (const seg of path) {
    if (typeof seg === 'number') out += `[${seg}]`;
    else {
      const key = String(seg);
      out += /^[A-Za-z_$][\w$-]*$/.test(key) ? (out ? `.${key}` : key) : `[${JSON.stringify(key)}]`;
    }
  }
  return out;
}

export function levenshtein(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

/** Closest candidate within a small edit distance, for "did you mean" hints. */
export function didYouMean(input: string, candidates: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDist = Infinity;
  for (const c of candidates) {
    const d = levenshtein(input.toLowerCase(), c.toLowerCase());
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  const limit = Math.max(2, Math.floor(input.length / 3));
  return bestDist <= limit ? best : undefined;
}

export function suggestion(input: string, candidates: readonly string[]): string {
  const guess = didYouMean(input, candidates);
  return guess ? `Did you mean "${guess}"? ` : '';
}
