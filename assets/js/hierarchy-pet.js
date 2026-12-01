/** Browser codec for the bounded synthetic ElectionGuard transport. */
const DEFAULT_OPTION_COUNT = 3;
export const MIN_TRANSPORT_OPTIONS = 2;
export const MAX_TRANSPORT_OPTIONS = 46;
const POINTS = 10_000;
const BITS = 14;
const GROUP_BYTES = 512;
const SCALAR_BYTES = 32;
const CONTEXT_BYTES = 24_000;
const DEFAULT_TIMEOUT = 60_000;
const MAX_TIMEOUT = 180_000;

const errorMessages = Object.freeze({
  invalid_preparation: 'The prepared ballot is invalid.',
  invalid_allocation: 'Distribute exactly 10,000 points across the prepared options.',
  invalid_proof: 'The proof returned by the module has an invalid format.',
  unavailable: 'The synthetic proof module is unavailable.',
  failed: 'The synthetic proof could not be generated.',
  aborted: 'Proof generation was cancelled.',
  timeout: 'Proof generation exceeded the time limit.',
});

export class HierarchyProofError extends Error {
  constructor(code) {
    super(errorMessages[code]);
    this.name = 'HierarchyProofError';
    this.code = code;
  }
}

export function exactFields(value, fields) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function fixedHex(text, length) {
  return typeof text === 'string' && text.length === length && !/[^0-9a-f]/.test(text);
}

export function validatePublicPreparation(publicContext, binding) {
  if (typeof publicContext !== 'string' || !publicContext.length || publicContext.length > CONTEXT_BYTES
      || new TextEncoder().encode(publicContext).length > CONTEXT_BYTES || !fixedHex(binding, 64)) {
    throw new HierarchyProofError('invalid_preparation');
  }
}

function validOptionCount(count) {
  return Number.isInteger(count) && count >= MIN_TRANSPORT_OPTIONS && count <= MAX_TRANSPORT_OPTIONS;
}

function prepareSnapshot(preparation) {
  const required = ['public_context', 'binding', 'request_id', 'sequence'];
  if (!exactFields(preparation, required) && !exactFields(preparation, [...required, 'option_count'])) {
    throw new HierarchyProofError('invalid_preparation');
  }
  const {public_context, binding, request_id, sequence, option_count = DEFAULT_OPTION_COUNT} = preparation;
  if (!fixedHex(request_id, 32) || !Number.isSafeInteger(sequence) || sequence < 1 || !validOptionCount(option_count)) {
    throw new HierarchyProofError('invalid_preparation');
  }
  validatePublicPreparation(public_context, binding);
  return {public_context, binding, request_id, option_count};
}

export function validateAllocation(points, optionCount = DEFAULT_OPTION_COUNT) {
  if ((!Array.isArray(points) && !(points instanceof Uint32Array)) || !validOptionCount(optionCount) || points.length !== optionCount) {
    throw new HierarchyProofError('invalid_allocation');
  }
  const snapshot = new Uint32Array(optionCount);
  let sum = 0;
  for (let index = 0; index < optionCount; index++) {
    const point = points[index];
    if (!Number.isInteger(point) || point < 0 || point > POINTS) {
      throw new HierarchyProofError('invalid_allocation');
    }
    snapshot[index] = point;
    sum += point;
  }
  if (sum !== POINTS) throw new HierarchyProofError('invalid_allocation');
  return snapshot;
}

function canonicalBase64Url(text, byteCount) {
  if (typeof text !== 'string' || text.length !== Math.ceil(byteCount * 4 / 3) || /[^A-Za-z0-9_-]/.test(text)) {
    return false;
  }
  // The last base64url character's unused low bits must be zero.
  const remainingBytes = byteCount % 3;
  if (remainingBytes === 1) return 'AQgw'.includes(text.at(-1));
  if (remainingBytes === 2) return 'AEIMQUYcgkosw048'.includes(text.at(-1));
  return true;
}

export function validateWireProof(proof, optionCount = DEFAULT_OPTION_COUNT) {
  const ciphertextBytes = optionCount * BITS * 2 * GROUP_BYTES;
  const proofBytes = (optionCount * BITS * 2 + 1) * 2 * SCALAR_BYTES;
  if (!validOptionCount(optionCount) || !exactFields(proof, ['ciphertext_b64', 'proof_b64'])
      || !canonicalBase64Url(proof.ciphertext_b64, ciphertextBytes) || !canonicalBase64Url(proof.proof_b64, proofBytes)) {
    throw new HierarchyProofError('invalid_proof');
  }
  return {ciphertext_b64: proof.ciphertext_b64, proof_b64: proof.proof_b64};
}

/**
 * Create the POST body for a previously prepared synthetic ballot.
 * Only the worker receives points. This helper makes no HTTP API calls.
 * The caller can cancel with an AbortSignal or supply a bounded timeout.
 */
export async function generateHierarchyProof(preparation, allocation, {signal, timeoutMs = DEFAULT_TIMEOUT} = {}) {
  if (signal?.aborted) throw new HierarchyProofError('aborted');
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('Expected an AbortSignal.');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT) {
    throw new RangeError('Proof timeout must be between 1 and 180,000 milliseconds.');
  }
  const {request_id, public_context, binding, option_count} = prepareSnapshot(preparation);
  const points = validateAllocation(allocation, option_count);
  if (!globalThis.isSecureContext || typeof Worker !== 'function') {
    points.fill(0);
    throw new HierarchyProofError('unavailable');
  }

  let worker;
  try {
    worker = new Worker(new URL('/assets/js/hierarchy-pet-worker.js', location.origin), {type: 'module'});
  } catch {
    points.fill(0);
    throw new HierarchyProofError('unavailable');
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    function finish(error, proof) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      worker.terminate();
      if (error) reject(error);
      else resolve({request_id, ...proof});
    }
    const fail = code => finish(new HierarchyProofError(code));
    const abort = () => fail('aborted');
    const timer = setTimeout(() => fail('timeout'), timeoutMs);
    signal?.addEventListener('abort', abort, {once: true});
    if (signal?.aborted) {
      points.fill(0);
      abort();
      return;
    }

    worker.addEventListener('error', event => {
      event.preventDefault();
      fail('unavailable');
    });
    worker.addEventListener('messageerror', () => fail('failed'));
    worker.addEventListener('message', ({data}) => {
      if (exactFields(data, ['code']) && ['unavailable', 'failed', 'invalid_proof'].includes(data.code)) {
        fail(data.code);
        return;
      }
      if (!exactFields(data, ['proof'])) {
        fail('invalid_proof');
        return;
      }
      try {
        finish(null, validateWireProof(data.proof, option_count));
      } catch {
        fail('invalid_proof');
      }
    });
    try {
      worker.postMessage({public_context, binding, points}, [points.buffer]);
    } catch {
      if (points.byteLength) points.fill(0);
      fail('failed');
    }
  });
}
