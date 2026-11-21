import { createAppSettingsCard } from './app-settings-card.js';
import { createAccessListCard } from './access-list-card.js';
import { draftFromActive } from 'theme-kit/core';
import { builtinThemes } from '../shared/appearance.mjs';
import { getAppearance, loadAppearance, subscribeAppearance } from './appearance.js';
import { PROVIDERS, effortLabel, joinModelValue, menuModels, providerLabels, splitModelValue } from '../shared/generation-models.mjs';
import { api } from './api.js';
import { durationLabel, localDateTime, menuModelLabel, modelLabel } from './settings-format.js';
import { escape } from './specimen-format.js';

// UI polling cadence bounds refresh feedback without changing provider freshness.
const REFRESH_INTERVAL_MS = 2000;
const REFRESH_LIMIT_MS = 30_000;
const modelsUrl = '/api/models';
const selectedModel = state => state.catalog?.providers.find(item => item.provider === state.draft.provider && item.available)
  ?.models.find(item => item.id === state.draft.model);
const option = (value, label, selected, disabled = false) => `<option value="${escape(value)}"${selected ? ' selected' : ''}${disabled ? ' disabled' : ''}>${escape(label)}</option>`;

// Keep the saved model reachable even when the menu limit is lowered.
const visibleModels = (state, provider) => menuModels(provider.models, state.selection?.provider === provider.provider ? state.selection.model : null, state.app.values.menuModelsPerProvider);

function chooseModel(state) {
  let model = selectedModel(state);
  const currentProvider = state.catalog?.providers.find(item => item.provider === state.draft.provider);
  if (!model || !visibleModels(state, currentProvider).includes(model)) {
    const provider = Object.values(PROVIDERS).map(id => state.catalog?.providers.find(item => item.provider === id))
      .find(item => item?.available && item.models.length);
    if (!provider) return;
    state.draft.provider = provider.provider;
    const visible = visibleModels(state, provider);
    model = visible.find(item => item.isDefault) ?? visible[0];
  }
  state.draft.model = model.id;
  state.draft.effort = model.efforts.includes(state.draft.effort) ? state.draft.effort : model.defaultEffort ?? model.efforts[0] ?? null;
}

// The group label is the route's exact sign-in label, shown even while that provider is unavailable.
const groupLabel = (state, id) => state.catalog.providers.find(item => item.provider === id)?.signInLabel ?? providerLabels[id];
const signInNotice = state => state.catalog?.signInNotice ?? '';

function modelGroups(state) {
  const selectedValue = joinModelValue(state.draft.provider, state.draft.model);
  return Object.values(PROVIDERS).map(id => {
    const provider = state.catalog.providers.find(item => item.provider === id);
    const models = provider?.available ? visibleModels(state, provider) : [];
    const options = models.length ? models.map(model => {
      const value = joinModelValue(id, model.id);
      return option(value, menuModelLabel(id, model), value === selectedValue);
    }).join('') : option('', provider?.reason || 'No models available', false, true);
    return `<optgroup label="${escape(groupLabel(state, id))}">${options}</optgroup>`;
  }).join('');
}

