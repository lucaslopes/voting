/**
 * Experimental, local-only IndexedDB store for already encrypted v2 ballots.
 *
 * A local receipt match means
 * only that the local app reports the same durable envelope digest; it is not
 * organizer attestation or a proof of inclusion. The caller must authenticate
 * the session, scope, endpoint and receipt before invoking this module.
 * No localStorage entries are read, migrated or removed.
 */
import {localEnvelopeDigest, validNetworkScope} from './hierarchy-lab-vote.js';
import {exactFields} from './hierarchy-pet.js';

const DATABASE = 'hierarchy.encrypted-votes.v2';
const STORE = 'encrypted_votes';
const VERSION = 1;
const KEY_PATH = ['scopeId', 'email', 'electionId', 'revision', 'contextDigest', 'requestId', 'sequence', 'digest'];
const ID = /^[0-9a-f]{32}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const RECEIPT_STATES = new Set(['queued', 'received', 'accepted', 'included', 'superseded', 'rejected']);
const MAX_PAGE = 100;
const MAX_CANDIDATE_ROWS = 32768;

function invalid() { return new Error('Invalid encrypted ballot storage request.'); }

function scopeSnapshot(value) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype
      || !validNetworkScope(value.scopeId) || typeof value.email !== 'string' || !value.email.includes('@')
      || value.email.length > 254 || typeof value.electionId !== 'string' || !ID.test(value.electionId)
      || typeof value.revision !== 'string' || !DIGEST.test(value.revision)
      || typeof value.contextDigest !== 'string' || !DIGEST.test(value.contextDigest)
      || !Number.isInteger(value.optionCount) || value.optionCount < 2 || value.optionCount > 46) throw invalid();
  return {scopeId: value.scopeId, email: value.email, electionId: value.electionId,
    revision: value.revision, contextDigest: value.contextDigest, optionCount: value.optionCount};
}

async function ballotSnapshot(scope, pending) {
  // Snapshot before any await so caller mutations cannot change the content
  // between calculating its digest and opening a transaction.
  let copy;
  try { copy = structuredClone(pending); } catch { throw invalid(); }
  const digest = await localEnvelopeDigest(copy, scope);
  return {pending: copy, digest};
}

function keyFor(scope, pending, digest) {
  return [scope.scopeId, scope.email, scope.electionId, scope.revision, scope.contextDigest,
    pending.envelope.request_id, pending.sequence, digest];
}

function samePending(a, b) {
  return exactFields(a, ['envelope', 'sequence']) && exactFields(a.envelope, ['request_id', 'ciphertext_b64', 'proof_b64'])
    && a.sequence === b.sequence && a.envelope.request_id === b.envelope.request_id
    && a?.envelope?.ciphertext_b64 === b.envelope.ciphertext_b64
    && a?.envelope?.proof_b64 === b.envelope.proof_b64;
}

function sameScope(row, scope) {
  return exactFields(row, [...KEY_PATH, 'optionCount', 'pending', 'localReceiptMatched'])
    && row.scopeId === scope.scopeId && row.email === scope.email && row.electionId === scope.electionId
    && row?.revision === scope.revision && row?.contextDigest === scope.contextDigest
    && row?.optionCount === scope.optionCount;
}

function onSuccess(request, action, fail) {
  request.onsuccess = () => {
    try { action(request.result); } catch (error) { fail(error); }
  };
}

function transact(database, mode, action) {
  return new Promise((resolve, reject) => {
    let transaction;
    try { transaction = database.transaction(STORE, mode); } catch (error) { reject(error); return; }
    let result;
    let failure;
    transaction.oncomplete = () => resolve(result);
    transaction.onabort = () => reject(failure ?? transaction.error ?? new Error('Encrypted ballot transaction aborted.'));
    transaction.onerror = () => {}; // The transaction's abort reports request errors.
    const fail = error => {
      failure = error;
      try { transaction.abort(); } catch { reject(error); }
    };
    try { action(transaction.objectStore(STORE), value => { result = value; }, fail); }
    catch (error) { fail(error); }
  });
}

function validCursor(cursor, scope) {
  return Array.isArray(cursor) && cursor.length === KEY_PATH.length
    && cursor[0] === scope.scopeId && cursor[1] === scope.email && cursor[2] === scope.electionId
    && cursor[3] === scope.revision && cursor[4] === scope.contextDigest && typeof cursor[5] === 'string'
    && ID.test(cursor[5]) && Number.isSafeInteger(cursor[6]) && cursor[6] >= 1
    && typeof cursor[7] === 'string' && DIGEST.test(cursor[7]);
}

