import {
  exactFields, generateHierarchyProof, MAX_TRANSPORT_OPTIONS, MIN_TRANSPORT_OPTIONS, validatePublicPreparation,
  validateWireProof,
} from './hierarchy-pet.js';
import {button} from './hierarchy-dom.js';

const PATH = '/api/hierarchy/lab';
const RECEIPT_STATES = new Set(['queued', 'received', 'accepted', 'included', 'superseded', 'rejected']);
const REQUEST_ID = /^[0-9a-f]{32}$/;
const REVISION = /^[0-9a-f]{64}$/;
const LEGACY_PENDING_PREFIX = 'hierarchy.pending-vote.v1:';
const PENDING_PREFIX = 'hierarchy.pending-vote.v2:';
const MAX_STORED_LENGTH = 1_000_000;
// LocalStorage enumeration is synchronous. Yield between bounded batches so a
// large origin cannot monopolize the UI; report the cap instead of silently
// presenting a partial portfolio as complete.
const MAX_PORTFOLIO_SCAN_KEYS = 32768;
const PORTFOLIO_SCAN_BATCH = 256;

function labPath(scopedElectionId) {
  if (scopedElectionId === undefined) return PATH;
  if (typeof scopedElectionId !== 'string' || !/^[0-9a-f]{32}$/.test(scopedElectionId)) {
    throw new Error('Unexpected scoped election');
  }
  return `${PATH}/elections/${scopedElectionId}`;
}

export function labVotingEnabled(capabilities) {
  return capabilities?.lab_enabled === true && capabilities.vote_enabled === true;
}

export function canVoteInLab(capabilities, detail) {
  const optionCount = detail?.options?.length;
  return labVotingEnabled(capabilities) && validNetworkScope(capabilities?.network_scope_id)
    && detail?.lab_enabled === true && detail.status === 'open'
    && detail.eligible === true && optionCount >= MIN_TRANSPORT_OPTIONS && optionCount <= MAX_TRANSPORT_OPTIONS;
}

export function checkedReceipt(receipt, electionId, requestId, sequence, scopeId, expectedDigest) {
  if (receipt?.election_id !== electionId || receipt.request_id !== requestId
      || receipt.sequence !== sequence || !RECEIPT_STATES.has(receipt.status)
      || !validNetworkScope(scopeId) || receipt.network_scope_id !== scopeId
      || typeof expectedDigest !== 'string' || !REVISION.test(expectedDigest)
      || receipt.local_envelope_digest !== expectedDigest) {
    throw new Error('Unexpected local receipt');
  }
  return receipt;
}

function validSequence(sequence) {
  return Number.isSafeInteger(sequence) && sequence >= 1;
}

function checkedPending(pending, optionCount) {
  if (!exactFields(pending, ['envelope', 'sequence']) || !validSequence(pending.sequence)
      || !exactFields(pending.envelope, ['request_id', 'ciphertext_b64', 'proof_b64'])) {
    throw new Error('Invalid stored encrypted vote');
  }
  const {request_id, ...proof} = pending.envelope;
  if (typeof request_id !== 'string' || !REQUEST_ID.test(request_id)) throw new Error('Invalid stored request ID');
  return {envelope: {request_id, ...validateWireProof(proof, optionCount)}, sequence: pending.sequence};
}

// Fingerprint the exact locally stored v1 envelope; this does not authenticate
// the relay, attest the organizer's receipt, or prove inclusion in the tally.
export async function localEnvelopeDigest(pending, {electionId, revision, contextDigest, optionCount}) {
  if (typeof electionId !== 'string' || !REQUEST_ID.test(electionId)
      || typeof revision !== 'string' || !REVISION.test(revision)
      || typeof contextDigest !== 'string' || !REVISION.test(contextDigest)) {
    throw new Error('Invalid envelope context');
  }
  const record = checkedPending(pending, optionCount);
  // All fields are validated ASCII; this key order is the Python contract's
  // sorted-key canonical JSON order, without spaces.
  const envelope = {
    ciphertext_b64: record.envelope.ciphertext_b64,
    context_digest: contextDigest,
    election_id: electionId,
    proof_b64: record.envelope.proof_b64,
    request_id: record.envelope.request_id,
    revision,
    schema_version: 1,
    sequence: record.sequence,
  };
  const input = new TextEncoder().encode(`syftbox-voting:budget-ballot-envelope:v1\n${JSON.stringify(envelope)}`);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', input);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function validNetworkScope(scopeId) {
  return typeof scopeId === 'string' && REVISION.test(scopeId);
}

