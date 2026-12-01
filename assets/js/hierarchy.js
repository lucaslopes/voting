import {label} from './hierarchy-i18n.js';
import {el, button, link, moneyFor, formatDate, budgetHash} from './hierarchy-dom.js';
import {renderDetail} from './hierarchy-detail.js';
import {draftEditor} from './hierarchy-organizer.js';
import {
  canVoteInLab, getLabReceipt, holdLabEnvelope, labVotingEnabled, legacyVoteCandidates, localEnvelopeDigest,
  prepareLabEnvelope, submitLabEnvelope, validNetworkScope,
} from './hierarchy-lab-vote.js';
import {openEncryptedVoteStore} from './hierarchy-vote-db.js';
import {openDraftAttemptStore} from './hierarchy-draft-attempt-db.js';

const byId = id => document.getElementById(id);
const $catalogue = byId('catalogue');
const $detail = byId('detail');
const $organize = byId('organizer');
const $filters = byId('filters');
const $catalogueMessage = byId('catalogue-message');
const $list = byId('items');
const $next = byId('next-page');
const $previous = byId('previous-page');
const $review = byId('review-dialog');
const $savedVotes = byId('saved-vote-section');
const $savedItems = byId('saved-vote-items');
const $savedPrevious = byId('saved-vote-previous');
const $savedNext = byId('saved-vote-next');
const $savedRetry = byId('saved-vote-retry');
const $savedIncomplete = byId('saved-vote-incomplete');
const $legacyVotes = byId('legacy-vote-section');
const $legacyItems = byId('legacy-vote-items');
const SAVED_VOTES_PAGE_SIZE = 8;

const views = {explore: {cursors: [null], page: 0}, mine: {cursors: [null], page: 0}};
const drafts = new Map();
// Unsaved organizer forms stay in memory only and are scoped to this session.
const organizerDrafts = new Map();
const organizerSaves = new Map();
const draftAttemptAcknowledgements = new Set();
let organizerEpoch = 0;
const detailOptionOffsets = new Map();
const detailCache = new Map();
const detailRequests = new Map();
const pendingOperations = new Map();
const voteStates = new Map();
let databasePromise;
let draftAttemptDatabasePromise;
let session;
let capabilities;
let generation = 0;
let lastList = '';
let lastSavedVotes = '';
let savedVotePage = 0;
let legacyVotePage = 0;
let lastDetail = '';
let lastOrganizer = '';
let lastSync = null;
let syncContextKey = null;
let network = '';
let workerViewer = null;
let workerCheckSerial = 0;
let workerPageEpoch = 0;
let workerFailureObserved = false;
let workerState = 'unknown';
let activeFilters = new URLSearchParams();
let locale = new URLSearchParams(location.search).get('lang') === 'en' ? 'en' : 'pt-BR';

const t = (key, fields) => label(locale, key, fields);
const mode = () => Boolean(session?.demo && capabilities?.demo_enabled);
const refreshOption = {passive: true};

class LocalRequestError extends Error {
  constructor(status) {
    super('Hierarchy API request failed');
    this.status = status;
  }
}

class StaleDetailError extends Error {}

async function api(path, payload, {method = payload ? 'POST' : 'GET', revision, signal, scopeId, authToken} = {}) {
  const timeout = AbortSignal.timeout(15000);
  const options = {method, headers: {Accept: 'application/json'},
    cache: 'no-store', credentials: 'same-origin', signal: signal ? AbortSignal.any([timeout, signal]) : timeout};
  const token = authToken === undefined ? session?.token : authToken;
  if (token) options.headers['X-Voting-Token'] = token;
  if (scopeId !== undefined) {
    if (!validNetworkScope(scopeId)) throw new LocalRequestError(409);
    options.headers['X-Voting-Network-Scope'] = scopeId;
  }
  if (revision) options.headers['If-Match'] = revision;
  if (payload) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(payload);
  }
  const response = await fetch(path, options);
  if (!response.ok) throw new LocalRequestError(response.status);
  return response.json();
}

function route() {
  const [requested, id, option] = location.hash.slice(1).split('/');
  const section = requested === 'mine' || requested === 'organize' ? requested : 'explore';
  const identifier = value => /^[a-zA-Z0-9_-]{1,128}$/.test(value ?? '') ? value : null;
  return {section, id: identifier(id), option: identifier(option)};
}

function announce(text) {
  byId('announcement').textContent = text;
}

function staticLabels() {
  document.documentElement.lang = locale;
  document.title = `${t('title')} · Common Ground`;
  byId('locale').value = locale;
  for (const item of document.querySelectorAll('[data-text]')) item.textContent = t(item.dataset.text);
  for (const item of document.querySelectorAll('[data-placeholder]')) item.placeholder = t(item.dataset.placeholder);
  for (const item of document.querySelectorAll('[data-label]')) item.setAttribute('aria-label', t(item.dataset.label));
  connection();
}

function connection() {
  byId('identity').textContent = session?.email ?? t(capabilities ? 'identityUnknown' : 'connecting');
  byId('network').textContent = network;
  // A device clock adjustment may make an earlier observation future-dated.
  if (lastSync && syncInstant(lastSync) === null) lastSync = null;
  const time = formatDate(lastSync, locale);
  byId('sync').textContent = navigator.onLine
    ? (time ? t('synced', {date: time}) : t('syncUnknown')) : t('offline');
  const modeText = t(capabilities?.lab_enabled === true ? 'labMode' : mode() ? 'demoMode' : 'pausedVoting');
  byId('mode').textContent = modeText;
  byId('mode').hidden = false;
  byId('privacy-mode').textContent = modeText;
  byId('privacy-lab-details').hidden = capabilities?.lab_enabled !== true;
  renderLocalWorkerStatus();
}

function renderLocalWorkerStatus() {
  const key = workerState === 'failed' ? 'localWorkerFailed'
    : workerState === 'degraded' ? 'localWorkerDegraded'
    : workerState === 'unknown' ? 'localWorkerUnknown' : null;
  for (const id of ['local-worker-warning', 'privacy-worker-warning', 'review-worker-warning']) {
    const warning = byId(id);
    const hidden = !session || !key;
    const text = hidden ? '' : t(key);
    // Avoid re-announcing the same live-region message on every poll.
    if (warning.hidden !== hidden) warning.hidden = hidden;
    if (warning.textContent !== text) warning.textContent = text;
  }
}

async function checkLocalWorkerStatus() {
  const viewer = session;
  if (!viewer || viewer !== workerViewer) return;
  const serial = ++workerCheckSerial;
  const epoch = workerPageEpoch;
  const navigation = generation;
  try {
    const result = await api('/api/hierarchy/local-worker-status');
    if (viewer !== session || viewer !== workerViewer || epoch !== workerPageEpoch) return;
    if (!result || Object.getPrototypeOf(result) !== Object.prototype
        || Object.keys(result).join(',') !== 'state'
        || !['unknown', 'failed', 'degraded', 'no_stopped_worker_observed'].includes(result.state)) throw new Error('Invalid local worker status.');
    // A failure is sticky for this session. A later response from an older
    // request must never erase it, regardless of response completion order.
    if (result.state === 'failed') {
      workerFailureObserved = true;
      workerState = 'failed';
    } else if (serial === workerCheckSerial && !workerFailureObserved) {
      workerState = result.state;
    }
    renderLocalWorkerStatus();
  } catch (error) {
    if (viewer !== session || viewer !== workerViewer || epoch !== workerPageEpoch || serial !== workerCheckSerial) return;
    if (error?.status === 403) {
      // An old diagnostic response must not revoke a newer navigation that
      // has already observed the same session successfully.
      if (navigation !== generation) return;
      invalidateSession();
      errorMessage(t('loadError'));
      connection();
      return;
    }
    if (!workerFailureObserved) workerState = 'unknown';
    renderLocalWorkerStatus();
  }
}

