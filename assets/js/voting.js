// Presentation and transient form state only. Python owns voting rules and storage.
import { budgetExplorer } from './budget-explorer.js';
import { mountAgora } from './agora.js';
const $ = (selector) => document.querySelector(selector);
let session, records = [], filter = 'all', editing = null, closing = null;
const choices = new Map();
const cards = new Map();
let sessionRequest, latestRefresh = 0, polling = false, agoraMounted = false;
const node = (name = 'New project') => ({ id: crypto.randomUUID().replaceAll('-', ''), name, color: null, children: [] });
let tree = node('Community budget');
let suggestedAllocations = null;

function element(tag, text, className) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (className) el.className = className;
  return el;
}
function button(text, action, className) {
  const el = element('button', text, className); el.type = 'button';
  el.addEventListener('click', () => action(el)); return el;
}
function notice(message, error = false) {
  $('#notice').textContent = message; $('#notice').classList.toggle('error', error);
}
async function api(path, method = 'GET', body) {
  let response;
  try {
    response = await fetch(path, { method, headers: { 'Content-Type': 'application/json', 'x-voting-token': session?.token || '' }, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new Error('Could not reach the local voting app. Check that it is running and try again.');
  }
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = result?.detail;
    const error = new Error(typeof detail === 'string' ? detail : 'The local app could not complete the request.');
    error.status = response.status;
    throw error;
  }
  if (result === null) throw new Error('The local app sent an unreadable response.');
  return result;
}
async function action(control, work) {
  control.disabled = true;
  try { await work(); } catch (error) { notice(error.message, true); }
  finally { control.disabled = false; }
}
async function connect() {
  if (session) return session;
  if (!sessionRequest) {
    sessionRequest = api('/api/session').then(current => {
      session = current;
      $('#identity').textContent = current.email;
      $('#demo').hidden = !current.demo;
      return current;
    }).finally(() => { sessionRequest = null; });
  }
  return sessionRequest;
}
async function refresh() {
  const generation = ++latestRefresh;
  const current = await connect();
  let next;
  try {
    next = await api('/api/elections');
  } catch (error) {
    if (error.status !== 403) throw error;
    // An app restart invalidates the local session token.
    if (session === current) session = null;
    await connect();
    next = await api('/api/elections');
  }
  if (generation !== latestRefresh) return;
  records = next;
  render();
  if (!agoraMounted) {
    mountAgora($('#agora'), api);
    agoraMounted = true;
  }
}
function draftChoice(record) {
  if (!choices.has(record.id) || choices.get(record.id).revision !== record.revision) choices.set(record.id, { revision: record.revision, score: 50, allocations: {} });
  return choices.get(record.id);
}
function renderResults(record, container) {
  if (!record.result) {
    const minimum = session?.minimum_votes ?? 3;
    const message = record.result_status === 'published'
      ? 'Voting is closed. Waiting for the published result to sync to this device.'
      : `Results withheld because fewer than ${minimum} valid ballots were received by closing time.`;
    container.append(element('p', message, 'status'));
    return;
  }
  if (record.definition.kind === 'rating') {
    container.append(element('span', `${record.result.average.toFixed(1)} / 100`, 'score'));
    const labels = element('div', undefined, 'labels'); labels.append(element('span', record.definition.lower_label), element('span', record.definition.upper_label)); container.append(labels);
    return;
  }
  container.append(budgetExplorer({tree:record.definition.budget,total:record.definition.total_budget,
    currency:record.definition.currency,api,readOnly:true,resultPercentages:record.result.percentages,
    resultAmounts:record.result_status === 'published' ? record.result.amounts : undefined}));
}
function download(value, filename) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const link = element('a'); link.href = url; link.download = filename; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function downloadBackup(record) {
  const backup = await api(`/api/elections/${record.id}/backup`);
  download(backup, `election-backup-${record.id}.json`);
  notice('Owner backup downloaded. Keep it offline: it contains the decryption key.');
}
async function refreshHealth() {
  try {
    const health = await api('/api/health');
    const sync = health.sync;
    $('#health').textContent = `This device sees ${sync.datasites} datasite${sync.datasites === 1 ? '' : 's'} and ${sync.elections} decision${sync.elections === 1 ? '' : 's'}`;
    $('#health').classList.remove('error');
  } catch (error) {
    $('#health').textContent = 'Local sync status unavailable';
    $('#health').classList.add('error');
  }
}
async function poll() {
  if (polling) return;
  polling = true;
  try {
    await refresh();
    await refreshHealth();
  } catch {
    $('#health').textContent = 'Could not refresh local decisions';
    $('#health').classList.add('error');
    if (!cards.size && !records.length) $('#summary').textContent = 'Waiting for the local voting app';
  } finally {
    polling = false;
  }
}

function ballotStatus(vote) {
  switch (vote?.status) {
    case 'queued': return 'Ballot queued. Waiting for SyftBox delivery and confirmation from the creator.';
    case 'delivery_failed': return 'Your ballot could not be queued. Submit it again to retry.';
    case 'received': return 'The creator received your ballot. It can be counted when voting closes.';
    case 'counted': return 'Your ballot was counted in the final result.';
    case 'not_counted': return vote.reason === 'below_threshold'
      ? 'The creator received your ballot. The result was withheld because too few valid ballots arrived.'
      : 'Your ballot was not included in the final count.';
    case 'superseded': return 'A newer ballot replaced this submission.';
    case 'rejected': {
      switch (vote.reason) {
        case 'closed': return 'Your ballot arrived after voting closed and was not counted.';
        case 'stale_revision': return 'Your ballot refers to an older definition. Refresh and vote on the current decision.';
        case 'missing_election': return 'The creator could not find this decision to accept your ballot.';
        case 'conflict': return 'The creator received a conflicting submission and did not accept this ballot.';
        case 'invalid_ballot': return 'The creator rejected the ballot because it was invalid.';
        default: return 'The creator rejected your ballot.';
      }
    }
    default: return '';
  }
}

function setText(target, text) {
  if (target.textContent !== text) target.textContent = text;
}

function setConfirmation(record) {
  const count = record.votes_counted;
  const minimum = session?.minimum_votes ?? 3;
  const warning = count < minimum ? ` Closing with fewer than ${minimum} valid ballots permanently withholds the result.` : '';
  setText($('#confirm-message'), `${count} valid ballot${count === 1 ? '' : 's'} received by this app.${warning}`);
}
function makeCard(record) {
  const d = record.definition;
  const card = element('article', undefined, d.kind === 'budget' ? 'card budget-card' : 'card');
  const heading = element('h2', d.question);
  heading.id = `decision-${record.id}`;
  heading.tabIndex = -1;
  card.setAttribute('aria-labelledby', heading.id);
  const meta = element('div', undefined, 'meta');
  meta.append(element('span', d.kind === 'rating' ? 'Rated voting' : 'Shared budget', 'badge'), element('span', record.status === 'open' ? '● Open' : 'Closed'));
  card.append(meta, heading);
  if (d.description) card.append(element('p', d.description, 'description'));
  card.append(element('p', `By ${record.creator}${record.is_owner ? ' · You' : ''}`, 'owner'));

  const section = element('div', undefined, 'vote-section');
  const count = element('p', undefined, 'status');
  const receipt = element('p', undefined, 'status');
  receipt.setAttribute('role', 'status');
  const view = {card, heading, count, receipt, record};
  section.append(count, receipt);
  if (record.status === 'closed') {
    view.results = element('div');
    section.append(view.results);
  } else {
    const choice = draftChoice(record);
    if (d.kind === 'rating') {
      const output = element('output', choice.score, 'score');
      const slider = element('input'); slider.type = 'range'; slider.min = '0'; slider.max = '100'; slider.step = '1'; slider.value = choice.score; slider.setAttribute('aria-label', `Your rating: ${d.question}`);
      slider.addEventListener('input', () => { choice.score = Number(slider.value); output.textContent = slider.value; });
      const labels = element('div', undefined, 'labels'); labels.append(element('span', d.lower_label), element('span', d.upper_label)); section.append(output, slider, labels);
    } else {
      section.append(element('p', `${d.total_budget.toLocaleString()} ${d.currency} to allocate`, 'status'));
      section.append(budgetExplorer({tree:d.budget,total:d.total_budget,currency:d.currency,values:choice.allocations,api}));
    }
    view.submit = button('Submit encrypted ballot', control => action(control, async () => {
      // Wait for the last slider calculation before encrypting this allocation.
      await section.querySelector('.budget-explorer')?.flush();
      try {
        const vote = await api(`/api/elections/${record.id}/vote`, 'POST', d.kind === 'rating' ? { score: choice.score } : { allocations: choice.allocations });
        paintCard(view, {...view.record, my_vote: vote, has_voted: true});
        notice('');
      } finally {
        // The app may have saved the local ballot even if its delivery failed.
        await refresh().catch(() => {});
      }
    }), 'primary');
    section.append(view.submit);
  }
  card.append(section);

  const actions = element('div', undefined, 'card-actions');
  if (record.is_owner && record.status === 'open') {
    view.edit = button('Edit decision', () => openEditor(view.record));
    actions.append(view.edit, button('Close voting', () => {
      closing = record.id;
      setConfirmation(view.record);
      $('#confirm').showModal();
    }));
  }
  if (record.is_owner) actions.append(button('Backup owner key', control => action(control, () => downloadBackup(record))));
  actions.append(button('Export JSON', control => action(control, async () => {
    const publicRecord = await api(`/api/elections/${record.id}/public`);
    download(publicRecord, `decision-${record.id}.json`);
  })));
  card.append(actions);
  return view;
}

function paintCard(view, record) {
  view.record = record;
  const count = record.votes_counted;
  const open = record.status === 'open';
  const showCount = record.is_owner || Boolean(record.result);
  view.count.hidden = !showCount;
  if (showCount) setText(view.count, `${count} valid ballot${count === 1 ? '' : 's'} ${open ? 'received' : 'at closing time'}`);
  const voteStatus = ballotStatus(record.my_vote);
  view.receipt.hidden = !voteStatus;
  setText(view.receipt, voteStatus);
  view.receipt.classList.toggle('error', ['rejected', 'delivery_failed'].includes(record.my_vote?.status));
  if (view.submit) setText(view.submit, record.has_voted ? 'Replace my ballot' : 'Submit encrypted ballot');
  if (view.edit) view.edit.hidden = count > 0;
  if (open && record.id === closing && $('#confirm').open) setConfirmation(record);
  if (view.results) {
    const resultKey = JSON.stringify([record.result_status, record.result]);
    if (view.resultKey !== resultKey) {
      view.results.querySelector('.budget-explorer')?.dispose();
      view.results.replaceChildren();
      renderResults(record, view.results);
      view.resultKey = resultKey;
    }
  }
}

function disposeCard(view) {
  view.card.querySelector('.budget-explorer')?.dispose();
}

function render() {
  setText($('#summary'), `${records.length} decision${records.length === 1 ? '' : 's'} · ${records.filter(r => r.status === 'open').length} open`);
  const container = $('#elections');
  const shown = records.filter(r => filter === 'all' || r.definition.kind === filter);
  const shownIds = new Set(shown.map(record => record.id));
  for (const [id, view] of cards) {
    if (shownIds.has(id)) continue;
    disposeCard(view);
    view.card.remove();
    cards.delete(id);
  }
  const empty = container.querySelector('.empty');
  if (!shown.length) {
    if (!empty) {
      const placeholder = element('div', undefined, 'empty');
      placeholder.append(element('h2', 'No decisions to show'), element('p', 'Create a decision or check again after your community’s datasites sync.'));
      container.append(placeholder);
    }
    return;
  }
  empty?.remove();
  let previous;
  for (const record of shown) {
    let view = cards.get(record.id);
    const old = view?.record;
    // Receipts, counts and result delivery update in place. Rebuild a card only
    // when its definition, voting controls or owner controls have changed.
    if (!old || old.revision !== record.revision || old.status !== record.status || old.is_owner !== record.is_owner) {
      const replacement = makeCard(record);
      if (view) {
        const focused = view.card.contains(document.activeElement);
        disposeCard(view);
        view.card.replaceWith(replacement.card);
        if (focused) replacement.heading.focus({preventScroll: true});
      }
      cards.set(record.id, replacement);
      view = replacement;
    }
    paintCard(view, record);
    const position = previous ? previous.nextElementSibling : container.firstElementChild;
    if (position !== view.card) container.insertBefore(view.card, position);
    previous = view.card;
  }
}
function renderTree() {
  const container = $('#tree-editor'); container.replaceChildren();
  function walk(item, parent, depth, target) {
    const wrapper = element('div', undefined, 'tree-node'), row = element('div', undefined, 'tree-row');
    const input = element('input'); input.value = item.name; input.required = true; input.maxLength = 500; input.setAttribute('aria-label', depth ? 'Project name' : 'Budget name'); input.addEventListener('input', () => item.name = input.value);
    row.append(input);
    if (depth) {
      const color = element('input'); color.type = 'color'; color.value = item.color || '#527b64'; color.title = 'Project colour'; color.setAttribute('aria-label', 'Project colour'); color.addEventListener('input', () => item.color = color.value);
      row.append(color);
    }
    if (depth < 6) row.append(button('+ Subproject', () => { item.children.push(node()); renderTree(); }));
    if (parent) {
      const index = parent.children.indexOf(item);
      row.append(button('↑', () => { if (index > 0) { [parent.children[index - 1], parent.children[index]] = [parent.children[index], parent.children[index - 1]]; renderTree(); } }),
        button('↓', () => { if (index < parent.children.length - 1) { [parent.children[index + 1], parent.children[index]] = [parent.children[index], parent.children[index + 1]]; renderTree(); } }),
        button('Remove', () => { parent.children = parent.children.filter(c => c !== item); renderTree(); }));
    }
    wrapper.append(row); item.children.forEach(child => walk(child, item, depth + 1, wrapper)); target.append(wrapper);
  }
  walk(tree, null, 0, container);
}
function toggleKind() {
  const budget = $('#draft-form').elements.kind.value === 'budget';
  $('#rating-fields').hidden = budget; $('#budget-fields').hidden = !budget;
  $('#rating-fields').querySelectorAll('input').forEach(input => input.required = !budget);
  $('#tree-editor').querySelectorAll('input').forEach(input => input.required = budget);
}
function openEditor(record = null) {
  suggestedAllocations = null;
  editing = record?.id || null; const form = $('#draft-form'); form.reset();
  if (record) for (const [key, value] of Object.entries(record.definition)) if (form.elements[key]) form.elements[key].value = value;
  tree = record?.definition.budget ? structuredClone(record.definition.budget) : node('Community budget');
  if (!tree.children.length) tree.children.push(node('First project'), node('Second project'));
  $('#editor-title').textContent = editing ? 'Edit decision' : 'New decision'; $('#save').textContent = editing ? 'Save changes' : 'Create decision';
  $('#form-error').textContent = ''; renderTree(); toggleKind(); $('#editor').showModal();
}
$('#new').onclick = () => openEditor();
$('#cancel').onclick = () => $('#editor').close();
$('#draft-form').elements.kind.onchange = toggleKind;
$('#refresh').onclick = event => action(event.currentTarget, async () => {
  await refresh();
  await refreshHealth();
  notice('Updated from the files available on this device.');
});
$('#help').onclick = () => $('#help-dialog').showModal();
$('#about').onclick = () => $('#about-dialog').showModal();
document.querySelectorAll('[data-dialog-close]').forEach(control => control.onclick = () => control.closest('dialog').close());
document.querySelectorAll('[data-filter]').forEach(control => control.onclick = () => {
  filter = control.dataset.filter; document.querySelectorAll('[data-filter]').forEach(b => b.setAttribute('aria-pressed', String(b === control))); render();
});
$('#draft-form').onsubmit = async event => {
  event.preventDefault(); const control = $('#save'); control.disabled = true; control.textContent = editing ? 'Saving…' : 'Creating encryption keys…'; $('#form-error').textContent = '';
  try {
    const values = Object.fromEntries(new FormData(event.target)); values.total_budget = Number(values.total_budget); values.budget = values.kind === 'budget' ? tree : null;
    const saved = await api(editing ? `/api/elections/${editing}` : '/api/elections', editing ? 'PUT' : 'POST', values);
    if(suggestedAllocations && values.kind==='budget') {
      const ids=[]; const visit=n=>n.children.forEach(c=>{ids.push(c.id);visit(c);});visit(tree);
      if(ids.length===Object.keys(suggestedAllocations).length && ids.every(id=>id in suggestedAllocations))
        choices.set(saved.id,{revision:saved.revision,score:50,allocations:{...suggestedAllocations}});
    }
    $('#editor').close(); notice(editing ? 'Changes saved.' : 'Decision created. Invite your community to participate.'); await refresh();
  } catch (error) { $('#form-error').textContent = error.message; }
  finally { control.disabled = false; control.textContent = editing ? 'Save changes' : 'Create decision'; }
};
$('#confirm-cancel').onclick = () => $('#confirm').close();
$('#confirm-close').onclick = event => action(event.currentTarget, async () => {
  const result = await api(`/api/elections/${closing}/close`, 'POST');
  $('#confirm').close();
  notice(result.result ? 'Voting closed. The published result is final.' : 'Voting closed. The result was withheld.');
  await refresh();
});
$('#confirm').addEventListener('close', () => { closing = null; });
$('#import-budget').onclick = () => $('#budget-file').click();
$('#import-decision').onclick = () => $('#budget-file').click();
$('#budget-file').onchange = async event => {
  try {
    const file = event.target.files[0]; if (!file) return;
    if (file.size > 100000) throw new Error('Choose a budget file smaller than 100 KB.');
    const data = JSON.parse(await file.text());
    const preview = await api('/api/import/preview', 'POST', data);
    if ($('#editor').open) $('#editor').close();
    openEditor({ definition: preview.definition });
    suggestedAllocations = preview.suggested_allocations;
    $('#form-error').textContent = preview.warnings.join(' ');
  } catch (error) { if ($('#editor').open) $('#form-error').textContent = error.message; else notice(error.message, true); }
  finally { event.target.value = ''; }
};
$('#restore-backup').onclick = () => $('#backup-file').click();
$('#backup-file').onchange = async event => {
  try {
    const file = event.target.files[0]; if (!file) return;
    if (file.size > 200000) throw new Error('Choose an owner backup smaller than 200 KB.');
    const result = await api('/api/restore', 'POST', JSON.parse(await file.text()));
    notice(`Restored ${result.id}. Its public definition is available after sync.`); await refresh(); await refreshHealth();
  } catch (error) { notice(error.message, true); }
  finally { event.target.value = ''; }
};
document.addEventListener('agora-proposal',event=>{openEditor({definition:event.detail.draft});suggestedAllocations=event.detail.allocations;$('#form-error').textContent=event.detail.message;});
void poll();
setInterval(poll, 2500);