export function pendingVoteStore({email, scopeId, electionId, revision, contextDigest = null, optionCount}) {
  if (typeof email !== 'string' || !email.includes('@') || email.length > 254
      || !validNetworkScope(scopeId)
      || typeof electionId !== 'string' || !REQUEST_ID.test(electionId)
      || typeof revision !== 'string' || !REVISION.test(revision) || !Number.isInteger(optionCount)
      || typeof contextDigest !== 'string' || !REVISION.test(contextDigest)
      || optionCount < MIN_TRANSPORT_OPTIONS || optionCount > MAX_TRANSPORT_OPTIONS) return null;
  const scope = `${PENDING_PREFIX}${JSON.stringify([scopeId, email, electionId, revision, contextDigest])}:`;

  function readKey(storage, key) {
    const id = key.slice(scope.length);
    if (!REQUEST_ID.test(id)) return null;
    const raw = storage.getItem(key);
    if (!raw || raw.length > MAX_STORED_LENGTH) return null;
    try {
      const pending = checkedPending(JSON.parse(raw), optionCount);
      return pending.envelope.request_id === id ? pending : null;
    } catch {
      return null;
    }
  }

  function readChecked(candidateKeys) {
    try {
      const storage = window.localStorage;
      let latest = null;
      for (const key of candidateKeys ?? Object.keys(storage)) {
        if (!key.startsWith(scope)) continue;
        const pending = readKey(storage, key);
        if (pending && (!latest || pending.sequence > latest.sequence)) latest = pending;
      }
      return {pending: latest, incomplete: false};
    } catch {
      return {pending: null, incomplete: true};
    }
  }
  return {
    readChecked,
    read(candidateKeys) {
      return readChecked(candidateKeys).pending;
    },
    save(pending) {
      const record = checkedPending(pending, optionCount);
      const encoded = JSON.stringify(record);
      try {
        if (encoded.length > MAX_STORED_LENGTH) throw new Error('Stored vote is too large');
        window.localStorage.setItem(`${scope}${record.envelope.request_id}`, encoded);
      } catch {
        throw Object.assign(new Error('Could not save the encrypted vote on this device'), {code: 'storage'});
      }
    },
  };
}