async function connect(sequence) {
  // Neither half of a connection may become visible until both responses
  // belong to the current navigation. Use its session token for capabilities.
  const nextSession = session ?? await api('/api/session', undefined, {authToken: null});
  if (sequence !== generation) return;
  const nextCapabilities = capabilities ?? await api('/api/hierarchy/capabilities', undefined,
    {authToken: nextSession?.token ?? null});
  if (sequence !== generation) return;
  session = nextSession;
  capabilities = nextCapabilities;
  const newWorkerViewer = workerViewer !== session;
  if (newWorkerViewer) {
    workerViewer = session;
    workerCheckSerial++;
    workerFailureObserved = false;
    workerState = 'unknown';
  }
  const context = JSON.stringify([session?.email ?? null, capabilities.network_scope_id ?? null, capabilities.network ?? '']);
  if (syncContextKey !== context) {
    lastSync = null;
    syncContextKey = context;
  }
  network = capabilities.network ?? '';
  connection();
  if (newWorkerViewer) void checkLocalWorkerStatus();
}

function errorMessage(message) {
  const box = byId('app-error');
  box.textContent = message;
  box.hidden = !message;
}

function invalidateSession() {
  cancelDraftAttemptAcknowledgements();
  // Invalidate outstanding navigations and handlers before clearing the UI.
  generation++;
  organizerEpoch++;
  session = null;
  capabilities = null;
  workerViewer = null;
  workerCheckSerial++;
  workerFailureObserved = false;
  workerState = 'unknown';
  lastSync = null;
  syncContextKey = null;
  network = '';
  $review.dispatchEvent(new Event('hierarchy:invalidate-review'));
  if ($review.open) $review.close();
  byId('review-content').replaceChildren();
  for (const draft of drafts.values()) draft.clear();
  drafts.clear();
  organizerDrafts.clear();
  organizerSaves.clear();
  detailOptionOffsets.clear();
  detailCache.clear();
  detailRequests.clear();
  pendingOperations.clear();
  voteStates.clear();
  $list.replaceChildren();
  $savedVotes.hidden = true;
  $savedItems.replaceChildren();
  $legacyVotes.hidden = true;
  $legacyItems.replaceChildren();
  $detail.replaceChildren();
  $organize.replaceChildren();
  lastList = '';
  lastSavedVotes = '';
  savedVotePage = 0;
  legacyVotePage = 0;
  lastDetail = '';
}

function show(section, view) {
  $catalogue.hidden = view !== 'catalogue';
  $detail.hidden = view !== 'detail';
  $organize.hidden = view !== 'organizer';
  for (const key of ['explore', 'mine', 'organize']) {
    const tab = byId(`${key}-tab`);
    if (section === key) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
}

function sameDisplayedReceipt(receipt, matched) {
  // A match is local evidence only: compare the exact displayed attempt and
  // status with the receipt independently checked against IndexedDB.
  return Boolean(receipt && matched && typeof receipt.request_id === 'string'
    && Number.isSafeInteger(receipt.sequence) && typeof receipt.local_envelope_digest === 'string'
    && ['election_id', 'request_id', 'sequence', 'local_envelope_digest', 'network_scope_id', 'status']
      .every(key => receipt[key] === matched[key])
    && ['revision', 'reason', 'received_at', 'updated_at']
      .every(key => (receipt[key] ?? null) === (matched[key] ?? null)));
}

function card(item, section) {
  const row = el('li', null, 'card');
  const level = Number(item.depth);
  const meta = el('div', null, 'meta');
  meta.append(el('span', t(`election_${item.status}`), 'badge'),
    el('span', level > 1 ? t('level', {number: level}) : t('root')));
  if (item.visibility === 'invite') meta.append(el('span', t('invite')));
  const url = budgetHash(section, item.id);
  const title = el('h3', item.title);
  title.lang = item.locale ?? locale;
  row.append(meta, title, el('p', moneyFor(item, item.amount_minor, locale), 'money'));
  if (item.summary) {
    const summary = el('p', item.summary, 'description');
    summary.lang = item.locale ?? locale;
    row.append(summary);
  }
  const facts = el('div', null, 'meta');
  for (const value of [item.organizer, item.topic, item.region, formatDate(item.closes_at, locale)]) {
    if (value) facts.append(el('span', value));
  }
  if (section === 'mine' && item.my_status) {
    facts.append(el('span', t(`vote_${item.my_status}`), 'badge'));
    facts.append(el('span', t(item.receiptBrowserMatched ? 'receiptBrowserMatched' : 'receiptLocalOnly')));
    if (item.my_current_receipt && item.my_current_receipt.request_id !== item.my_receipt?.request_id) {
      const previousStatus = t(`vote_${item.my_current_receipt.status}`);
      facts.append(el('span', t('previousConfirmedVote', {status: previousStatus})));
      facts.append(el('span', t('receiptLocalOnly')));
    }
  }
  if (section === 'mine' && item.pendingOnDevice) facts.append(el('span', t('savedVoteBadge'), 'badge'));
  const action = link(t('openBudget'), url, 'open-link');
  action.setAttribute('aria-label', `${t('openBudget')}: ${item.title}`);
  action.dataset.focusKey = `budget-${item.id}`;
  row.append(facts, action);
  return row;
}

function restoreFocus(container, key) {
  if (!key) return;
  const target = [...container.querySelectorAll('[data-focus-key]')].find(item => item.dataset.focusKey === key);
  target?.focus({preventScroll: true});
}

function visibleFocus(container) {
  return container.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
}

function focusSelection(container) {
  const active = document.activeElement;
  if (!container.contains(active) || !active.dataset.focusKey) return null;
  const selection = {key: active.dataset.focusKey};
  if (active instanceof HTMLInputElement && active.selectionStart !== null) {
    selection.start = active.selectionStart;
    selection.end = active.selectionEnd;
    selection.direction = active.selectionDirection;
  }
  return selection;
}

function restoreDetailFocus(container, selection) {
  if (!selection) return;
  const target = [...container.querySelectorAll('[data-focus-key]')]
    .find(item => item.dataset.focusKey === selection.key);
  if (!target || target.disabled) {
    container.querySelector('#detail-title')?.focus({preventScroll: true});
    return;
  }
  target.focus({preventScroll: true});
  if (selection.start !== undefined && target instanceof HTMLInputElement) {
    target.setSelectionRange(selection.start, selection.end, selection.direction);
  }
}

function syncInstant(value) {
  // The catalogue emits UTC datetime.isoformat() values; accept Z as the
  // equivalent UTC spelling. Reject Date.parse's permissive normalization.
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value)
      || value.startsWith('0000-')) return null;
  const instant = Date.parse(value);
  if (!Number.isFinite(instant) || instant > Date.now()
      || new Date(instant).toISOString().slice(0, 19) !== value.slice(0, 19)) return null;
  return instant;
}

function updateSync(payload) {
  // An observation belongs to the connected identity and configured network;
  // a catalogue response for another scope must not update this indicator.
  const context = JSON.stringify([session?.email ?? null, capabilities?.network_scope_id ?? null, capabilities?.network ?? '']);
  if (!session?.email || context !== syncContextKey
      || !validNetworkScope(capabilities?.network_scope_id) || !validNetworkScope(payload.network_scope_id)
      || payload.network_scope_id !== capabilities.network_scope_id
      || (payload.network != null && payload.network !== (capabilities?.network ?? ''))) return;
  if (lastSync && syncInstant(lastSync) === null) lastSync = null;
  const observedAt = syncInstant(payload.last_sync);
  if (observedAt !== null && (!lastSync || observedAt > Date.parse(lastSync))) lastSync = payload.last_sync;
  connection();
}

function queryFor(section) {
  const query = section === 'explore' ? new URLSearchParams(activeFilters) : new URLSearchParams();
  if (section === 'explore') query.set('scope', 'discover');
  const {cursors, page} = views[section];
  if (cursors[page]) query.set('cursor', cursors[page]);
  return query;
}

function voteDatabase() {
  if (!databasePromise) {
    databasePromise = openEncryptedVoteStore().catch(error => { databasePromise = null; throw error; });
  }
  return databasePromise;
}

function voteScope(detail, viewer, scopeId) {
  return {email: viewer?.email, scopeId, electionId: detail.id, revision: detail.revision,
    contextDigest: detail.lab_context_digest, optionCount: detail.options?.length};
}

function voteStateKey(scope) {
  return JSON.stringify([scope.scopeId, scope.email, scope.electionId, scope.revision, scope.contextDigest]);
}

