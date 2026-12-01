import {TOTAL_POINTS, parsePercent, percentText, previewAmounts, sectorPath} from './hierarchy-format.js';
import {el, button, link, term, budgetHash, moneyFor, formatDate} from './hierarchy-dom.js';
import {wireLabReview} from './hierarchy-lab-vote.js';

const SVG = 'http://www.w3.org/2000/svg';
const COLORS = ['#24745b', '#d48935', '#526bb0', '#9e5474', '#78933b', '#288094'];
const fullCircle = Math.PI * 2;
const optionsPerPage = 24;
const noMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function svgNode(tag, attrs) {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

function expandSlice(path, section, child) {
  const open = () => { location.hash = budgetHash(section, child); };
  if (noMotion() || !path.isConnected) return open();
  const from = Number(path.dataset.start);
  const initialAngle = Number(path.dataset.angle);
  const hash = location.hash;
  const began = performance.now();
  path.closest('svg').append(path);
  function frame(now) {
    if (location.hash !== hash || !path.isConnected) return;
    const progress = Math.min(1, (now - began) / 220);
    const eased = 1 - ((1 - progress) ** 3);
    path.setAttribute('d', sectorPath(from, initialAngle + eased * (fullCircle - initialAngle)));
    if (progress === 1) open();
    else requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

function optionPager(count, t, paint, {initialOffset = 0, onChange, focusPrefix} = {}) {
  const controls = el('div', null, 'actions option-pages');
  const info = el('p', null, 'subtle');
  info.tabIndex = -1;
  let offset = Math.max(0, Math.min(initialOffset, Math.max(0, Math.ceil(count / optionsPerPage) - 1) * optionsPerPage));
  const goToIndex = (index, {focusInfo = true} = {}) => {
    const last = Math.max(0, Math.ceil(count / optionsPerPage) - 1) * optionsPerPage;
    offset = Math.max(0, Math.min(Math.floor(index / optionsPerPage) * optionsPerPage, last));
    onChange?.(offset);
    update();
    paint();
    if (focusInfo) info.focus();
  };
  const previous = button(t('previous'), () => goToIndex(offset - optionsPerPage));
  const next = button(t('next'), () => goToIndex(offset + optionsPerPage));
  if (focusPrefix) {
    previous.dataset.focusKey = `${focusPrefix}-previous`;
    info.dataset.focusKey = `${focusPrefix}-info`;
    next.dataset.focusKey = `${focusPrefix}-next`;
  }
  controls.append(previous, info, next);
  controls.hidden = count <= optionsPerPage;
  function update() {
    previous.disabled = offset === 0;
    next.disabled = offset + optionsPerPage >= count;
    info.textContent = t('optionPage', {first: offset + 1, last: Math.min(offset + optionsPerPage, count), count});
  }
  update();
  return {controls, goToIndex, get offset() { return offset; }};
}

function chartOptions(options, offset, section, t) {
  const chart = svgNode('svg', {viewBox: '0 0 240 240', class: 'chart', role: 'group', 'aria-label': t('chart')});
  chart.append(svgNode('circle', {cx: 120, cy: 120, r: 109, class: 'chart-bg'}));
  const paths = options.map((option, index) => {
    const path = svgNode('path', {fill: COLORS[(offset + index) % COLORS.length], stroke: '#fff', 'stroke-width': '1.5'});
    if (option.child_id) {
      path.setAttribute('role', 'link');
      path.addEventListener('click', () => expandSlice(path, section, option.child_id));
      path.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          expandSlice(path, section, option.child_id);
        }
      });
    } else {
      path.setAttribute('aria-hidden', 'true');
    }
    chart.append(path);
    return path;
  });
  return {chart, paths};
}