async function validateRow(row, scope) {
  if (!sameScope(row, scope) || typeof row.digest !== 'string' || !DIGEST.test(row.digest)
      || typeof row.requestId !== 'string' || !ID.test(row.requestId)
      || !Number.isSafeInteger(row.sequence) || row.sequence < 1 || typeof row.localReceiptMatched !== 'boolean') {
    throw new Error('Stored encrypted ballot failed validation.');
  }
  const {pending, digest} = await ballotSnapshot(scope, row.pending);
  if (digest !== row.digest || row.requestId !== pending.envelope.request_id || row.sequence !== pending.sequence) {
    throw new Error('Stored encrypted ballot failed validation.');
  }
  return {scope: {...scope}, pending, digest, localReceiptMatched: row.localReceiptMatched};
}

/** Open a separate database. The factory/name options allow isolated tests. */
export async function openEncryptedVoteStore({factory = globalThis.indexedDB, name = DATABASE} = {}) {
  if (!factory || typeof factory.open !== 'function' || typeof name !== 'string' || !name || name.length > 128) throw invalid();
  const database = await new Promise((resolve, reject) => {
    let request;
    let settled = false;
    try { request = factory.open(name, VERSION); } catch (error) { reject(error); return; }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, {keyPath: KEY_PATH});
    };
    request.onerror = () => { if (!settled) { settled = true; reject(request.error); } };
    request.onblocked = () => { if (!settled) { settled = true; reject(new Error('Encrypted ballot database is blocked.')); } };
    request.onsuccess = () => {
      const db = request.result;
      if (settled) { db.close(); return; }
      settled = true;
      resolve(db);
    };
  });
  try {
    const transaction = database.transaction(STORE, 'readonly');
    const actual = transaction.objectStore(STORE).keyPath;
    if (!Array.isArray(actual) || JSON.stringify(actual) !== JSON.stringify(KEY_PATH)) throw invalid();
  } catch (error) { database.close(); throw error; }
  database.onversionchange = () => database.close();

  return {
    close() { database.close(); },

    async candidates(scopeId, email) {
      if (!validNetworkScope(scopeId) || typeof email !== 'string' || !email.includes('@') || email.length > 254) throw invalid();
      const lower = [scopeId, email, '', '', '', '', 0, ''];
      const upper = [scopeId, email, 'f'.repeat(32), 'f'.repeat(64), 'f'.repeat(64),
        'f'.repeat(32), Number.MAX_SAFE_INTEGER, 'f'.repeat(64)];
      return transact(database, 'readonly', (store, done, fail) => {
        const request = store.openKeyCursor(IDBKeyRange.bound(lower, upper));
        const ids = new Set();
        let count = 0;
        onSuccess(request, cursor => {
          if (!cursor) { done({items: [...ids].sort(), incomplete: false}); return; }
          if (count >= MAX_CANDIDATE_ROWS) { done({items: [...ids].sort(), incomplete: true}); return; }
          const key = cursor.primaryKey;
          if (!Array.isArray(key) || key.length !== KEY_PATH.length || key[0] !== scopeId || key[1] !== email
              || typeof key[2] !== 'string' || !ID.test(key[2])) {
            fail(new Error('Stored encrypted ballot key failed validation.'));
            return;
          }
          ids.add(key[2]);
          count++;
          cursor.continue();
        }, fail);
      });
    },

    async hasOtherRevision(scopeValue) {
      const scope = scopeSnapshot(scopeValue);
      const prefix = [scope.scopeId, scope.email, scope.electionId];
      const lower = [...prefix, '', '', '', 0, ''];
      const upper = [...prefix, 'f'.repeat(64), 'f'.repeat(64), 'f'.repeat(32), Number.MAX_SAFE_INTEGER, 'f'.repeat(64)];
      return transact(database, 'readonly', (store, done, fail) => {
        const request = store.openKeyCursor(IDBKeyRange.bound(lower, upper));
        let count = 0;
        onSuccess(request, cursor => {
          if (!cursor) { done(false); return; }
          if (++count > MAX_CANDIDATE_ROWS) { fail(new Error('Encrypted ballot scan exceeded its limit.')); return; }
          const key = cursor.primaryKey;
          if (!Array.isArray(key) || key.length !== KEY_PATH.length || key[0] !== scope.scopeId
              || key[1] !== scope.email || key[2] !== scope.electionId
              || typeof key[3] !== 'string' || !DIGEST.test(key[3])
              || typeof key[4] !== 'string' || !DIGEST.test(key[4])) {
            fail(new Error('Stored encrypted ballot key failed validation.')); return;
          }
          if (key[3] !== scope.revision || key[4] !== scope.contextDigest) { done(true); return; }
          cursor.continue();
        }, fail);
      });
    },

    async save(scopeValue, pendingValue) {
      const scope = scopeSnapshot(scopeValue);
      const {pending, digest} = await ballotSnapshot(scope, pendingValue);
      const key = keyFor(scope, pending, digest);
      return transact(database, 'readwrite', (store, done, fail) => {
        // Distinct bodies under the same reserved request/sequence remain
        // distinct rows. Detect that condition in this same write transaction
        // without overwriting either variant.
        const range = IDBKeyRange.bound([...key.slice(0, -1), ''], [...key.slice(0, -1), 'f'.repeat(64)]);
        const scan = store.openKeyCursor(range);
        let conflict = false;
        const saveExact = () => {
          const request = store.get(key);
          onSuccess(request, current => {
            if (current !== undefined) {
              if (!sameScope(current, scope) || current.digest !== digest || !samePending(current.pending, pending)
                  || typeof current.localReceiptMatched !== 'boolean') {
                fail(new Error('Conflicting encrypted ballot record.'));
                return;
              }
              done({digest, created: false, conflict});
              return;
            }
            const row = {...scope, requestId: pending.envelope.request_id, sequence: pending.sequence,
              digest, pending, localReceiptMatched: false};
            store.add(row);
            done({digest, created: true, conflict});
          }, fail);
        };
        onSuccess(scan, cursor => {
          if (!cursor) { saveExact(); return; }
          if (cursor.primaryKey.at(-1) !== digest) { conflict = true; saveExact(); return; }
          cursor.continue();
        }, fail);
      });
    },

    async get(scopeValue, pendingValue) {
      const scope = scopeSnapshot(scopeValue);
      const {pending, digest} = await ballotSnapshot(scope, pendingValue);
      const row = await transact(database, 'readonly', (store, done, fail) => {
        const request = store.get(keyFor(scope, pending, digest));
        onSuccess(request, result => done(result ?? null), fail);
      });
      return row === null ? null : validateRow(row, scope);
    },

    async list(scopeValue, {after = null, limit = 20} = {}) {
      const scope = scopeSnapshot(scopeValue);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE || (after !== null && !validCursor(after, scope))) throw invalid();
      const prefix = [scope.scopeId, scope.email, scope.electionId, scope.revision, scope.contextDigest];
      const lower = after ?? [...prefix, '', 0, ''];
      const upper = [...prefix, 'f'.repeat(32), Number.MAX_SAFE_INTEGER, 'f'.repeat(64)];
      const range = IDBKeyRange.bound(lower, upper, after !== null, false);
      const result = await transact(database, 'readonly', (store, done, fail) => {
        const rows = [];
        const request = store.openCursor(range);
        onSuccess(request, cursor => {
          if (!cursor) { done({rows, next: null}); return; }
          if (rows.length === limit) { done({rows, next: rows.at(-1).key}); return; }
          rows.push({key: cursor.primaryKey, row: cursor.value});
          cursor.continue();
        }, fail);
      });
      return {items: await Promise.all(result.rows.map(item => validateRow(item.row, scope))), next: result.next};
    },

    async matchLocalReceipt(scopeValue, pendingValue, receiptValue) {
      const scope = scopeSnapshot(scopeValue);
      let receipt;
      try { receipt = structuredClone(receiptValue); } catch { throw invalid(); }
      const {pending, digest} = await ballotSnapshot(scope, pendingValue);
      if (!receipt || receipt.network_scope_id !== scope.scopeId || receipt.election_id !== scope.electionId
          || receipt.request_id !== pending.envelope.request_id || receipt.sequence !== pending.sequence
          || receipt.local_envelope_digest !== digest || !RECEIPT_STATES.has(receipt.status)) return false;
      return transact(database, 'readwrite', (store, done, fail) => {
        const request = store.get(keyFor(scope, pending, digest));
        onSuccess(request, current => {
          if (current === undefined) { done(false); return; }
          if (!sameScope(current, scope) || current.digest !== digest || !samePending(current.pending, pending)
              || typeof current.localReceiptMatched !== 'boolean') {
            fail(new Error('Conflicting encrypted ballot record.'));
            return;
          }
          if (!current.localReceiptMatched) store.put({...current, localReceiptMatched: true});
          done(true);
        }, fail);
      });
    },
  };
}