async function withVoteLock(scope, action, {signal} = {}) {
  if (!navigator.locks?.request) throw Object.assign(new Error('Cross-tab voting lock unavailable.'), {code: 'storage'});
  const name = JSON.stringify([scope.scopeId, scope.email, scope.electionId]);
  const timeout = AbortSignal.timeout(15000);
  const acquisition = signal ? AbortSignal.any([timeout, signal]) : timeout;
  return navigator.locks.request(`hierarchy-vote:${name}`, {mode: 'exclusive', signal: acquisition}, action);
}

async function draftAttemptDatabase() {
  if (!draftAttemptDatabasePromise) {
    draftAttemptDatabasePromise = openDraftAttemptStore().catch(error => { draftAttemptDatabasePromise = null; throw error; });
  }
  return draftAttemptDatabasePromise;
}

async function withDraftAttemptLock(scope, action) {
  if (!navigator.locks?.request || !validNetworkScope(scope.scopeId) || !scope.email) {
    throw new Error('Draft attempt coordination is unavailable.');
  }
  return navigator.locks.request(`hierarchy-draft-attempt:${JSON.stringify([scope.scopeId, scope.email])}`,
    {mode: 'exclusive', signal: AbortSignal.timeout(15000)}, action);
}

function cancelDraftAttemptAcknowledgements() {
  for (const controller of draftAttemptAcknowledgements) controller.abort();
  draftAttemptAcknowledgements.clear();
}

async function acknowledgeDraftAttempt(store, scope, attempt, result, active) {
  if (!active()) throw new Error('Session changed.');
  const controller = new AbortController();
  draftAttemptAcknowledgements.add(controller);
  try { await store.acknowledge(scope, attempt, result, {signal: controller.signal, stillValid: active}); }
  finally { draftAttemptAcknowledgements.delete(controller); }
}

function checkedDraftAttemptResult(result) {
  if (!result || Object.getPrototypeOf(result) !== Object.prototype
      || Object.keys(result).sort().join(',') !== 'draft_id,schema_version,state'
      || result.schema_version !== 1
      || !((result.state === 'committed' && typeof result.draft_id === 'string' && /^[0-9a-f]{32}$/.test(result.draft_id))
        || (result.state === 'cancelled' && result.draft_id === null))) {
    throw new Error('Draft attempt result is invalid.');
  }
  return result;
}

async function voteRows(scope) {
  const db = await voteDatabase();
  // A prior revision remains unresolved; keep it and stop rather than silently
  // presenting an incomplete view or sending under a different context.
  if (await db.hasOtherRevision(scope)) throw Object.assign(new Error('Older encrypted ballot scope exists.'), {code: 'storage'});
  // Do not retain historical ciphertexts in memory: each page holds at most
  // four validated records, and only the newest row survives the iteration.
  const identities = new Map();
  const maximum = 4096;
  const maximumBytes = 64 * 1024 * 1024;
  let count = 0;
  let bytes = 0;
  let latest = null;
  let after = null;
  do {
    const page = await db.list(scope, {after, limit: Math.min(4, maximum - count)});
    for (const row of page.items) {
      const signature = JSON.stringify([row.pending.envelope.request_id, row.digest]);
      const previous = identities.get(row.pending.sequence);
      if (previous && previous !== signature) throw Object.assign(new Error('Conflicting encrypted ballots.'), {code: 'storage'});
      identities.set(row.pending.sequence, signature);
      bytes += row.pending.envelope.ciphertext_b64.length + row.pending.envelope.proof_b64.length;
      if (bytes > maximumBytes) throw Object.assign(new Error('Encrypted ballot scan exceeded its byte limit.'), {code: 'limit'});
      count++;
      if (!latest || row.pending.sequence > latest.pending.sequence) latest = row;
    }
    after = page.next;
    if (after && count >= maximum) throw Object.assign(new Error('Too many encrypted ballot records.'), {code: 'limit'});
  } while (after);
  return {db, items: latest ? [latest] : []};
}