async function scanStorageKeys() {
  const observedKeys = [];
  let incomplete = false;
  try {
    const storage = window.localStorage;
    const initialLength = storage.length;
    const limit = Math.min(initialLength, MAX_PORTFOLIO_SCAN_KEYS);
    incomplete = initialLength > limit;
    for (let index = 0; index < limit; index++) {
      if (index > 0 && index % PORTFOLIO_SCAN_BATCH === 0) {
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      const key = storage.key(index);
      if (typeof key !== 'string' || key.length > 2048) {
        // Keep the snapshot bounded, and do not describe the scan as complete
        // if storage no longer provides a normal key at this position.
        observedKeys.push(null);
        incomplete = true;
        continue;
      }
      observedKeys.push(key);
    }
    // Check the sequence again as well as the length: a removal and addition
    // can keep the size unchanged while shifting a vote past the first pass.
    // Two observations do not prove that no transient mutation occurred.
    if (storage.length !== initialLength) incomplete = true;
    for (let index = 0; index < limit; index++) {
      if (index > 0 && index % PORTFOLIO_SCAN_BATCH === 0) {
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      if (storage.key(index) !== observedKeys[index]) {
        incomplete = true;
        break;
      }
    }
    if (storage.length !== initialLength) incomplete = true;
  } catch {
    incomplete = true;
  }
  return {keys: observedKeys.filter(key => key !== null), incomplete};
}

export async function pendingVoteCandidates(email, scopeId) {
  if (typeof email !== 'string' || !email.includes('@') || email.length > 254
      || !validNetworkScope(scopeId)) return {items: [], incomplete: true};
  const prefix = `${PENDING_PREFIX}${JSON.stringify([scopeId, email]).slice(0, -1)},`;
  const groups = new Map();
  const scan = await scanStorageKeys();
  for (const key of scan.keys) {
    if (!key.startsWith(prefix) || key.at(-33) !== ':' || !REQUEST_ID.test(key.slice(-32))) continue;
    let parts;
    try { parts = JSON.parse(key.slice(PENDING_PREFIX.length, -33)); } catch { continue; }
    if (!Array.isArray(parts) || parts.length !== 5 || typeof parts[2] !== 'string' || !REQUEST_ID.test(parts[2])) continue;
    const id = parts[2];
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(key);
  }
  return {items: [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)), incomplete: scan.incomplete};
}

function legacyKeyParts(key, email) {
  const prefix = typeof key === 'string' && key.startsWith(LEGACY_PENDING_PREFIX) ? LEGACY_PENDING_PREFIX
    : typeof key === 'string' && key.startsWith(PENDING_PREFIX) ? PENDING_PREFIX : null;
  if (!prefix || key.length > 2048
      || key.at(-33) !== ':' || !REQUEST_ID.test(key.slice(-32))) return null;
  let parts;
  try { parts = JSON.parse(key.slice(prefix.length, -33)); } catch { return null; }
  if (!Array.isArray(parts) || parts.length !== 5 || typeof parts[0] !== 'string' || parts[0].length > 512
      || (prefix === PENDING_PREFIX && !validNetworkScope(parts[0]))
      || parts[1] !== email || typeof parts[2] !== 'string' || !REQUEST_ID.test(parts[2])
      || typeof parts[3] !== 'string' || !REVISION.test(parts[3])
      || (parts[4] !== null && (typeof parts[4] !== 'string' || !REVISION.test(parts[4])))
      || key !== `${prefix}${JSON.stringify(parts)}:${key.slice(-32)}`) return null;
  return parts;
}

export async function legacyVoteCandidates(email) {
  if (typeof email !== 'string' || !email.includes('@') || email.length > 254) return {items: [], incomplete: true};
  const scan = await scanStorageKeys();
  const items = [];
  let incomplete = scan.incomplete;
  for (const key of scan.keys) {
    const prefix = key.startsWith(LEGACY_PENDING_PREFIX) ? LEGACY_PENDING_PREFIX
      : key.startsWith(PENDING_PREFIX) ? PENDING_PREFIX : null;
    if (!prefix) continue;
    const parts = legacyKeyParts(key, email);
    if (parts) items.push({key, electionId: parts[2]});
    else {
      try {
        const parsed = JSON.parse(key.slice(prefix.length, -33));
        if (!Array.isArray(parsed) || parsed[1] === email) incomplete = true;
      } catch { incomplete = true; }
    }
  }
  return {items: items.sort((a, b) => a.key.localeCompare(b.key)), incomplete};
}

export async function prepareLabEnvelope(api, points, {signal, onEncryption, scopedElectionId, contextDigest, scopeId}) {
  if (!validNetworkScope(scopeId)) throw Object.assign(new Error('Network scope unavailable.'), {code: 'ineligible'});
  const response = await api(`${labPath(scopedElectionId)}/v2/prepare`, {}, {signal, scopeId});
  if (response?.network_scope_id !== scopeId) throw Object.assign(new Error('Network scope changed.'), {code: 'ineligible'});
  const {network_scope_id: ignoredScope, ...slot} = response;
  signal.throwIfAborted();
  validatePublicPreparation(slot.public_context, slot.binding);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(slot.public_context));
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  if (contextDigest !== undefined && hex !== contextDigest) {
    throw Object.assign(new Error('Laboratory context changed.'), {code: 'ineligible'});
  }
  signal.throwIfAborted();
  onEncryption();
  const envelope = await generateHierarchyProof(slot, points, {signal});
  return {envelope, sequence: slot.sequence, ...(contextDigest === undefined ? {preparedContextDigest: hex} : {})};
}