function generationCard(state) {
  const efforts = selectedModel(state)?.efforts ?? [];
  const hasModels = state.catalog.providers.some(provider => provider.available && provider.models.length);
  const busy = state.loading || state.refreshing || state.saving || state.app.saving;
  const reasons = (state.catalog?.providers ?? []).filter(item => !item.available)
    .map(item => `<p class="settings-note settings-reason">${escape(item.signInLabel ?? providerLabels[item.provider])}: ${escape(item.reason || 'Unavailable.')}</p>`).join('');
  return `<article class="card settings-card">
    <h2>Generation model</h2>
    <form id="settings-form" class="settings-form">
      <div class="settings-model-field"><div class="settings-label-row"><label for="settings-model">Model</label>${signInNotice(state) ? `<button type="button" id="settings-sign-in-info" class="info-hint" aria-label="About sign-in billing" aria-expanded="${state.noticeOpen ? 'true' : 'false'}" aria-controls="settings-sign-in-notice">i</button>` : ''}</div><select id="settings-model"${busy || !hasModels ? ' disabled' : ''}>
        ${modelGroups(state)}
      </select></div><p id="settings-sign-in-notice" class="settings-note" role="note"${state.noticeOpen ? '' : ' hidden'}>${escape(signInNotice(state))}</p><div id="settings-reasons">${reasons}</div>
      <label for="settings-effort"${efforts.length ? '' : ' hidden'}>Effort<select id="settings-effort"${busy || !efforts.length ? ' disabled' : ''}>
        ${efforts.map(effort => option(effort, effortLabel(effort), effort === state.draft.effort)).join('')}
      </select></label>
      <div class="settings-buttons"><button class="button primary" type="submit"${busy ? ' disabled' : ''}>${state.saving ? 'Saving…' : 'Save'}</button>
        <button id="settings-refresh" class="button secondary" type="button"${busy ? ' disabled' : ''}>${state.refreshing ? 'Refreshing…' : 'Refresh models'}</button></div>
    </form>
    <p class="settings-note">Applies to the next job. Portraits always use Codex image generation (${escape(groupLabel(state, PROVIDERS.CODEX))}).</p>
    <p class="settings-note">Current: ${escape(modelLabel(state.selection))}</p>
    ${state.selection?.updatedAt ? `<p class="settings-note">Updated ${escape(localDateTime(state.selection.updatedAt))}</p>` : ''}
    <p class="settings-note settings-save-status" role="status">${escape(state.saved)}</p>
  </article>`;
}

function table(heading, headers, rows) {
  return `<h3>${heading}</h3><div class="table-scroll"><table class="settings-table" aria-label="${heading}"><thead><tr>
    ${headers.map(header => `<th scope="col">${header}</th>`).join('')}</tr></thead><tbody>
    ${rows.map(row => `<tr>${row.map(cell => `<td>${escape(cell)}</td>`).join('')}</tr>`).join('')}
  </tbody></table></div>`;
}

function statsCard(stats, settings) {
  if (!stats) return '';
  const timing = stats.timing ?? {};
  return `<article class="card settings-card settings-stats"><h2>Generation stats</h2>
    <p class="settings-note">Estimate ${escape(durationLabel(timing.estimatedDurationMs))} · ${escape(timing.sampleCount ?? 0)} samples · ${escape(timing.excludedOutliers ?? 0)} excluded over ${escape(settings.timingOutlierMinutes)} min</p>
    ${!stats.recent.length ? '<p class="settings-note">No jobs recorded yet.</p>' : ''}
    ${table('Totals', ['Kind', 'Status', 'Count'], stats.totals.map(row => [row.kind, row.status, row.count]))}
    ${table('Durations by kind', ['Kind', 'Count', 'Average', 'Median', 'Min', 'Max'], stats.durations.map(row => [row.kind, row.count, ...[row.averageMs, row.medianMs, row.minMs, row.maxMs].map(durationLabel)]))}
    ${table('Recent jobs', ['Kind', 'Status', 'Started', 'Duration', 'Model'], stats.recent.map(row => [row.kind, row.status, localDateTime(row.createdAt), durationLabel(row.durationMs), modelLabel(row)]))}
    ${table('By model', ['Model', 'Kind', 'Count', 'Failures', 'Average'], stats.byModel.map(row => [modelLabel(row), row.kind, row.count, row.failures, durationLabel(row.averageMs)]))}
  </article>`;
}

// Active knobs no saved theme matches show as that theme "adjusted", as the editor names them.
function appearanceCard() {
  const { themes, active } = getAppearance();
  const current = draftFromActive({ builtins: builtinThemes, themes, active }).name;
  return `<article class="card settings-card">
    <h2>Appearance</h2>
    <p class="settings-note">Theme: <strong>${escape(current)}</strong></p>
    <button type="button" id="open-theme-editor" class="button secondary">Open theme editor</button>
  </article>`;
}

function render(section, state) {
  section.innerHTML = `<div class="collection-heading"><h2>Settings</h2></div>
    <p class="settings-error" role="alert">${escape(state.error)}</p>
    ${state.loading ? '<p class="settings-note" role="status">Loading settings…</p>' : ''}
    ${state.catalog ? `<div class="settings-grid"><div class="settings-column">${generationCard(state)}${appearanceCard()}</div>${state.app.render(state.loading || state.refreshing || state.saving)}${state.access.render(state.loading)}${statsCard(state.stats, state.app.values)}</div>` : ''}`;
}