async function loadVoteState(detail, viewer, scopeId, onReady = () => {}) {
  const scope = voteScope(detail, viewer, scopeId);
  const readReceipt = async row => {
    const current = await api('/api/hierarchy/capabilities');
    if (viewer !== session || scopeId !== capabilities?.network_scope_id
        || current.network_scope_id !== scopeId || !labVotingEnabled(current)) throw new Error('Session changed.');
    try {
      return await getLabReceipt(api, detail.id,
        {request_id: row.pending.envelope.request_id, sequence: row.pending.sequence},
        detail.lab_scoped === true, scopeId, row.digest);
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  };
  try {
    // Read and query while holding the writers' lock. Even an unchanged row
    // may gain a receipt while a request outside the lock is in flight.
    return await withVoteLock(scope, async () => {
      try {
        const {db, items} = await voteRows(scope);
        const row = items[0];
        const receipt = row ? await readReceipt(row) : null;
        if (viewer !== session || scopeId !== capabilities?.network_scope_id) throw new Error('Session changed.');
        if (receipt && !(await db.matchLocalReceipt(scope, row.pending, receipt))) throw new Error('Receipt could not be matched.');
        if (viewer !== session || scopeId !== capabilities?.network_scope_id) throw new Error('Session changed.');
        // A local digest match is not an organizer attestation or proof of inclusion.
        const state = {scope, pending: row && !receipt ? row.pending : null,
          pendingDigest: row && !receipt ? row.digest : null,
          matchedPending: row && receipt ? row.pending : null,
          matchedDigest: row && receipt ? row.digest : null, receipt};
        onReady(state);
        return state;
      } catch (error) {
        if (error.status === 403) throw error;
        const state = {scope, issue: error.code === 'limit' ? 'voteStorageLimit' : 'voteStorageUnavailable'};
        onReady(state);
        return state;
      }
    });
  } catch (error) {
    if (error.status === 403) throw error;
    const state = {scope, issue: error.code === 'limit' ? 'voteStorageLimit' : 'voteStorageUnavailable'};
    onReady(state);
    return state;
  }
}

async function savedVotePortfolio(payload) {
  const viewer = session;
  const scopeId = capabilities?.network_scope_id;
  if (capabilities?.lab_enabled !== true) return {items: [], pages: 0, incomplete: false};
  if (!validNetworkScope(scopeId) || payload.network_scope_id !== scopeId) return {items: [], pages: 0, incomplete: true};
  let scan;
  try { scan = await (await voteDatabase()).candidates(scopeId, viewer?.email); }
  catch { return {items: [], pages: 0, incomplete: true}; }
  if (viewer !== session || scopeId !== capabilities?.network_scope_id) return {items: [], pages: 0, incomplete: false};
  const candidates = scan.items;
  const pages = Math.ceil(candidates.length / SAVED_VOTES_PAGE_SIZE);
  savedVotePage = Math.max(0, Math.min(savedVotePage, pages - 1));
  const start = savedVotePage * SAVED_VOTES_PAGE_SIZE;
  let incomplete = scan.incomplete;
  const loaded = await Promise.all(candidates.slice(start, start + SAVED_VOTES_PAGE_SIZE).map(async id => {
    let detail;
    try { detail = await api(`/api/hierarchy/elections/${encodeURIComponent(id)}`); }
    catch (error) { if (error.status === 403) throw error; incomplete = true; return null; }
    if (viewer !== session || scopeId !== capabilities?.network_scope_id || detail.id !== id) return null;
    const state = await loadVoteState(detail, viewer, scopeId);
    if (state.issue) { incomplete = true; return null; }
    if (state.pending) return {...detail, pendingOnDevice: true, receiptBrowserMatched: false};
    return state.receipt ? {...detail, my_receipt: state.receipt, my_status: state.receipt.status,
      receiptBrowserMatched: true} : null;
  }));
  return {items: loaded.filter(Boolean), pages, incomplete};
}

function renderSavedVotes(items, pages, incomplete) {
  const retryFocused = document.activeElement === $savedRetry;
  $savedVotes.hidden = !items.length && pages < 2 && !incomplete;
  $savedIncomplete.hidden = !incomplete;
  $savedIncomplete.textContent = incomplete ? t('savedVoteIncomplete') : '';
  $savedRetry.hidden = !incomplete;
  if (retryFocused && !incomplete) byId($savedVotes.hidden ? 'catalogue-title' : 'saved-vote-title').focus();
  byId('saved-vote-pagination').hidden = pages < 2;
  $savedPrevious.disabled = savedVotePage === 0;
  $savedNext.disabled = savedVotePage + 1 >= pages;
  byId('saved-vote-page').textContent = t('page', {page: savedVotePage + 1});
  const signature = `${locale}|${JSON.stringify(items)}`;
  if (lastSavedVotes !== signature) {
    const active = visibleFocus($savedItems);
    $savedItems.replaceChildren(...items.map(item => card(item, 'mine')));
    restoreFocus($savedItems, active);
    lastSavedVotes = signature;
  }
}

function renderLegacyVotes(scan) {
  const pages = Math.ceil(scan.items.length / SAVED_VOTES_PAGE_SIZE);
  legacyVotePage = Math.max(0, Math.min(legacyVotePage, pages - 1));
  $legacyVotes.hidden = !scan.items.length && !scan.incomplete;
  byId('legacy-vote-incomplete').hidden = !scan.incomplete;
  byId('legacy-vote-pagination').hidden = pages < 2;
  byId('legacy-vote-previous').disabled = legacyVotePage === 0;
  byId('legacy-vote-next').disabled = legacyVotePage + 1 >= pages;
  byId('legacy-vote-page').textContent = t('page', {page: legacyVotePage + 1});
  const start = legacyVotePage * SAVED_VOTES_PAGE_SIZE;
  const entries = scan.items.slice(start, start + SAVED_VOTES_PAGE_SIZE)
    .map((_, index) => el('li', t('legacyVoteItem', {number: start + index + 1})));
  $legacyItems.replaceChildren(...entries);
}

async function showList(section, sequence, focus) {
  const view = views[section];
  const query = queryFor(section);
  $filters.hidden = section === 'mine';
  byId('catalogue-title').textContent = t(section);
  const source = section === 'mine' ? 'participations' : 'elections';
  const key = `${source}?${query}`;
  if (!lastList.startsWith(`${key}|`)) {
    $list.replaceChildren();
    $catalogueMessage.textContent = t('loading');
    byId('pagination').hidden = true;
    $savedVotes.hidden = true;
  }
  const payload = await api(`/api/hierarchy/${key}`);
  if (sequence !== generation) return;
  const recovery = section === 'mine' ? await savedVotePortfolio(payload) : {items: [], pages: 0, incomplete: false};
  if (sequence !== generation) return;
  const legacyViewer = session;
  const legacy = section === 'mine' ? await legacyVoteCandidates(legacyViewer?.email) : {items: [], incomplete: false};
  if (sequence !== generation || legacyViewer !== session) return;
  renderLegacyVotes(legacy);
  updateSync(payload);
  const {next_cursor} = payload;
  const visibleIds = new Set(payload.items.map(item => item.id));
  const recovered = new Map(recovery.items.map(item => [item.id, item]));
  const items = payload.items.map(item => {
    const local = recovered.get(item.id);
    return {...item, pendingOnDevice: Boolean(local?.pendingOnDevice),
      receiptBrowserMatched: Boolean(local?.receiptBrowserMatched && item.my_status === local.my_status
        && sameDisplayedReceipt(item.my_receipt, local.my_receipt))};
  });
  renderSavedVotes(recovery.items.filter(item => !visibleIds.has(item.id)), recovery.pages, recovery.incomplete);
  const signature = `${key}|${locale}|${JSON.stringify(items)}`;
  if (lastList !== signature) {
    const active = visibleFocus($list);
    $list.replaceChildren(...items.map(item => card(item, section)));
    restoreFocus($list, active);
    lastList = signature;
  }
  $catalogueMessage.textContent = items.length || recovery.items.length || recovery.incomplete || legacy.items.length || legacy.incomplete
    ? '' : t(section === 'mine' ? 'emptyMine' : 'emptyCatalogue');
  $next.disabled = !next_cursor;
  $previous.disabled = view.page === 0;
  byId('pagination').hidden = $previous.disabled && $next.disabled;
  byId('page-label').textContent = t('page', {page: view.page + 1});
  view.next = next_cursor;
  if (focus) byId('catalogue-title').focus();
}

async function getDetail(id) {
  const request = Symbol();
  const viewer = session;
  detailRequests.set(id, request);
  let payload;
  try {
    payload = await api(`/api/hierarchy/elections/${encodeURIComponent(id)}`);
  } catch (error) {
    if (viewer !== session || detailRequests.get(id) !== request) throw new StaleDetailError();
    detailRequests.delete(id);
    throw error;
  }
  if (viewer !== session || detailRequests.get(id) !== request) throw new StaleDetailError();
  detailRequests.delete(id);
  detailCache.set(id, payload);
  return payload;
}

function updateDetail(id, payload) {
  // A response issued before a local receipt/publication mutation cannot
  // overwrite the newer state when it eventually completes.
  detailRequests.delete(id);
  detailCache.set(id, payload);
}

function labContext(detail, draftKey, section) {
  if (capabilities?.lab_enabled !== true || detail.lab_enabled !== true) return {};
  const scoped = detail.lab_scoped === true;
  const viewer = session;
  const scopeId = capabilities.network_scope_id;
  const pendingKey = (requestId, sequence) => JSON.stringify([
    viewer?.email, scopeId, detail.id, detail.revision, detail.lab_context_digest, requestId, sequence,
  ]);
  const atElection = () => session === viewer && route().id === detail.id;
  const latest = () => detailCache.get(detail.id);
  const atScope = () => atElection() && validNetworkScope(scopeId) && capabilities?.network_scope_id === scopeId
    && latest()?.revision === detail.revision
    && latest()?.lab_context_digest === detail.lab_context_digest;
  const guarded = async action => {
    const started = generation;
    const observedDetail = latest();
    try {
      return await action();
    } catch (error) {
      // A late 403 must not invalidate a newer navigation, identity, scope,
      // or detail observation. getDetail additionally checks its request ID.
      if (error.status === 403 && started === generation && session === viewer
          && latest() === observedDetail && atScope()) {
        invalidateSession();
        errorMessage(t('loadError'));
        connection();
      }
      throw error;
    }
  };
  const guardedApi = (...args) => guarded(() => api(...args));
  const guardedDetail = () => guarded(() => getDetail(detail.id));
  const scope = voteScope(detail, viewer, scopeId);
  const state = voteStates.get(voteStateKey(scope)) ?? {scope, issue: 'voteStorageUnavailable'};
  const saved = $review.open ? null : state.pending;
  const repaint = () => {
    if (!atScope()) return;
    lastDetail = '';
    paintDetail(latest(), section, false);
  };
  const clearDraft = () => {
    drafts.get(draftKey)?.clear();
    drafts.delete(draftKey);
  };
  const showReceipt = (receipt, clearPreview) => withVoteLock(scope, async () => {
    if (!atScope()) return;
    await checkCurrentScope();
    const {db, items} = await voteRows(scope);
    const row = items[0];
    if (!atScope() || !row) throw new Error('Saved encrypted vote is unavailable.');
    if (row.pending.sequence < receipt.sequence
        || (row.pending.sequence === receipt.sequence && (row.pending.envelope.request_id !== receipt.request_id
          || row.digest !== receipt.local_envelope_digest))) throw new Error('Receipt does not match the current saved vote.');
    let fresh;
    try {
      fresh = await getLabReceipt(guardedApi, detail.id, {request_id: row.pending.envelope.request_id,
        sequence: row.pending.sequence}, scoped, scopeId, row.digest);
    } catch (error) {
      if (error.status !== 404) throw error;
      if (!atScope()) return;
      state.pending = row.pending;
      state.pendingDigest = row.digest;
      state.matchedPending = null;
      state.matchedDigest = null;
      state.receipt = null;
      if (clearPreview) clearDraft();
      repaint();
      return;
    }
    if (!atScope() || !(await db.matchLocalReceipt(scope, row.pending, fresh)) || !atScope()) throw new Error('Receipt could not be matched.');
    pendingOperations.delete(pendingKey(fresh.request_id, fresh.sequence));
    state.pending = null;
    state.pendingDigest = null;
    state.matchedPending = row.pending;
    state.matchedDigest = row.digest;
    state.receipt = fresh;
    if (clearPreview) clearDraft();
    const before = latest();
    if ((before.my_receipt?.sequence ?? 0) > fresh.sequence) {
      repaint();
      return;
    }
    const current = fresh.status === 'accepted' || fresh.status === 'included' ? fresh : before.my_current_receipt;
    const updated = {...before, my_receipt: fresh, my_status: fresh.status, my_current_receipt: current};
    updateDetail(detail.id, updated);
    repaint();
    announce(t(`vote_${fresh.status}`));
    if (clearPreview) byId('my-receipt-title')?.focus();
  });
  function assertCanVote({allowOffline = false} = {}) {
    if (!atScope() || state.issue || !canVoteInLab(capabilities, latest()) || (!navigator.onLine && !(allowOffline && scoped))) {
      throw Object.assign(new Error('Laboratory voting is unavailable.'), {code: 'ineligible'});
    }
  }
  async function checkCurrentScope() {
    if (!atScope()) throw Object.assign(new Error('Laboratory scope changed.'), {code: 'ineligible'});
    const current = await guardedApi('/api/hierarchy/capabilities');
    if (!atScope() || current.network_scope_id !== scopeId || !labVotingEnabled(current)) {
      throw Object.assign(new Error('Laboratory scope changed.'), {code: 'ineligible'});
    }
  }
  async function checkLegacy() {
    const scan = await legacyVoteCandidates(viewer?.email);
    if (!atScope() || scan.incomplete || scan.items.some(item => item.electionId === detail.id)) {
      throw Object.assign(new Error('An older saved vote needs attention.'), {code: 'legacy'});
    }
  }
  const digestFor = pending => localEnvelopeDigest({envelope: pending.envelope, sequence: pending.sequence}, {
    electionId: detail.id, revision: detail.revision,
    contextDigest: detail.lab_context_digest,
    optionCount: detail.options?.length,
  });
  const checkReceipt = async (previous, pending) => {
    if (!atScope() || capabilities?.lab_enabled !== true) throw new Error('Laboratory session changed.');
    await checkCurrentScope();
    const digest = await digestFor(pending);
    if (!atScope()) throw new Error('Laboratory session changed.');
    const receipt = await getLabReceipt(guardedApi, detail.id, previous, scoped, scopeId, digest);
    if (!atScope() || !(await (await voteDatabase()).matchLocalReceipt(scope, {envelope: pending.envelope, sequence: pending.sequence}, receipt)) || !atScope()) {
      throw new Error('Receipt could not be matched.');
    }
    return receipt;
  };
  const submit = pending => withVoteLock(scope, async () => {
    assertCanVote();
    await checkCurrentScope();
    await checkLegacy();
    try {
      await guardedDetail();
    } catch (error) {
      // A navigation refresh can supersede this request even when the same
      // voter is retrying the same election. Retry once only while the
      // captured identity, scope, and route are still current; another stale
      // response or any authorization change fails closed.
      if (!(error instanceof StaleDetailError)) throw error;
      assertCanVote();
      await checkCurrentScope();
      assertCanVote();
      await guardedDetail();
    }
    assertCanVote();
    if ((latest()?.my_receipt?.sequence ?? 0) > pending.sequence) {
      throw Object.assign(new Error('A newer submission is present.'), {code: 'ineligible'});
    }
    await checkCurrentScope();
    const digest = await digestFor(pending);
    const {items} = await voteRows(scope);
    if (items.some(row => row.pending.sequence > pending.sequence)) {
      throw Object.assign(new Error('A newer encrypted ballot exists.'), {code: 'storage'});
    }
    if (!items.some(row => row.digest === digest && row.pending.sequence === pending.sequence
        && row.pending.envelope.request_id === pending.envelope.request_id)) {
      throw Object.assign(new Error('Encrypted ballot not committed.'), {code: 'storage'});
    }
    assertCanVote();
    const previous = {request_id: pending.envelope.request_id, sequence: pending.sequence};
    try {
      // A second tab or an earlier request may already have sent this copy.
      return await checkReceipt(previous, pending);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    assertCanVote();
    await checkCurrentScope();
    assertCanVote();
    await submitLabEnvelope(guardedApi, detail.id, pending, scoped, scopeId, digest);
    // The POST response is not a durable status confirmation; re-query it.
    return checkReceipt(previous, pending);
  });
  const durableReview = {
    persist: async (pending, {signal, holdLocally = false} = {}) => {
      signal?.throwIfAborted();
      assertCanVote({allowOffline: true});
      await checkCurrentScope();
      signal?.throwIfAborted();
      await checkLegacy();
      signal?.throwIfAborted();
      assertCanVote({allowOffline: true});
      let committed = false;
      let backendHeld = false;
      let holdFailed = false;
      try {
        await withVoteLock(scope, async () => {
          signal?.throwIfAborted();
          assertCanVote({allowOffline: true});
          const stored = await (await voteDatabase()).save(scope, {envelope: pending.envelope, sequence: pending.sequence});
          committed = true;
          signal?.throwIfAborted();
          assertCanVote({allowOffline: true});
          if (stored.conflict) throw new Error('Conflicting encrypted ballot variants.');
          await voteRows(scope);
          signal?.throwIfAborted();
          assertCanVote({allowOffline: true});
          state.pending = {envelope: pending.envelope, sequence: pending.sequence};
          state.pendingDigest = stored.digest;
          if (holdLocally || !navigator.onLine) {
            try {
              await checkCurrentScope();
              signal?.throwIfAborted();
              const digest = await digestFor(pending);
              assertCanVote({allowOffline: true});
              await holdLabEnvelope(guardedApi, detail.id, {envelope: pending.envelope, sequence: pending.sequence},
                scoped, scopeId, digest, {signal});
              signal?.throwIfAborted();
              assertCanVote({allowOffline: true});
              backendHeld = true;
            } catch (error) {
              if (error.name === 'AbortError' || error.code === 'ineligible' || error.status === 403) throw error;
              // The backend may have committed even when its response was
              // lost. Preserve the browser copy and require a new click.
              assertCanVote({allowOffline: true});
              holdFailed = true;
            }
          }
        }, {signal});
      } catch (error) {
        // A transaction may have committed even if the caller cancelled or
        // a later check failed; force a reload before creating another vote.
        if (committed) state.issue = 'voteStorageUnavailable';
        if (error.name === 'AbortError' || error.code === 'ineligible' || error.status === 403) throw error;
        throw Object.assign(new Error('Laboratory vote storage is unavailable.'), {code: 'storage'});
      }
      return {backendHeld, holdFailed};
    },
    deferSubmit: () => !navigator.onLine,
    onEncrypted: () => { clearDraft(); repaint(); },
    onReviewClosed: repaint,
  };
  const labVote = !state.issue && !saved && canVoteInLab(capabilities, detail) ? {
    prepare: async (points, hooks) => {
      assertCanVote({allowOffline: true});
      await checkCurrentScope();
      await checkLegacy();
      await guardedDetail();
      hooks.signal.throwIfAborted();
      assertCanVote({allowOffline: true});
      return prepareLabEnvelope(guardedApi, points, {
        ...hooks, scopedElectionId: scoped ? detail.id : undefined, contextDigest: detail.lab_context_digest,
        scopeId,
      });
    },
    submit,
    getReceipt: checkReceipt,
    onSubmitted: receipt => showReceipt(receipt, true),
    ...durableReview,
  } : null;
  const receiptCopy = saved ?? state.matchedPending;
  const refreshReceipt = detail.my_receipt && receiptCopy ? async previous => {
    await showReceipt(await checkReceipt(previous, receiptCopy), false);
  } : null;
  const operationKey = saved ? pendingKey(saved.envelope.request_id, saved.sequence) : null;
  if (operationKey && !pendingOperations.has(operationKey)) pendingOperations.set(operationKey, {busy: false});
  const pendingLabVote = saved ? {
    operation: pendingOperations.get(operationKey),
    canRetry: canVoteInLab(capabilities, detail) && saved.sequence > (detail.my_receipt?.sequence ?? 0),
    retry: async () => {
      if (!atScope()) throw new Error('Laboratory session changed.');
      await showReceipt(await submit(saved), true);
    },
    check: async () => {
      await showReceipt(await checkReceipt({request_id: saved.envelope.request_id, sequence: saved.sequence}, saved), true);
    },
  } : null;
  return {labVote, refreshReceipt, pendingLabVote, voteStorageIssue: state.issue,
    receiptProvenance: sameDisplayedReceipt(detail.my_receipt, state.receipt) ? 'browser' : 'local'};
}

function paintDetail(detail, section, focus) {
  // Repaint when the locally stored vote changes, without serializing its
  // ciphertext or proof into this in-memory render signature.
  const localScope = voteStateKey(voteScope(detail, session, capabilities?.network_scope_id));
  const localState = voteStates.get(localScope);
  const ballotIdentity = (pending, digest) => pending
    ? [pending.sequence, pending.envelope.request_id, digest ?? null] : null;
  const localView = localState ? [localState.issue ?? null,
    ballotIdentity(localState.pending, localState.pendingDigest),
    ballotIdentity(localState.matchedPending, localState.matchedDigest)] : null;
  const signature = JSON.stringify([section, locale, localScope, localView, detail]);
  if (lastDetail === signature && $detail.firstChild) {
    if (focus) byId('detail-title')?.focus();
    return;
  }
  const viewKey = JSON.stringify([section, detail.id]);
  const selection = $detail.dataset.viewKey === viewKey ? focusSelection($detail) : null;
  const draftKey = JSON.stringify([capabilities?.network_scope_id, session?.email, detail.id, detail.revision]);
  if (!drafts.has(draftKey)) drafts.set(draftKey, new Map());
  const owner = session;
  const publishLab = detail.can_edit && detail.can_publish_lab === true ? async () => {
    const current = detailCache.get(detail.id);
    if (owner !== session || route().id !== detail.id || current?.revision !== detail.revision
        || current?.can_publish_lab !== true) throw new LocalRequestError(409);
    const published = await api(`/api/hierarchy/drafts/${encodeURIComponent(detail.id)}/publish-lab`, {}, {
      revision: detail.revision,
    });
    const status = published?.publication_status;
    const hasObservation = ['local_pending', 'witness_observed'].includes(status);
    const ended = status === undefined && ['closing', 'closed', 'published', 'withheld', 'cancelled'].includes(published?.status);
    if (published?.id !== detail.id || published.lab_scoped !== true || published.can_edit !== false
        || published.organizer !== owner.email || (!hasObservation && !ended)) {
      throw new LocalRequestError(503);
    }
    if (owner !== session || route().id !== detail.id) return;
    updateDetail(detail.id, published);
    paintDetail(published, route().section, true);
    const message = ended ? `election_${published.status}`
      : status === 'local_pending' ? 'publishLabLocalPending' : 'publishLabWitnessObserved';
    announce(t(message));
  } : null;
  const context = {section, t, locale, preview: drafts.get(draftKey),
    networkScopeUnavailable: detail.lab_enabled === true && !validNetworkScope(capabilities?.network_scope_id),
    organizerLabMonitor: Boolean(session?.email && detail.organizer === session.email
      && detail.synthetic === true && detail.lab_enabled === true && capabilities?.lab_enabled === true),
    optionOffset: detailOptionOffsets.get(draftKey),
    onOptionOffsetChange: offset => detailOptionOffsets.set(draftKey, offset),
    draftsEnabled: capabilities.drafts_enabled === true, publishLab, ...labContext(detail, draftKey, section)};
  const rendered = renderDetail(detail, context);
  // Keep an open confirmation (including a request already in flight) only
  // while the same draft revision and publication permission remain current.
  const panel = $detail.querySelector('#publish-lab-confirmation');
  const open = $detail.querySelector('#publish-lab-open');
  const nextPanel = rendered.querySelector('#publish-lab-confirmation');
  const nextOpen = rendered.querySelector('#publish-lab-open');
  if ($detail.dataset.viewKey === viewKey && $detail.dataset.draftKey === draftKey && context.publishLab && panel && !panel.hidden
      && open && nextPanel && nextOpen) {
    open.textContent = nextOpen.textContent;
    panel.querySelector('h3').textContent = nextPanel.querySelector('h3').textContent;
    panel.querySelector('p').textContent = nextPanel.querySelector('p').textContent;
    for (const key of ['publish-lab-cancel', 'publish-lab-confirm']) {
      panel.querySelector(`[data-focus-key="${key}"]`).textContent = nextPanel.querySelector(`[data-focus-key="${key}"]`).textContent;
    }
    nextOpen.replaceWith(open);
    nextPanel.replaceWith(panel);
  }
  $detail.replaceChildren(rendered);
  $detail.dataset.viewKey = viewKey;
  $detail.dataset.draftKey = draftKey;
  lastDetail = signature;
  if (focus) byId('detail-title').focus();
  else restoreDetailFocus($detail, selection);
}

async function showDetail(id, section, sequence, focus) {
  if ($detail.dataset.viewKey !== JSON.stringify([section, id]) || !$detail.firstChild) {
    $detail.replaceChildren(el('p', t('loading')));
    delete $detail.dataset.viewKey;
    lastDetail = '';
  }
  const detail = await getDetail(id);
  if (sequence !== generation) return;
  if (capabilities?.lab_enabled === true && detail.lab_enabled === true) {
    const viewer = session;
    const scopeId = capabilities.network_scope_id;
    try {
      await loadVoteState(detail, viewer, scopeId, state => {
        if (sequence !== generation || viewer !== session || scopeId !== capabilities?.network_scope_id
            || detailCache.get(id) !== detail) return;
        const stateKey = voteStateKey(state.scope);
        const currentState = voteStates.get(stateKey);
        if (currentState && currentState !== state) {
          // Retained controls reference this object. Refresh it only for the
          // exact same scope and remove fields that are no longer present.
          for (const key of Object.keys(currentState)) delete currentState[key];
          Object.assign(currentState, state);
        } else if (!currentState) {
          voteStates.set(stateKey, state);
        }
        if (state.receipt) {
          detail.my_receipt = state.receipt;
          detail.my_status = state.receipt.status;
        } else if (state.issue || (state.pending && detail.my_receipt?.request_id === state.pending.envelope.request_id)) {
          detail.my_receipt = null;
          detail.my_status = null;
          detail.my_current_receipt = null;
        }
        paintDetail(detail, section, focus);
      });
    } catch (error) {
      if (sequence !== generation || viewer !== session || scopeId !== capabilities?.network_scope_id
          || detailCache.get(id) !== detail) throw new StaleDetailError();
      throw error;
    }
    return;
  }
  paintDetail(detail, section, focus);
}

function organizerHeading(key) {
  const title = el('h2', t(key));
  title.id = 'organizer-title';
  title.tabIndex = -1;
  return title;
}

function draftAttemptPanel({owner, scope, active, draftKey}) {
  const panel = el('section', null, 'notice');
  panel.hidden = true;
  panel.setAttribute('aria-live', 'polite');
  const unavailable = () => { panel.hidden = false; panel.replaceChildren(el('p', t('draftAttemptUnavailable'))); };
  const refresh = async () => {
    if (!active() || !panel.isConnected) return;
    if (!navigator.locks?.request || !validNetworkScope(scope.scopeId)) { unavailable(); return; }
    let row;
    try { row = await (await draftAttemptDatabase()).get(scope); }
    catch { if (active() && panel.isConnected) unavailable(); return; }
    if (!active() || !panel.isConnected) return;
    if (!row) {
      let previous;
      try { previous = await (await draftAttemptDatabase()).history(scope); }
      catch { if (active() && panel.isConnected) unavailable(); return; }
      if (!active() || !panel.isConnected) return;
      const saved = previous.items.filter(item => item.state === 'committed');
      if (!saved.length && !previous.incomplete) { panel.hidden = true; panel.replaceChildren(); return; }
      panel.hidden = false;
      const nodes = [el('p', t('draftAttemptHistory'))];
      saved.forEach((item, index) => nodes.push(link(t('draftAttemptHistoryOpen', {number: index + 1}), budgetHash('explore', item.draftId))));
      if (previous.incomplete) nodes.push(el('p', t('draftAttemptHistoryIncomplete')));
      panel.replaceChildren(...nodes);
      return;
    }
    panel.hidden = false;
    const status = el('p', t('draftAttemptPending'));
    const resolve = button(t('draftAttemptResolve'), async () => {
      resolve.disabled = true;
      try {
        const result = await withDraftAttemptLock(scope, async () => {
          if (!active()) throw new Error('Session changed.');
          const store = await draftAttemptDatabase();
          const current = await store.get(scope);
          if (!current || current.attempt !== row.attempt || !active()) throw new Error('Attempt changed.');
          const answer = checkedDraftAttemptResult(await api('/api/hierarchy/drafts/resolve-v1',
            {schema_version: 1, attempt: current.attempt}, {scopeId: scope.scopeId}));
          if (!active()) throw new Error('Session changed.');
          if (answer.state === 'cancelled') await acknowledgeDraftAttempt(store, scope, current.attempt, answer, active);
          return answer;
        });
        if (!active() || !panel.isConnected) return;
        if (result.state === 'cancelled') {
          const saved = organizerDrafts.get(draftKey);
          if (saved?.owner === owner) organizerDrafts.set(draftKey, {...saved, outcomeUnknown: false});
          announce(t('draftAttemptCancelled'));
          lastOrganizer = '';
          await navigate();
          return;
        }
        const open = button(t('draftAttemptOpen'), async () => {
          open.disabled = true;
          try {
            await withDraftAttemptLock(scope, async () => {
              if (!active()) throw new Error('Session changed.');
              const store = await draftAttemptDatabase();
              const current = await store.get(scope);
              if (!current || current.attempt !== row.attempt || !active()) throw new Error('Attempt changed.');
              const fresh = checkedDraftAttemptResult(await api('/api/hierarchy/drafts/resolve-v1',
                {schema_version: 1, attempt: current.attempt}, {scopeId: scope.scopeId}));
              if (!active() || fresh.state !== 'committed' || fresh.draft_id !== result.draft_id) throw new Error('Attempt changed.');
              await acknowledgeDraftAttempt(store, scope, current.attempt, fresh, active);
            });
            if (active()) location.hash = budgetHash('explore', result.draft_id);
          } catch (error) {
            if (!active() || !panel.isConnected) return;
            if (error?.status === 403 && owner === session) { invalidateSession(); errorMessage(t('loadError')); connection(); return; }
            status.textContent = t('draftAttemptResolveFailed');
            open.disabled = false;
          }
        });
        status.textContent = t('draftAttemptCommitted');
        panel.replaceChildren(status, open);
      } catch (error) {
        if (!active() || !panel.isConnected) return;
        if (error?.status === 403 && owner === session) { invalidateSession(); errorMessage(t('loadError')); connection(); return; }
        status.textContent = t('draftAttemptResolveFailed');
        resolve.disabled = false;
      }
    });
    panel.replaceChildren(status, resolve);
  };
  return {panel, refresh};
}

async function showOrganizer(current, sequence, focus) {
  const {id, option} = current;
  const url = location.hash;
  const title = organizerHeading('organize');
  const content = [title, el('p', t('manageIntro'), 'subtle')];
  if (capabilities.limits) {
    content.push(el('p', t('limitInfo', capabilities.limits), 'subtle'));
  }
  if (!capabilities.drafts_enabled) {
    $organize.replaceChildren(...content, el('p', t('organizerUnavailable'), 'notice'));
    if (focus) title.focus();
    return;
  }
  if (id || location.hash === '#organize/new') {
    if (lastOrganizer === url && $organize.querySelector('form')?.dataset.uiLocale === locale) return;
    $organize.replaceChildren(...content, el('p', t('loading'), 'subtle'));
    let parent;
    let parentOption;
    let existing;
    if (id && location.hash !== '#organize/new') {
      if (option === 'edit') {
        existing = await getDetail(id);
        if (!existing.can_edit) throw new LocalRequestError(404);
        if (existing.parent_id) {
          parent = await getDetail(existing.parent_id);
          parentOption = parent.options?.find(item => item.id === existing.parent_option_id);
          if (!parentOption) throw new LocalRequestError(404);
        }
      } else {
        parent = await getDetail(id);
        parentOption = parent.options?.find(item => item.id === option);
        if (!parentOption?.can_create_child) {
          throw new LocalRequestError(404);
        }
      }
      if (sequence !== generation) return;
    }
    const owner = session;
    const editorEpoch = organizerEpoch;
    const scopeId = capabilities?.network_scope_id ?? null;
    const networkName = capabilities?.network ?? '';
    const draftKey = JSON.stringify([owner?.email, scopeId, networkName, url]);
    const remembered = organizerDrafts.get(draftKey);
    const restored = remembered?.owner === owner ? remembered : null;
    const baseRevision = restored?.baseRevision ?? existing?.revision ?? null;
    const parentRevision = restored?.parentRevision ?? parent?.revision ?? null;
    const changed = Boolean(restored && ((existing?.revision ?? null) !== baseRevision
      || (parent?.revision ?? null) !== parentRevision || restored.savedEarlier || restored.outcomeUnknown));
    const draftNotice = el('p', changed ? t(restored?.outcomeUnknown ? 'unsavedDraftOutcomeUnknown'
      : restored?.savedEarlier ? 'unsavedDraftSavedEarlier' : 'unsavedDraftChanged') : '', 'notice');
    draftNotice.id = 'organizer-transaction-notice';
    draftNotice.hidden = !changed;
    draftNotice.setAttribute('role', 'status');
    content.push(draftNotice);
    const attemptScope = {scopeId, email: owner?.email};
    const sameOwner = () => editorEpoch === organizerEpoch && owner === session
      && scopeId === (capabilities?.network_scope_id ?? null)
      && networkName === (capabilities?.network ?? '');
    const activeEditor = () => sequence === generation && location.hash === url && sameOwner();
    const recovery = existing ? null : draftAttemptPanel({owner, scope: attemptScope, active: activeEditor, draftKey});
    if (recovery) content.push(recovery.panel);
    const save = async payload => {
      const sequenceAtSave = generation;
      const draftVersion = organizerDrafts.get(draftKey)?.version;
      if (editorEpoch !== organizerEpoch || owner !== session || scopeId !== (capabilities?.network_scope_id ?? null)
          || networkName !== (capabilities?.network ?? '') || changed
          || organizerDrafts.get(draftKey)?.savedEarlier || organizerDrafts.get(draftKey)?.outcomeUnknown
          || organizerSaves.has(draftKey)) throw new LocalRequestError(409);
      const saveTicket = Symbol();
      organizerSaves.set(draftKey, saveTicket);
      let result;
      let creationNeedsResolution = false;
      try {
        result = existing
          ? await api(`/api/hierarchy/drafts/${encodeURIComponent(existing.id)}`, payload, {
            method: 'PUT', revision: baseRevision,
          })
          : await withDraftAttemptLock(attemptScope, async () => {
            if (!activeEditor()) throw new Error('Session changed.');
            const store = await draftAttemptDatabase();
            const previousAttempt = await store.get(attemptScope);
            if (previousAttempt) {
              creationNeedsResolution = true;
              throw Object.assign(new Error('Resolve the previous attempt first.'), {code: 'draft_attempt_pending'});
            }
            const attempt = await store.begin(attemptScope);
            creationNeedsResolution = true;
            if (!activeEditor()) throw new Error('Session changed.');
            const answer = checkedDraftAttemptResult(await api('/api/hierarchy/drafts/create-v1',
              {schema_version: 1, attempt: attempt.attempt, draft: payload}, {scopeId}));
            if (!sameOwner() || answer.state !== 'committed') throw new Error('Draft creation result unavailable.');
            return {id: answer.draft_id};
          });
      } catch (error) {
        if (error?.status === 403 && sequenceAtSave === generation && location.hash === url
            && editorEpoch === organizerEpoch && owner === session
            && scopeId === (capabilities?.network_scope_id ?? null) && networkName === (capabilities?.network ?? '')) {
          invalidateSession();
          errorMessage(t('loadError'));
          connection();
        }
        // A lost response may follow a committed creation. Do not repeat the
        // POST automatically or offer a retry as though it were idempotent.
        if (!existing && creationNeedsResolution && editorEpoch === organizerEpoch && owner === session
            && scopeId === (capabilities?.network_scope_id ?? null) && networkName === (capabilities?.network ?? '')) {
          const currentDraft = organizerDrafts.get(draftKey);
          if (currentDraft) organizerDrafts.set(draftKey, {...currentDraft, outcomeUnknown: true});
          if (location.hash === url) {
            const visibleNotice = $organize.querySelector('#organizer-transaction-notice');
            if (visibleNotice) {
              visibleNotice.textContent = t('unsavedDraftOutcomeUnknown');
              visibleNotice.hidden = false;
            }
          }
          announce(t('unsavedDraftOutcomeUnknown'));
          await recovery?.refresh();
        }
        if (!existing && !creationNeedsResolution && error?.status !== 403) {
          throw Object.assign(new Error('Draft attempt storage unavailable.'), {code: 'draft_attempt_unavailable'});
        }
        throw error;
      } finally {
        if (organizerSaves.get(draftKey) === saveTicket) organizerSaves.delete(draftKey);
      }
      if (editorEpoch !== organizerEpoch || owner !== session || scopeId !== (capabilities?.network_scope_id ?? null)
          || networkName !== (capabilities?.network ?? '')) return;
      const currentDraft = organizerDrafts.get(draftKey);
      if (currentDraft?.version !== draftVersion) {
        // The saved response belongs to an earlier edit. Retain newer changes
        // and block another submission until the user reconciles explicitly;
        // on a new draft, another POST would otherwise create a duplicate.
        if (currentDraft) organizerDrafts.set(draftKey, {...currentDraft, savedEarlier: true});
        if (location.hash === url) {
          const visibleNotice = $organize.querySelector('#organizer-transaction-notice');
          if (visibleNotice) {
            visibleNotice.textContent = t('unsavedDraftSavedEarlier');
            visibleNotice.hidden = false;
          }
        }
        announce(t('unsavedDraftSavedEarlier'));
        return;
      }
      organizerDrafts.delete(draftKey);
      announce(t('draftSaved'));
      if (sequenceAtSave === generation && location.hash === url) {
        lastOrganizer = '';
        $organize.replaceChildren();
        location.hash = budgetHash('explore', result.id);
      }
    };
    const editor = draftEditor({
      t, locale, parent, parentOption, existing, save, restore: restored?.snapshot,
      onChange: snapshot => {
        if (editorEpoch !== organizerEpoch || owner !== session || scopeId !== (capabilities?.network_scope_id ?? null)
            || networkName !== (capabilities?.network ?? '')) return;
        const previous = organizerDrafts.get(draftKey);
        if (previous && JSON.stringify(previous.snapshot) === JSON.stringify(snapshot)) return;
        // A unique token avoids an older save deleting newer edits, even if a
        // previous successful save removed and recreated this map entry.
        organizerDrafts.set(draftKey, {owner, snapshot, baseRevision, parentRevision, version: Symbol(),
          savedEarlier: previous?.savedEarlier === true, outcomeUnknown: previous?.outcomeUnknown === true});
      },
      currencies: capabilities.currencies,
    });
    editor.dataset.uiLocale = locale;
    $organize.replaceChildren(...content, editor);
    await recovery?.refresh();
    if (sequence !== generation) return;
    lastOrganizer = url;
  } else {
    const draftsTitle = el('h3', t('yourDrafts'), 'organizer-drafts');
    const list = el('ul', null, 'cards');
    const newest = link(t('newDraft'), '#organize/new');
    $organize.replaceChildren(...content, newest, draftsTitle, list);
    lastOrganizer = url;
    const result = await api('/api/hierarchy/elections?scope=drafts');
    if (sequence !== generation) return;
    updateSync(result);
    list.replaceChildren(...result.items.map(item => card(item, 'explore')));
  }
  if (focus) title.focus();
}

async function navigate({focus = false, periodic = false} = {}) {
  if (periodic && (!navigator.onLine || document.hidden || $review.open)) return;
  const current = route();
  if (periodic && current.section === 'organize') return;
  cancelDraftAttemptAcknowledgements();
  const sequence = ++generation;
  try {
    await connect(sequence);
    if (sequence !== generation) return;
    const {section, id} = current;
    const view = section === 'organize' ? 'organizer' : id ? 'detail' : 'catalogue';
    show(section, view);
    if (view === 'organizer') await showOrganizer(current, sequence, focus);
    else if (view === 'detail') await showDetail(id, section, sequence, focus);
    else await showList(section, sequence, focus);
    if (sequence !== generation) return;
    errorMessage('');
  } catch (error) {
    if (sequence !== generation) return;
    if (error instanceof StaleDetailError) return;
    if (error.status === 403) invalidateSession();
    if (error.status === 404 && current.id) {
      detailCache.delete(current.id);
      if (current.section === 'organize') $organize.replaceChildren(organizerHeading('organize'));
      else {
        const title = el('h2', t('missingBudget'));
        title.id = 'detail-title';
        $detail.replaceChildren(title, link(t(current.section === 'mine' ? 'backMine' : 'backExplore'), `#${current.section}`));
      }
    } else {
      errorMessage(t('loadError'));
      if ($catalogueMessage.textContent === t('loading')) $catalogueMessage.textContent = '';
    }
    connection();
  }
}

$filters.addEventListener('submit', event => {
  event.preventDefault();
  activeFilters = new URLSearchParams();
  for (const [key, value] of new FormData($filters)) {
    if (value.trim()) activeFilters.set(key, value.trim());
  }
  views.explore = {cursors: [null], page: 0};
  navigate();
});
$filters.addEventListener('reset', () => {
  queueMicrotask(() => {
    activeFilters = new URLSearchParams();
    views.explore = {cursors: [null], page: 0};
    navigate();
  });
});
$next.addEventListener('click', () => {
  const view = views[route().section];
  if (!view?.next) return;
  view.cursors[view.page + 1] = view.next;
  view.page += 1;
  navigate({focus: true});
});
$previous.addEventListener('click', () => {
  const view = views[route().section];
  if (!view?.page) return;
  view.page -= 1;
  navigate({focus: true});
});
$savedNext.addEventListener('click', () => {
  savedVotePage += 1;
  navigate();
});
$savedRetry.addEventListener('click', () => navigate());
$savedPrevious.addEventListener('click', () => {
  savedVotePage -= 1;
  navigate();
});
byId('legacy-vote-previous').addEventListener('click', () => { legacyVotePage -= 1; navigate(); });
byId('legacy-vote-next').addEventListener('click', () => { legacyVotePage += 1; navigate(); });
byId('locale').addEventListener('change', event => {
  locale = event.target.value;
  const url = new URL(location.href);
  url.searchParams.set('lang', locale);
  history.replaceState(null, '', url.toString());
  staticLabels();
  navigate();
});
byId('refresh').addEventListener('click', () => { navigate(); void checkLocalWorkerStatus(); });
byId('privacy').addEventListener('click', () => byId('privacy-dialog').showModal());
document.querySelector('.skip-link').addEventListener('click', event => {
  event.preventDefault();
  byId('main').focus();
});
window.addEventListener('hashchange', () => {
  if ($review.open) $review.close();
  navigate({focus: true});
});
window.addEventListener('online', () => { navigate(); void checkLocalWorkerStatus(); }, refreshOption);
window.addEventListener('offline', connection, refreshOption);
window.addEventListener('pagehide', () => {
  // Ignore any status response that arrives after the page enters bfcache.
  workerCheckSerial++;
  workerPageEpoch++;
  cancelDraftAttemptAcknowledgements();
  organizerEpoch++;
  if ($review.open) $review.close();
  drafts.clear();
  organizerDrafts.clear();
  organizerSaves.clear();
  voteStates.clear();
  detailOptionOffsets.clear();
  detailRequests.clear();
  $detail.replaceChildren();
  $organize.replaceChildren();
  lastOrganizer = '';
  $savedVotes.hidden = true;
  $savedItems.replaceChildren();
  $legacyVotes.hidden = true;
  $legacyItems.replaceChildren();
  lastSavedVotes = '';
  if (route().section === 'mine') {
    $list.replaceChildren();
    lastList = '';
  }
  byId('review-content').replaceChildren();
  lastDetail = '';
});
window.addEventListener('pageshow', event => { if (event.persisted) { navigate(); void checkLocalWorkerStatus(); } });
setInterval(() => navigate({periodic: true}), 15000);
// Poll separately from navigation: the review dialog suppresses periodic
// navigation, but a local-worker failure must still be shown while it is open.
setInterval(() => { if (!document.hidden) void checkLocalWorkerStatus(); }, 15000);

staticLabels();
navigate();