export async function submitLabEnvelope(api, electionId, pending, scoped = false, scopeId, expectedDigest) {
  if (!validNetworkScope(scopeId) || typeof expectedDigest !== 'string' || !REVISION.test(expectedDigest)) {
    throw Object.assign(new Error('Network scope or local digest unavailable.'), {code: 'ineligible'});
  }
  const receipt = await api(`${labPath(scoped ? electionId : undefined)}/v2/ballots`, pending.envelope, {scopeId});
  return checkedReceipt(receipt, electionId, pending.envelope.request_id, pending.sequence, scopeId, expectedDigest);
}

/** Record a local-only encrypted backup; this is not an organizer receipt. */
export async function holdLabEnvelope(api, electionId, pending, scoped = false, scopeId, expectedDigest, {signal} = {}) {
  if (!exactFields(pending, ['envelope', 'sequence']) || !validSequence(pending.sequence)
      || !exactFields(pending.envelope, ['request_id', 'ciphertext_b64', 'proof_b64'])
      || typeof pending.envelope.request_id !== 'string' || !REQUEST_ID.test(pending.envelope.request_id)
      || !validNetworkScope(scopeId) || typeof expectedDigest !== 'string' || !REVISION.test(expectedDigest)) {
    throw new Error('Invalid local encrypted backup request');
  }
  const held = await api(`${labPath(scoped ? electionId : undefined)}/v2/hold`, pending.envelope, {scopeId, signal});
  if (!exactFields(held, ['request_id', 'sequence', 'network_scope_id', 'local_envelope_digest', 'status'])
      || held.status !== 'held' || held.request_id !== pending.envelope.request_id
      || held.sequence !== pending.sequence || held.network_scope_id !== scopeId
      || held.local_envelope_digest !== expectedDigest) {
    throw new Error('Unexpected local encrypted backup');
  }
  return held;
}

export async function getLabReceipt(api, electionId, previous, scoped = false, scopeId, expectedDigest) {
  if (typeof previous.request_id !== 'string' || !REQUEST_ID.test(previous.request_id)
      || !validSequence(previous.sequence) || !validNetworkScope(scopeId)
      || typeof expectedDigest !== 'string' || !REVISION.test(expectedDigest)) {
    throw new Error('Unexpected local receipt');
  }
  const receipt = await api(`${labPath(scoped ? electionId : undefined)}/v2/ballots/${previous.request_id}`, undefined, {scopeId});
  return checkedReceipt(receipt, electionId, previous.request_id, previous.sequence, scopeId, expectedDigest);
}