function reviewBudget(detail, options, points, amounts, ctx) {
  const {t, locale, labVote} = ctx;
  const summary = el('div');
  summary.append(el('p', detail.title), el('p', t('reviewIntro')));
  const list = el('ul', null, 'review-list');
  const pager = optionPager(options.length, t, paint);
  function paint() {
    const offset = pager.offset;
    list.replaceChildren(...options.slice(offset, offset + optionsPerPage).map((option, index) => {
      const entry = el('li');
      const percent = percentText(points[offset + index], locale);
      const amount = moneyFor(detail, amounts.get(option.id), locale);
      entry.append(el('strong', option.label), el('span', `${percent} · ${amount}`));
      return entry;
    }));
  }
  paint();
  summary.append(list, pager.controls, el('p', t(labVote ? 'labReview' : 'reviewWarning'), 'notice'));
  if (labVote?.deferSubmit) summary.append(el('p', t('labOfflineWarning'), 'notice'));
  if (detail.my_receipt) summary.append(el('p', t('replaceWarning')));
  const dialog = document.getElementById('review-dialog');
  const content = document.getElementById('review-content');
  content.replaceChildren(summary);
  if (labVote) wireLabReview({dialog, points, vote: labVote, t});
  dialog.addEventListener('close', () => { content.replaceChildren(); }, {once: true});
  dialog.showModal();
}

