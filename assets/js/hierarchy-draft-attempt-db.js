/** Local metadata only: no draft contents, votes, invitation lists or tokens.
 * Callers must hold the shared per-identity/scope Web Lock and validate the
 * authenticated response before removing an attempt. The database is scoped
 * to the browser origin; clearing it or changing origin loses recovery state.
 */
import {validNetworkScope} from './hierarchy-lab-vote.js';

const DATABASE = 'hierarchy.draft-attempts.v1';
const STORE = 'attempts';
const HISTORY = 'resolved';
const KEY = ['scopeId', 'email'];
const HISTORY_KEY = ['scopeId', 'email', 'attempt'];
const ATTEMPT = /^[0-9a-f]{32}$/;

function validScope(scope) {
  return scope && validNetworkScope(scope.scopeId) && typeof scope.email === 'string'
    && scope.email.includes('@') && scope.email.length <= 254;
}

function checkRow(row, scope) {
  if (!row || Object.getPrototypeOf(row) !== Object.prototype
      || Object.keys(row).sort().join(',') !== 'attempt,email,scopeId'
      || row.scopeId !== scope.scopeId || row.email !== scope.email
      || typeof row.attempt !== 'string' || !ATTEMPT.test(row.attempt)) {
    throw new Error('Stored draft creation attempt is invalid.');
  }
  return {scopeId: row.scopeId, email: row.email, attempt: row.attempt};
}

function transaction(db, mode, action, {signal, history = false} = {}) {
  return new Promise((resolve, reject) => {
    let tx;
    try { tx = db.transaction(history ? [STORE, HISTORY] : [STORE], mode); } catch (error) { reject(error); return; }
    let result;
    let failure;
    const cleanup = () => signal?.removeEventListener('abort', cancel);
    const cancel = () => { failure = new Error('Draft attempt acknowledgement was cancelled.'); try { tx.abort(); } catch {} };
    tx.oncomplete = () => { cleanup(); resolve(result); };
    tx.onabort = () => { cleanup(); reject(failure ?? tx.error ?? new Error('Draft attempt storage failed.')); };
    tx.onerror = () => {};
    const fail = error => {
      failure = error;
      try { tx.abort(); } catch { reject(error); }
    };
    signal?.addEventListener('abort', cancel, {once: true});
    if (signal?.aborted) { cancel(); return; }
    try { action(tx.objectStore(STORE), value => { result = value; }, fail, tx); }
    catch (error) { fail(error); }
  });
}

export async function openDraftAttemptStore({factory = globalThis.indexedDB, name = DATABASE} = {}) {
  if (!factory?.open || typeof name !== 'string' || !name || name.length > 128) throw new Error('Draft attempt storage unavailable.');
  const db = await new Promise((resolve, reject) => {
    let request;
    let settled = false;
    try { request = factory.open(name, 2); } catch (error) { reject(error); return; }
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE, {keyPath: KEY});
      if (!request.result.objectStoreNames.contains(HISTORY)) request.result.createObjectStore(HISTORY, {keyPath: HISTORY_KEY});
    };
    request.onerror = () => { if (!settled) { settled = true; reject(request.error); } };
    request.onblocked = () => { if (!settled) { settled = true; reject(new Error('Draft attempt storage blocked.')); } };
    request.onsuccess = () => {
      if (settled) { request.result.close(); return; }
      settled = true;
      resolve(request.result);
    };
  });
  try {
    const keyPath = db.transaction(STORE, 'readonly').objectStore(STORE).keyPath;
    if (!Array.isArray(keyPath) || JSON.stringify(keyPath) !== JSON.stringify(KEY)) throw new Error('Draft attempt schema invalid.');
    const historyKey = db.transaction(HISTORY, 'readonly').objectStore(HISTORY).keyPath;
    if (!Array.isArray(historyKey) || JSON.stringify(historyKey) !== JSON.stringify(HISTORY_KEY)) throw new Error('Draft attempt schema invalid.');
  } catch (error) { db.close(); throw error; }
  db.onversionchange = () => db.close();
  return {
    close() { db.close(); },
    async get(scope) {
      if (!validScope(scope)) throw new Error('Draft attempt scope invalid.');
      const row = await transaction(db, 'readonly', (store, done) => {
        const request = store.get([scope.scopeId, scope.email]);
        request.onsuccess = () => done(request.result ?? null);
      });
      return row === null ? null : checkRow(row, scope);
    },
    async begin(scope) {
      if (!validScope(scope) || !globalThis.crypto?.getRandomValues) throw new Error('Draft attempt creation unavailable.');
      const bytes = new Uint8Array(16);
      globalThis.crypto.getRandomValues(bytes);
      const attempt = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
      const row = {scopeId: scope.scopeId, email: scope.email, attempt};
      await transaction(db, 'readwrite', (store, done, fail, tx) => {
        const prior = tx.objectStore(HISTORY).get([scope.scopeId, scope.email, attempt]);
        prior.onsuccess = () => {
          if (prior.result !== undefined) { fail(new Error('Draft attempt key already exists.')); return; }
          store.add(row);
          done(undefined);
        };
      }, {history: true});
      return row;
    },
    async acknowledge(scope, attempt, result, {signal, stillValid = () => true} = {}) {
      if (!validScope(scope) || typeof attempt !== 'string' || !ATTEMPT.test(attempt)) throw new Error('Draft attempt invalid.');
      if (!result || !((result.state === 'cancelled' && result.draft_id === null)
          || (result.state === 'committed' && typeof result.draft_id === 'string' && ATTEMPT.test(result.draft_id)))) {
        throw new Error('Draft attempt result invalid.');
      }
      return transaction(db, 'readwrite', (store, done, fail, tx) => {
        const key = [scope.scopeId, scope.email];
        const request = store.get(key);
        request.onsuccess = () => {
          try {
            const row = checkRow(request.result, scope);
            if (row.attempt !== attempt || signal?.aborted || !stillValid()) throw new Error('Draft attempt changed.');
            // Keep the authenticated outcome even if the page closes after
            // commit but before a navigation callback runs.
            tx.objectStore(HISTORY).add({...row, state: result.state, draftId: result.draft_id});
            store.delete(key);
            done(undefined);
          } catch (error) { fail(error); }
        };
      }, {signal, history: true});
    },
    async history(scope) {
      if (!validScope(scope)) throw new Error('Draft attempt scope invalid.');
      return transaction(db, 'readonly', (_store, done, fail, tx) => {
        const lower = [scope.scopeId, scope.email, ''];
        const upper = [scope.scopeId, scope.email, 'f'.repeat(32)];
        const request = tx.objectStore(HISTORY).openCursor(IDBKeyRange.bound(lower, upper));
        const rows = [];
        request.onsuccess = () => {
          try {
            const cursor = request.result;
            if (!cursor || rows.length === 32) { done({items: rows, incomplete: Boolean(cursor)}); return; }
            const value = cursor.value;
            if (!value || Object.getPrototypeOf(value) !== Object.prototype
                || Object.keys(value).sort().join(',') !== 'attempt,draftId,email,scopeId,state') throw new Error('Draft history invalid.');
            const row = checkRow({scopeId: value.scopeId, email: value.email, attempt: value.attempt}, scope);
            if (!((value.state === 'cancelled' && value.draftId === null)
                || (value.state === 'committed' && typeof value.draftId === 'string' && ATTEMPT.test(value.draftId)))) {
              throw new Error('Draft history invalid.');
            }
            rows.push({...row, state: value.state, draftId: value.draftId});
            cursor.continue();
          } catch (error) { fail(error); }
        };
      }, {history: true});
    },
  };
}
