import {CURRENCY_DIGITS, parseDecimal} from './hierarchy-format.js';
import {el, button, link, moneyFor} from './hierarchy-dom.js';

let labelCount = 0;

function labelled(labelText, control) {
  const field = el('label');
  const text = el('span', labelText);
  text.id = `draft-label-${++labelCount}`;
  control.setAttribute('aria-labelledby', text.id);
  field.append(text, control);
  return field;
}

function field(name, required = true, maxLength = 160, type = 'text') {
  const input = el('input');
  input.name = name;
  input.type = type;
  input.required = required;
  if (type === 'text') input.maxLength = maxLength;
  return input;
}

function select(name, options, value) {
  const input = el('select');
  input.name = name;
  for (const [option, text] of options) {
    const item = el('option', text);
    item.value = option;
    input.append(item);
  }
  input.value = value;
  return input;
}

function stage(title) {
  const section = el('fieldset');
  section.append(el('legend', title));
  return section;
}

function localDatetime(value) {
  if (!value) return '';
  const timestamp = new Date(value);
  if (Number.isNaN(timestamp.getTime())) return '';
  return new Date(timestamp.getTime() - timestamp.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
}

function inputMinor(value, digits) {
  const padded = value.padStart(digits + 1, '0');
  return digits ? `${padded.slice(0, -digits)}.${padded.slice(-digits)}` : padded;
}

export function draftEditor({t, locale, parent, parentOption, existing, save, restore, onChange = () => {}, currencies = CURRENCY_DIGITS}) {
  const form = el('form', null, 'organizer-form');
  const contextStage = stage(t('draftTitle'));
  const moneyStage = stage(t('budgetValue'));
  const optionsStage = stage(t('options'));
  const title = field('title', true, 200);
  title.value = existing?.title ?? '';
  const context = el('textarea');
  context.name = 'context';
  context.maxLength = 12000;
  context.rows = 4;
  context.value = existing?.context ?? '';
  const languageOptions = [['pt-BR', 'Português'], ['en', 'English']];
  const budgetLanguage = existing?.locale ?? parent?.locale ?? locale;
  if (!languageOptions.some(([id]) => id === budgetLanguage)) languageOptions.push([budgetLanguage, budgetLanguage]);
  const language = select('locale', languageOptions, budgetLanguage);
  const region = field('region', false, 120);
  const topic = field('topic', false, 100);
  region.value = existing?.region ?? parent?.region ?? '';
  topic.value = existing?.topic ?? parent?.topic ?? '';
  contextStage.append(
    labelled(t('draftTitle'), title), labelled(t('context'), context),
    labelled(t('budgetLanguage'), language), labelled(t('region'), region), labelled(t('topic'), topic),
  );

  const currencyCodes = new Set(Object.keys(currencies).sort());
  if (existing?.currency) currencyCodes.add(existing.currency);
  const currency = select('currency', [...currencyCodes].map(id => [id, id]), existing?.currency ?? (locale === 'en' ? 'USD' : 'BRL'));
  const digits = () => currencies[currency.value] ?? existing?.minor_digits ?? 2;
  const amount = field('amount', true, 25);
  amount.inputMode = 'decimal';
  if (existing) amount.value = inputMinor(existing.amount_minor, digits());
  const visibility = select('visibility', [['public', t('publicLabel')], ['invite', t('invite')]], existing?.visibility ?? 'public');
  const invitees = el('textarea');
  invitees.name = 'invitees';
  invitees.id = 'draft-invitees';
  invitees.rows = 3;
  invitees.autocomplete = 'off';
  invitees.spellcheck = false;
  invitees.value = existing?.invitees?.join('\n') ?? '';
  invitees.setAttribute('aria-describedby', 'draft-invite-help');
  const inviteHelp = el('p', t('inviteHelp'), 'subtle');
  inviteHelp.id = 'draft-invite-help';
  const inviteOnly = el('div');
  inviteOnly.append(labelled(t('invitees'), invitees), inviteHelp);
  const updateVisibility = () => { inviteOnly.hidden = visibility.value !== 'invite'; };
  visibility.addEventListener('change', updateVisibility);
  updateVisibility();
  const eligibility = field('eligibility_description', false, 1000);
  eligibility.value = existing?.eligibility ?? '';
  const minimum = field('minimum_voters', true, 0, 'number');
  minimum.min = 3;
  minimum.step = 1;
  minimum.value = existing?.minimum_voters ?? 3;
  if (parent) {
    moneyStage.append(
      el('p', t('childDraft', {name: parentOption.label})),
      el('p', moneyFor(parent, parentOption.minor_amount, locale), 'money'),
    );
  } else {
    moneyStage.append(
      labelled(t('currency'), currency), labelled(t('budgetValue'), amount),
      labelled(t('visibility'), visibility), inviteOnly, labelled(t('eligibility'), eligibility),
      labelled(t('minimumLabel'), minimum),
    );
  }
  const opens = field('opens_at', true, 0, 'datetime-local');
  const closes = field('closes_at', true, 0, 'datetime-local');
  opens.value = localDatetime(existing?.opens_at);
  closes.value = localDatetime(existing?.closes_at);
  opens.step = 1;
  closes.step = 1;
  moneyStage.append(labelled(t('opensAt'), opens), labelled(t('closesAt'), closes), el('p', t('localTime'), 'subtle'));

  const options = el('div', null, 'organizer-options');
  const rows = [];
  function updateLabels() {
    rows.forEach(({numberLabel, kindLabel, remove}, index) => {
      const number = index + 1;
      numberLabel.textContent = t('optionName', {number});
      kindLabel.textContent = t('optionKind', {number});
      remove.textContent = t('removeOption', {number});
      remove.disabled = rows.length <= 2;
    });
  }
  function addOption(focus, option) {
    const row = el('div', null, 'actions organizer-option');
    const name = field('option', true, 200);
    name.value = option?.label ?? '';
    const kind = select('kind', [['final', t('allocatesFinal')], ['subbudget', t('allocatesChild')]], option?.kind ?? 'final');
    const nameField = labelled('', name);
    const kindField = labelled('', kind);
    const remove = button('', () => {
      const index = rows.findIndex(item => item.row === row);
      rows.splice(index, 1);
      row.remove();
      updateLabels();
      notify();
      (rows[Math.min(index, rows.length - 1)]?.name ?? add).focus();
    });
    rows.push({row, name, kind, option, numberLabel: nameField.firstChild, kindLabel: kindField.firstChild, remove});
    row.append(nameField, kindField, remove);
    options.append(row);
    if (focus) {
      updateLabels();
      name.focus();
    }
  }
  const add = button(t('addOption'), () => { addOption(true); notify(); });
  optionsStage.append(options, add);
  if (existing) existing.options.forEach(option => addOption(false, option));
  else {
    addOption(false);
    addOption(false);
  }
  if (restore) {
    title.value = restore.title;
    context.value = restore.context;
    language.value = restore.language;
    region.value = restore.region;
    topic.value = restore.topic;
    currency.value = restore.currency;
    amount.value = restore.amount;
    visibility.value = restore.visibility;
    invitees.value = restore.invitees;
    eligibility.value = restore.eligibility;
    minimum.value = restore.minimum;
    opens.value = restore.opens;
    closes.value = restore.closes;
    updateVisibility();
    rows.length = 0;
    options.replaceChildren();
    for (const row of restore.options) {
      addOption(false, row.option);
      rows[rows.length - 1].name.value = row.name;
      rows[rows.length - 1].kind.value = row.kind;
    }
  }
  updateLabels();

  const error = el('p', null, 'message');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const submit = el('button', t('saveDraft'), 'primary');
  submit.type = 'submit';
  const actions = el('div', null, 'actions');
  actions.append(submit, link(t('backToDrafts'), '#organize'));
  form.append(contextStage, moneyStage, optionsStage, error, el('p', t('draftNotPublished'), 'notice'), actions);

  function notify() {
    onChange({title: title.value, context: context.value, language: language.value, region: region.value,
      topic: topic.value, currency: currency.value, amount: amount.value, visibility: visibility.value,
      invitees: invitees.value, eligibility: eligibility.value, minimum: minimum.value,
      opens: opens.value, closes: closes.value,
      options: rows.map(({name, kind, option}) => ({name: name.value, kind: kind.value, option: option ?? null}))});
  }
  form.addEventListener('input', notify);
  form.addEventListener('change', notify);

  function showError(text, control) {
    error.textContent = text;
    error.hidden = false;
    control?.focus();
  }
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const start = new Date(opens.value);
    const end = new Date(closes.value);
    if (!(start < end)) return showError(t('badDate'), closes);
    const value = parent ? null : parseDecimal(amount.value, digits());
    if (!parent && (value === null || value <= 0n || value.toString().length > 16)) return showError(t('badAmount'), amount);
    const payload = {
      title: title.value.trim(), context: context.value.trim(), locale: language.value,
      region: region.value.trim(), topic: topic.value.trim(), opens_at: start.toISOString(),
      closes_at: end.toISOString(),
      options: rows.map(({name, kind, option}) => ({
        label: name.value.trim(), kind: kind.value, ...(option ? {id: option.id, description: option.description ?? ''} : {}),
      })),
    };
    if (parent) {
      Object.assign(payload, {parent_id: parent.id, parent_option_id: parentOption.id});
    } else {
      Object.assign(payload, {currency: currency.value, amount_minor: value.toString(),
        visibility: visibility.value, minimum_voters: Number(minimum.value), eligibility_description: eligibility.value.trim()});
      if (visibility.value === 'invite') {
        payload.invitees = [...new Set(invitees.value.split(/[\n,]/).map(email => email.trim().toLowerCase()).filter(Boolean))];
      }
    }
    error.hidden = true;
    // Capture even autofilled controls that may not have emitted input events.
    notify();
    submit.disabled = true;
    try {
      await save(payload);
    } catch (failure) {
      showError(t(failure?.code === 'draft_attempt_unavailable' ? 'draftAttemptUnavailable' : 'saveFailed'));
    } finally {
      submit.disabled = false;
    }
  });
  return form;
}