async function fetchModels(state, refresh, update) {
  const deadline = Date.now() + REFRESH_LIMIT_MS;
  let response = await api(`${modelsUrl}${refresh ? '?refresh=1' : ''}`, { signal: AbortSignal.timeout(REFRESH_LIMIT_MS) });
  while (true) {
    state.catalog = response.catalog;
    state.app.includeEfforts(response.catalog.efforts ?? []);
    state.selection = response.selection;
    chooseModel(state);
    state.refreshing = response.catalog.refreshing;
    update();
    if (!state.refreshing) return;
    if (Date.now() + REFRESH_INTERVAL_MS >= deadline) throw new Error('Model refresh timed out. Try Refresh models again.');
    await new Promise(resolve => setTimeout(resolve, REFRESH_INTERVAL_MS));
    response = await api(modelsUrl, { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) });
  }
}

export function mountSettingsPage(byId, { onError, onSaved = () => {} }) {
  const section = byId('settings');
  const state = { noticeOpen: false, catalog: null, stats: null, selection: null, draft: {}, error: '', saved: '', loading: false, refreshing: false, saving: false };
  const update = () => render(section, state);
  const fail = error => { state.error = error.message; onError(error.message); };
  state.app = createAppSettingsCard({ update, onError: fail, async onSaved() {
    state.error = '';
    const [, stats] = await Promise.all([fetchModels(state, false, update), api('/api/stats')]);
    state.stats = stats; await onSaved();
  } });
  state.access = createAccessListCard({ update });
  async function show() {
    if (state.loading || state.refreshing || state.saving || state.app.saving || state.access.saving) return;
    state.loading = true; state.error = ''; state.saved = ''; update();
    try {
      const [models, stats] = await Promise.all([api(modelsUrl), api('/api/stats'), state.app.load(), state.access.load(), loadAppearance()]);
      state.catalog = models.catalog; state.selection = models.selection;
      state.draft = { ...models.selection }; state.stats = stats; chooseModel(state);
      if (models.catalog.refreshing) await fetchModels(state, false, update);
    } catch (error) { fail(error); }
    finally { state.loading = false; state.refreshing = false; update(); }
  }
  async function refresh() {
    state.refreshing = true; state.error = ''; state.saved = ''; update();
    try { await fetchModels(state, true, update); }
    catch (error) { fail(error); }
    finally { state.refreshing = false; update(); }
  }
  async function save(event) {
    event.preventDefault();
    if (state.loading || state.refreshing || state.saving || state.app.saving) return;
    state.saving = true; state.error = ''; state.saved = ''; update();
    try {
      const { provider, model, effort } = state.draft;
      const result = await api('/api/settings/generation', { method: 'PUT', body: JSON.stringify({ provider, model, effort: selectedModel(state)?.efforts.length ? effort : null }) });
      state.selection = result.selection; state.draft = { ...result.selection };
      state.saved = `Saved · uses ${modelLabel(result.selection)} for new jobs`;
    } catch (error) { fail(error); }
    finally { state.saving = false; update(); }
  }
  section.onsubmit = event => {
    if (event.target?.id === 'access-list-form') {
      state.access.add(event); section.querySelector('#access-email')?.focus();
    } else if (event.target?.id === 'app-settings-form') return state.app.save(event);
    else return save(event);
  };
  section.oninput = event => {
    if (state.access.change(event.target)) return;
    if (state.app.change(event.target)) section.querySelector('#app-settings-status').textContent = '';
  };
  section.onchange = event => {
    if (state.app.change(event.target)) return;
    if (event.target.id === 'settings-model') Object.assign(state.draft, splitModelValue(event.target.value));
    else if (event.target.id === 'settings-effort') state.draft.effort = event.target.value;
    else return;
    state.saved = ''; chooseModel(state); update();
  };
  section.onclick = event => {
    if (state.access.click(event.target)) return;
    if (event.target.closest('#settings-sign-in-info')) { state.noticeOpen = !state.noticeOpen; update(); section.querySelector('#settings-sign-in-info')?.focus(); }
    if (event.target.closest('#settings-refresh')) void refresh();
    if (event.target.closest('#app-settings-reset')) state.app.reset();
    if (event.target.closest('#open-theme-editor')) void import('./theme-editor.js').then(editor => editor.showThemeEditor()).catch(fail);
  };
  subscribeAppearance(() => { if (state.catalog) update(); });
  return { show };
}
