import { sha256 } from '../runtime/contract.js';
import { parseCheckoutIntentInput, type CheckoutIntent } from '../runtime/project-record.js';
import type { CheckoutEdit } from './checkout-journal.js';

export type CheckoutReplayObservation = Readonly<{ path: string; bytes: Buffer | null }>;
export type CheckoutReplayInput = Readonly<{
  intent: CheckoutIntent;
  /** Exact current bytes for every path in the saved intent, read under the project lock. */
  observed: readonly CheckoutReplayObservation[];
  /** Newly planned after-images. Unchanged paths may be absent from this list. */
  planned: readonly CheckoutEdit[];
}>;
export type CheckoutReplayResult =
  | { ok: true; edits: CheckoutEdit[] }
  | { ok: false; reason: string };

const fail = (reason: string): CheckoutReplayResult => ({ ok: false, reason });
const key = (path: string): string => path.toLowerCase();
const imageHash = (bytes: Buffer | null): string | null => bytes === null ? null : sha256(bytes);

/**
 * Reconstructs every edit in the persisted journal's original order. Completed
 * and already-written images come from exact current bytes; not-yet-written
 * images come from the new planner and must still match the saved after-hash.
 * The caller must collect `observed` under its project lock and verify local
 * Git/config/runtime state separately before executing the returned edits.
 */
export function rebuildPendingCheckoutEdits(input: CheckoutReplayInput): CheckoutReplayResult {
  let trustedSteps;
  try {
    trustedSteps = parseCheckoutIntentInput({ generation: input.intent.pin.generation,
      steps: input.intent.steps, ownedBlockHashes: input.intent.ownedBlockHashes }).steps;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  if (!Number.isSafeInteger(input.intent.completed) || input.intent.completed < 0 || input.intent.completed > trustedSteps.length) {
    return fail('pending checkout completion index is invalid');
  }

  const observed = new Map<string, CheckoutReplayObservation>();
  for (const entry of input.observed) {
    if (typeof entry.path !== 'string' || (entry.bytes !== null && !Buffer.isBuffer(entry.bytes))) {
      return fail('pending checkout observation is invalid');
    }
    const mapKey = key(entry.path);
    if (observed.has(mapKey)) return fail(`duplicate pending checkout observation: ${entry.path}`);
    observed.set(mapKey, { path: entry.path, bytes: entry.bytes === null ? null : Buffer.from(entry.bytes) });
  }
  if (observed.size !== trustedSteps.length) return fail('pending checkout observations do not cover the saved intent exactly');

  const planned = new Map<string, CheckoutEdit>();
  for (const edit of input.planned) {
    if (typeof edit.path !== 'string' || (edit.after !== null && !Buffer.isBuffer(edit.after))) {
      return fail('new checkout plan contains an invalid edit');
    }
    const mapKey = key(edit.path);
    if (planned.has(mapKey)) return fail(`duplicate newly planned checkout edit: ${edit.path}`);
    if (!trustedSteps.some(step => key(step.path) === mapKey)) return fail(`new checkout plan contains a path outside the pending intent: ${edit.path}`);
    planned.set(mapKey, { ...edit, after: edit.after === null ? null : Buffer.from(edit.after) });
  }

  const edits: CheckoutEdit[] = [];
  for (const [index, step] of trustedSteps.entries()) {
    const mapKey = key(step.path);
    const observation = observed.get(mapKey);
    if (!observation || observation.path !== step.path) return fail(`pending checkout observation path differs: ${step.path}`);
    const currentHash = imageHash(observation.bytes);
    const candidate = planned.get(mapKey);
    let after: Buffer | null;

    if (index < input.intent.completed) {
      if (currentHash !== step.afterHash) return fail(`completed pending checkout step drifted: ${step.path}`);
      after = observation.bytes === null ? null : Buffer.from(observation.bytes);
    } else if (currentHash === step.afterHash) {
      after = observation.bytes === null ? null : Buffer.from(observation.bytes);
    } else if (currentHash === step.beforeHash) {
      if (!candidate || candidate.path !== step.path || candidate.subject !== step.subject
        || candidate.beforeHash !== step.beforeHash || imageHash(candidate.after) !== step.afterHash) {
        return fail(`new plan cannot reproduce pending checkout after-image: ${step.path}`);
      }
      after = candidate.after === null ? null : Buffer.from(candidate.after);
    } else {
      return fail(`pending checkout bytes match neither saved before nor after image: ${step.path}`);
    }

    if (candidate && (candidate.path !== step.path || candidate.subject !== step.subject
      || imageHash(candidate.after) !== step.afterHash
      || candidate.beforeHash !== currentHash)) {
      return fail(`new plan conflicts with pending checkout step: ${step.path}`);
    }
    edits.push({ subject: step.subject, path: step.path, beforeHash: step.beforeHash, after });
  }
  return { ok: true, edits };
}