function breakdown(detail, ctx) {
  const {t, locale, section, preview, draftsEnabled} = ctx;
  const options = detail.options ?? [];
  const resolved = detail.status === 'published';
  const canPreview = detail.status === 'open' && detail.eligible !== false;
  const panel = el('section', null, 'panel budget-panel');
  panel.append(el('h3', t(resolved ? 'result' : 'allocation')));
  if (resolved && detail.result_verified === true) panel.append(el('p', t('resultVerified'), 'badge'));
  const explanation = resolved ? 'resultIntro' : detail.status === 'withheld' ? 'withheld'
    : canPreview ? 'allocating' : 'noBreakdown';
  panel.append(el('p', t(explanation), 'subtle'));
  if (!options.length) return panel;

  const chartFrame = el('div', null, 'chart-frame');
  const body = el('div', null, 'budget-body');
  const list = el('ul', null, 'option-list');
  const facets = el('div');
  const pager = optionPager(options.length, t, renderPage, {
    initialOffset: ctx.optionOffset,
    onChange: ctx.onOptionOffsetChange,
    focusPrefix: 'options',
  });
  facets.append(list, pager.controls);
  body.append(chartFrame, facets);
  panel.append(body);
  const toolbar = el('div', null, 'actions allocator-toolbar');
  const total = el('strong');
  const status = el('p', null, 'subtle');
  status.id = 'allocation-status';
  status.setAttribute('role', 'status');
  const invalidHint = el('p', t('invalidPercentage'), 'visually-hidden');
  invalidHint.id = 'allocation-invalid-hint';
  let points = [];
  let amounts;
  let paths = [];
  let rows = [];
  const review = button(t('review'), () => reviewBudget(detail, options, points, amounts, ctx), 'primary');
  review.dataset.focusKey = 'review-allocation';
  const fixInvalid = button('', () => {
    const index = points.findIndex(point => point === null);
    if (index < 0) return;
    pager.goToIndex(index, {focusInfo: false});
    rows.find(row => row.option.id === options[index].id)?.input?.focus();
  });
  fixInvalid.dataset.focusKey = 'fix-allocation-invalid';
  fixInvalid.hidden = true;
  toolbar.append(total, review);

  function makeRow(option, index) {
    const row = el('li', null, 'option');
    const details = el('div');
    const title = el('strong', option.label, 'option-label');
    const swatch = el('span', null, 'swatch');
    swatch.style.backgroundColor = COLORS[index % COLORS.length];
    swatch.setAttribute('aria-hidden', 'true');
    const heading = el('p');
    heading.append(swatch, title);
    const numbers = el('p', null, 'meta');
    const state = option.kind === 'final' ? 'finalDestination' : 'reserved';
    details.append(heading, numbers);
    if (option.description) details.append(el('p', option.description, 'description'));
    if (option.child_status) details.append(el('p', t(`election_${option.child_status}`), 'subtle'));
    else details.append(el('p', t(state), 'subtle'));

    const actions = el('div', null, 'actions option-actions');
    let input;
    let amount;
    if (canPreview) {
      const label = el('label', null, 'entry');
      const labelText = el('span', t('percentInput', {name: option.label}), 'visually-hidden');
      input = el('input');
      input.type = 'text';
      input.inputMode = 'decimal';
      input.maxLength = 6;
      input.autocomplete = 'off';
      input.value = preview.get(option.id) ?? '';
      input.dataset.focusKey = `allocation-${option.id}`;
      input.addEventListener('input', () => {
        preview.set(option.id, input.value);
        paint();
      });
      const unit = el('span', '%');
      unit.setAttribute('aria-hidden', 'true');
      label.append(labelText, input, unit);
      actions.append(label);
      amount = el('span');
      amount.setAttribute('aria-label', t('allocationPreview'));
      numbers.append(amount);
    }
    if (option.child_id) {
      const action = link(t('openChild'), budgetHash(section, option.child_id));
      action.setAttribute('aria-label', `${t('openChild')}: ${option.label}`);
      action.dataset.focusKey = `child-${option.id}`;
      actions.append(action);
    } else if (resolved && draftsEnabled && option.can_create_child) {
      const action = link(t('createChild'), `#organize/${encodeURIComponent(detail.id)}/${encodeURIComponent(option.id)}`);
      action.dataset.focusKey = `create-child-${option.id}`;
      actions.append(action);
    }
    row.append(details, actions);
    return {row, option, input, preview: amount, numbers};
  }

  function renderPage() {
    const offset = pager.offset;
    const current = options.slice(offset, offset + optionsPerPage);
    const chartPage = chartOptions(current, offset, section, t);
    paths = chartPage.paths;
    chartFrame.replaceChildren(chartPage.chart);
    if (options.length > optionsPerPage) chartFrame.append(el('p', t('chartPage'), 'subtle'));
    rows = current.map((option, index) => makeRow(option, index + offset));
    list.replaceChildren(...rows.map(row => row.row));
    paint();
  }

  function paint() {
    points = options.map(option =>
      canPreview ? parsePercent(preview.get(option.id) ?? '') : resolved ? (option.basis_points ?? 0) : 0);
    const sum = points.reduce((a, b) => a + (b ?? 0), 0);
    const invalid = points.includes(null);
    const showPreview = canPreview && !invalid && sum <= TOTAL_POINTS;
    amounts = showPreview
      ? previewAmounts(detail.amount_minor, options.map((option, index) => [option.id, points[index]]))
      : null;
    const offset = pager.offset;
    const previousShare = points.slice(0, offset).reduce((acc, point) => acc + (point ?? 0), 0) / TOTAL_POINTS;
    let start = -Math.PI / 2 + previousShare * fullCircle;
    rows.forEach(({option, input, preview: output, numbers}, index) => {
      const path = paths[index];
      const value = points[index + offset] ?? 0;
      const angle = value / TOTAL_POINTS * fullCircle;
      const percent = percentText(value, locale);
      path.setAttribute('d', invalid || sum > TOTAL_POINTS ? '' : sectorPath(start, angle));
      path.dataset.start = start;
      path.dataset.angle = angle;
      if (option.child_id) {
        const visible = value > 0 && !invalid && sum <= TOTAL_POINTS;
        path.setAttribute('tabindex', visible ? '0' : '-1');
        path.setAttribute('aria-hidden', String(!visible));
        path.setAttribute('aria-label', t('chartLink', {name: option.label, percentage: percent}));
        path.dataset.focusKey = `slice-${option.id}`;
      }
      if (input) {
        input.setAttribute('aria-invalid', String(points[index + offset] === null));
        if (points[index + offset] === null) input.setAttribute('aria-describedby', invalidHint.id);
        else input.removeAttribute('aria-describedby');
        output.textContent = amounts ? moneyFor(detail, amounts.get(option.id), locale) : '—';
      } else if (resolved) {
        numbers.textContent = `${percent} · ${moneyFor(detail, option.minor_amount, locale)}`;
      }
      start += angle;
    });
    chartFrame.hidden = !resolved && !canPreview;
    if (!canPreview) return;
    review.disabled = Boolean(ctx.pendingLabVote) || invalid || sum !== TOTAL_POINTS;
    total.textContent = t('allocated', {percent: percentText(sum, locale)});
    if (invalid) {
      const index = points.findIndex(point => point === null);
      const name = options[index].label;
      const page = new Intl.NumberFormat(locale).format(Math.floor(index / optionsPerPage) + 1);
      status.textContent = t('invalidPercentageWhere', {name, page});
      fixInvalid.textContent = t('fixInvalidPercentage', {name});
      fixInvalid.hidden = false;
    } else if (sum === TOTAL_POINTS) {
      fixInvalid.hidden = true;
      status.textContent = t('readyToReview');
    } else {
      fixInvalid.hidden = true;
      status.textContent = t(sum > TOTAL_POINTS ? 'overAllocated' : 'stillAvailable', {
        percent: percentText(Math.abs(sum - TOTAL_POINTS), locale),
      });
    }
  }
  if (canPreview) panel.append(toolbar, status, fixInvalid, invalidHint);
  renderPage();
  return panel;
}