export function wireLabReview({dialog, points, vote, t}) {
  const actions = dialog.querySelector('#review-actions');
  const back = dialog.querySelector('#review-back');
  const status = dialog.querySelector('#review-status');
  const allocation = points.slice();
  let pending;
  let controller;
  let busy = false;
  let sending = false;
  let closed = false;
  let persisted = false;
  let backendHeld = false;
  let retryLocalHold = false;

  function feedback(key, isError = false) {
    if (closed) return;
    status.textContent = t(key);
    status.classList.toggle('message', isError);
    status.hidden = false;
  }

  async function done(receipt) {
    // Keep the dialog and pending reference until the final receipt check and
    // state update succeed, so an uncertain outcome remains visible to retry.
    await vote.onSubmitted(receipt);
    allocation.fill(0);
    pending = null;
    if (!closed) dialog.close();
    vote.onReviewClosed?.();
  }

  const send = button(t(!navigator.onLine && vote.deferSubmit ? 'saveOfflineLabVote' : 'sendLabVote'), async () => {
    if (busy) return;
    // A click labeled as an offline save does not authorize transmission if
    // connectivity returns while encryption or local persistence is running.
    const saveOnly = retryLocalHold || (!navigator.onLine && Boolean(vote.deferSubmit));
    busy = true;
    send.disabled = true;
    check.disabled = true;
    try {
      if (!pending) {
        controller = new AbortController();
        back.textContent = t('cancelLabVote');
        feedback('prepareLabVote');
        pending = await vote.prepare(allocation, {
          signal: controller.signal,
          onEncryption: () => feedback('encryptLabVote'),
        });
        allocation.fill(0);
      }
      if (vote.persist && !persisted) {
        const persistence = await vote.persist(pending, {signal: controller?.signal, holdLocally: saveOnly});
        persisted = true;
        backendHeld = persistence?.backendHeld === true;
        if (!closed) {
          vote.onEncrypted();
          dialog.querySelector('#review-content').replaceChildren();
        }
        if (persistence?.holdFailed) {
          // Keep the committed IndexedDB copy and retry its local backup only
          // after another explicit click.
          persisted = false;
          retryLocalHold = true;
          feedback('labHoldUnavailable', true);
          send.textContent = t('retryLocalHold');
          check.hidden = true;
          return;
        }
        retryLocalHold = false;
      }
      if (closed) return;
      if (persisted && (saveOnly || vote.deferSubmit?.())) {
        feedback(backendHeld ? 'labOfflineHeld' : 'labOfflineSaved');
        send.textContent = t('retryLabVote');
        check.hidden = true;
        return;
      }
      sending = true;
      back.disabled = true;
      feedback('queueLabVote');
      await done(await vote.submit(pending));
    } catch (error) {
      if (closed) return;
      if (pending) {
        const key = error.code === 'legacy' ? 'legacyVoteBlocked' : error.code === 'storage' ? 'pendingStorageError'
          : error.code === 'ineligible' && persisted && vote.deferSubmit?.() ? 'labOfflineSaved'
          : error.code === 'ineligible' ? 'labIneligible' : 'retryLabError';
        feedback(key, true);
        send.textContent = t('retryLabVote');
        check.hidden = error.code === 'storage';
      } else {
        const key = error.code === 'legacy' ? 'legacyVoteBlocked' : error.code === 'timeout' ? 'labEncryptionTimeout'
          : error.code === 'ineligible' ? 'labIneligible'
          : error.name === 'HierarchyProofError' ? 'labEncryptionError' : 'labPrepareError';
        feedback(key, true);
      }
    } finally {
      sending = false;
      busy = false;
      if (!closed) {
        send.disabled = false;
        check.disabled = false;
        back.disabled = false;
        back.textContent = t('editAllocation');
        updateSendLabel();
      }
    }
  }, 'primary');

  function updateSendLabel() {
    if (!busy && !closed) {
      const key = retryLocalHold ? 'retryLocalHold' : pending ? 'retryLabVote'
        : !navigator.onLine && vote.deferSubmit ? 'saveOfflineLabVote' : 'sendLabVote';
      send.textContent = t(key);
    }
  }
  window.addEventListener('offline', updateSendLabel);
  window.addEventListener('online', updateSendLabel);

  const check = button(t('checkReceipt'), async () => {
    if (!pending || busy) return;
    busy = true;
    send.disabled = true;
    check.disabled = true;
    feedback('checkingReceipt');
    try {
      const previous = {request_id: pending.envelope.request_id, sequence: pending.sequence};
      const receipt = await vote.getReceipt(previous, pending);
      if (!closed) await done(receipt);
    } catch {
      feedback('receiptCheckError', true);
    } finally {
      busy = false;
      if (!closed) {
        send.disabled = false;
        check.disabled = false;
      }
    }
  });
  check.hidden = true;
  actions.append(check, send);

  const preventUncertainCancel = event => {
    if (sending) event.preventDefault();
  };
  dialog.addEventListener('cancel', preventUncertainCancel);
  const cleanupReview = ({invalidate = false} = {}) => {
    if (closed) return;
    const hadPending = Boolean(pending);
    closed = true;
    controller?.abort();
    pending = null;
    allocation.fill(0);
    // During revocation the editor is discarded too. Ordinary closing keeps
    // its draft so the voter can continue editing it.
    if (invalidate) points.fill(0);
    send.remove();
    check.remove();
    back.disabled = false;
    back.textContent = t('editAllocation');
    status.hidden = true;
    status.replaceChildren();
    window.removeEventListener('offline', updateSendLabel);
    window.removeEventListener('online', updateSendLabel);
    dialog.removeEventListener('cancel', preventUncertainCancel);
    dialog.removeEventListener('hierarchy:invalidate-review', invalidateReview);
    if (hadPending) vote.onReviewClosed?.();
  };
  const invalidateReview = () => cleanupReview({invalidate: true});
  dialog.addEventListener('hierarchy:invalidate-review', invalidateReview, {once: true});
  dialog.addEventListener('close', () => cleanupReview(), {once: true});
}