function publishControls(t, publishLab) {
  const panel = el('section', null, 'panel');
  const title = el('h3', t('publishLabDraft'));
  title.id = 'publish-lab-title';
  panel.setAttribute('aria-labelledby', title.id);
  panel.hidden = true;
  const open = button(t('publishLabDraft'), () => {
    panel.hidden = false;
    open.setAttribute('aria-expanded', 'true');
    cancel.focus();
  });
  open.dataset.focusKey = 'publish-lab';
  open.id = 'publish-lab-open';
  panel.id = 'publish-lab-confirmation';
  open.setAttribute('aria-controls', panel.id);
  open.setAttribute('aria-expanded', 'false');
  const feedback = el('p', '', 'subtle');
  feedback.setAttribute('role', 'status');
  const cancel = button(t('cancel'), () => {
    panel.hidden = true;
    open.setAttribute('aria-expanded', 'false');
    feedback.textContent = '';
    open.focus();
  });
  cancel.dataset.focusKey = 'publish-lab-cancel';
  const confirm = button(t('publishLabConfirm'), async () => {
    confirm.disabled = true;
    cancel.disabled = true;
    open.disabled = true;
    feedback.textContent = t('publishLabWorking');
    try {
      await publishLab();
    } catch (error) {
      const key = error.status === 409 || error.status === 428 ? 'publishLabConflict'
        : error.status === 403 || error.status === 404 ? 'publishLabUnavailable' : 'publishLabUnconfirmed';
      feedback.textContent = t(key);
    } finally {
      confirm.disabled = false;
      cancel.disabled = false;
      open.disabled = false;
      if (panel.isConnected) confirm.focus();
    }
  }, 'primary');
  confirm.dataset.focusKey = 'publish-lab-confirm';
  const actions = el('div', null, 'actions');
  actions.append(cancel, confirm);
  panel.append(title, el('p', t('publishLabDescription')), actions, feedback);
  return {open, panel};
}

export function renderDetail(detail, ctx) {
  const {t, locale, section} = ctx;
  const parts = document.createDocumentFragment();
  const actions = el('div', null, 'actions');
  const back = link(t(section === 'mine' ? 'backMine' : 'backExplore'), `#${section}`);
  back.dataset.focusKey = 'detail-back';
  actions.append(back);
  if (detail.parent_id) {
    const up = link(t('oneLevelUp'), budgetHash(section, detail.parent_id));
    up.dataset.focusKey = 'detail-up';
    actions.append(up);
  }
  if (detail.can_edit) {
    const edit = link(t('editDraft'), `#organize/${encodeURIComponent(detail.id)}/edit`);
    edit.dataset.focusKey = 'detail-edit';
    actions.append(edit);
  }
  parts.append(actions);
  if (ctx.publishLab) {
    const {open, panel} = publishControls(t, ctx.publishLab);
    actions.append(open);
    parts.append(panel);
  }
  if (ctx.networkScopeUnavailable) parts.append(el('p', t('networkScopeUnavailable'), 'notice'));
  if (!ctx.organizerLabMonitor && ['local_pending', 'witness_observed'].includes(detail.publication_status)) {
    const key = detail.publication_status === 'local_pending' ? 'publishLabLocalPending' : 'publishLabWitnessObserved';
    const pending = el('p', t(key), 'notice');
    pending.id = 'publish-lab-local-status';
    parts.append(pending);
  }

  const crumbs = el('nav', null, 'crumbs');
  crumbs.setAttribute('aria-label', t('ancestry'));
  const trail = el('ol');
  for (const ancestor of detail.ancestors ?? []) {
    const step = el('li');
    const action = link(ancestor.title, budgetHash(section, ancestor.id));
    action.dataset.focusKey = `ancestor-${ancestor.id}`;
    step.append(action);
    trail.append(step);
  }
  const current = el('li', detail.title);
  current.setAttribute('aria-current', 'location');
  trail.append(current);
  crumbs.append(trail);
  parts.append(crumbs);

  const introduction = el('article', null, 'panel');
  const head = el('div', null, 'detail-top');
  const titles = el('div');
  const title = el('h2', detail.title);
  title.lang = detail.locale ?? locale;
  title.id = 'detail-title';
  title.tabIndex = -1;
  titles.append(title, el('p', t(`election_${detail.status}`), 'badge'));
  const amount = el('div');
  amount.append(el('p', t('parentAmount'), 'subtle'), el('p', moneyFor(detail, detail.amount_minor, locale), 'money detail-amount'));
  head.append(titles, amount);
  const description = el('p', detail.context || detail.summary, 'description');
  description.lang = detail.locale ?? locale;
  introduction.append(head, description);
  const facts = el('dl', null, 'facts');
  facts.append(
    term(t('organizerLabel'), detail.organizer),
    term(t('eligibility'), detail.eligibility || t(detail.visibility === 'invite' ? 'eligibility_invite' : 'eligibility_public')),
    term(t('opensAt'), formatDate(detail.opens_at, locale) || t('unbounded')),
    term(t('closesAt'), formatDate(detail.closes_at, locale) || t('unbounded')),
    term(t('minimum'), t('voters', {number: detail.minimum_voters ?? '—'})),
  );
  if (detail.parent_id) {
    facts.append(term(t('parentBudget'), detail.ancestors?.at(-1)?.title || '—'));
  }
  introduction.append(facts);
  parts.append(introduction);
  if (ctx.organizerLabMonitor) {
    const monitor = el('section', null, 'panel');
    const heading = el('h3', t('organizerLabMonitor'));
    heading.id = 'organizer-lab-monitor-title';
    monitor.id = 'organizer-lab-monitor';
    monitor.setAttribute('aria-labelledby', heading.id);
    const publication = detail.publication_status === 'local_pending' ? 'publishLabLocalPending'
      : detail.publication_status === 'witness_observed' ? 'publishLabWitnessObserved' : 'organizerLabPublicationUnknown';
    const outcome = detail.status === 'withheld' ? 'organizerLabWithheld'
      : detail.status === 'published' && detail.result_verified === true ? 'organizerLabResultVerified'
      : detail.status === 'published' ? 'organizerLabResultUnknown'
      : ['scheduled', 'open', 'closing', 'closed'].includes(detail.status) ? 'organizerLabResultPending'
      : 'organizerLabResultUnknown';
    monitor.append(heading, el('p', t('organizerLabLocalNotice')), el('p', t(publication)),
      el('p', t(outcome)), el('p', t('organizerLabUnavailable'), 'notice'));
    parts.append(monitor);
  }
  parts.append(breakdown(detail, ctx));

  const receipt = el('section', null, 'panel receipt');
  const receiptTitle = el('h3', t('receipt'));
  receiptTitle.id = 'my-receipt-title';
  receiptTitle.tabIndex = -1;
  receipt.append(receiptTitle);
  if (ctx.voteStorageIssue) receipt.append(el('p', t(ctx.voteStorageIssue), 'notice'));
  if (detail.my_receipt) {
    const status = detail.my_receipt.status ?? detail.my_status;
    receipt.append(el('p', t(`vote_${status}`), 'badge'));
    if (ctx.receiptProvenance) receipt.append(el('p', t(ctx.receiptProvenance === 'browser'
      ? 'receiptBrowserMatched' : 'receiptLocalOnly'), 'subtle'));
    const note = t(`voteNote_${status}`);
    const reason = t(`voteReason_${detail.my_receipt.reason}`);
    if (note) receipt.append(el('p', note, 'subtle'));
    if (reason) receipt.append(el('p', reason, 'subtle'));
    if (detail.my_current_receipt && detail.my_current_receipt.request_id !== detail.my_receipt.request_id) {
      const previousStatus = t(`vote_${detail.my_current_receipt.status}`);
      receipt.append(el('p', t('previousConfirmedVote', {status: previousStatus}), 'subtle'));
      if (ctx.receiptProvenance) receipt.append(el('p', t('receiptLocalOnly'), 'subtle'));
    }
    const date = formatDate(detail.my_receipt.updated_at ?? detail.my_receipt.received_at, locale);
    if (date) receipt.append(el('p', t('receiptUpdated', {date}), 'subtle'));
    if (ctx.refreshReceipt) {
      const feedback = el('p', '', 'subtle');
      feedback.setAttribute('role', 'status');
      const refresh = button(t('checkReceipt'), async () => {
        refresh.disabled = true;
        feedback.textContent = t('checkingReceipt');
        try {
          await ctx.refreshReceipt(detail.my_receipt);
          feedback.textContent = '';
        } catch {
          feedback.textContent = t('receiptCheckError');
        } finally {
          refresh.disabled = false;
        }
      });
      refresh.dataset.focusKey = 'refresh-receipt';
      receipt.append(refresh, feedback);
    }
  } else if (!ctx.pendingLabVote && !ctx.voteStorageIssue) {
    receipt.append(el('p', t('noReceipt'), 'subtle'));
  }
  if (ctx.pendingLabVote) {
    const pending = ctx.pendingLabVote;
    const actions = el('div', null, 'actions');
    const feedback = el('p', '', 'subtle');
    feedback.setAttribute('role', 'status');
    const operationState = pending.operation;
    const updateOperation = () => {
      actions.querySelectorAll('button').forEach(item => { item.disabled = operationState.busy; });
      feedback.textContent = operationState.message ? t(operationState.message) : '';
    };
    operationState.update = updateOperation;
    const operate = (operation, working, failed) => async () => {
      if (operationState.busy) return;
      operationState.busy = true;
      operationState.message = working;
      operationState.update();
      try {
        await operation();
        operationState.message = null;
      } catch (error) {
        const key = error.code === 'legacy' ? 'legacyVoteBlocked' : error.code === 'storage' ? 'pendingStorageError'
          : error.code === 'ineligible' ? 'labIneligible' : failed;
        operationState.message = key;
      } finally {
        operationState.busy = false;
        operationState.update();
      }
    };
    if (pending.canRetry) {
      const retry = button(t('retryLabVote'), operate(pending.retry, 'queueLabVote', 'retryLabError'), 'primary');
      retry.dataset.focusKey = 'pending-retry';
      actions.append(retry);
    }
    const check = button(t('checkPendingReceipt'), operate(pending.check, 'checkingReceipt', 'pendingReceiptUnconfirmed'));
    check.dataset.focusKey = 'pending-check';
    actions.append(check);
    updateOperation();
    receipt.append(el('p', t('pendingLabVote'), 'notice'), actions, feedback);
  }
  parts.append(receipt);
  return parts;
}
