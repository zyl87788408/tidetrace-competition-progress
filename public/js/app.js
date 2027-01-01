import { api, ApiError, base64UrlJson } from './api.js';
import { t, setLanguage, getLanguage, stateLabel, roleLabel, warningLabel } from './i18n.js';
import { getOutbox, putOutbox, deleteOutbox } from './offline.js';
import {
  sha256Blob, analyzeImage, makeThumbnail, hammingDistance, perspectiveCorrect,
  detectGridSheet, planGridCapture, DEFAULT_GRID_CUTS
} from './vision.js';

const appRoot = document.getElementById('app');
const modalRoot = document.getElementById('modal-root');
const toastRoot = document.getElementById('toast-root');
let drawerRequestSerial = 0;

function defaultSearchState() {
  return {
    queryBlob: null,
    queryPreviewUrl: null,
    job: null,
    completionRenderPending: false,
    workerConnected: false,
    filters: {},
    busy: false,
    candidateId: null,
    compareMode: 'side',
    zoom: 1,
    panX: 0,
    panY: 0,
    split: 50,
    syncZoom: true,
    panelCollapsed: false,
    candidateFilter: 'all',
    selectedIds: new Set(),
    drag: null
  };
}

const state = {
  me: null,
  projects: [],
  projectId: localStorage.getItem('tidetrace.projectId') || null,
  project: null,
  report: null,
  workers: null,
  workerStatus: null,
  activeModel: null,
  members: [],
  workerConnections: 0,
  systemStatus: null,
  systemStatusAt: 0,
  theme: localStorage.getItem('tidetrace.theme') || 'system',
  sidebarCollapsed: localStorage.getItem('tidetrace.sidebarCollapsed') === '1',
  sidebarOpen: false,
  focusMode: localStorage.getItem('tidetrace.focusMode') === '1',
  onboardingDismissed: localStorage.getItem('tidetrace.onboarding.v1') === '1',
  route: { page: 'home', query: new URLSearchParams() },
  eventSource: null,
  refreshTimer: null,
  authMode: 'login',
  outbox: [],
  transientUrls: new Set(),
  syncing: false,
  drawer: null,
  capture: {
    batchId: localStorage.getItem('tidetrace.batchId') || null,
    gridMode: false,
    gridDraft: null,
    processing: false,
    note: ''
  },
  search: defaultSearchState(),
  reviewQueue: null,
  interaction: {
    pointerDown: false,
    lastPointerAt: 0,
    renderEpoch: 0,
    pendingActions: 0
  }
};

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

const ICON_PATHS = {
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9.5V21h13V9.5M9.5 21v-6h5v6"/>',
  camera: '<path d="M4 7.5h3l1.4-2h7.2l1.4 2h3a1 1 0 0 1 1 1V19a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8.5a1 1 0 0 1 1-1Z"/><circle cx="12" cy="13.5" r="3.5"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m16.3 16.3 4.2 4.2"/>',
  archive: '<path d="M4 7.5h16v12H4zM3 4.5h18v3H3z"/><path d="M9 11.5h6"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  check: '<path d="m5 12 4.2 4.2L19 6.5"/><path d="M4 4h16v16H4z"/>',
  users: '<circle cx="9" cy="8" r="3"/><path d="M3 20c.5-4 2.5-6 6-6s5.5 2 6 6"/><path d="M16 5.5a3 3 0 0 1 0 5.5M17 14c2.4.6 3.7 2.4 4 5"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4V21a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 3 14H2.8v-4H3a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.6v-.2h4V3a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1Z"/>',
  focus: '<path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9Z"/>',
  undo: '<path d="M9 7 4 12l5 5"/><path d="M4 12h9a6 6 0 0 1 6 6v1"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  fit: '<path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5"/>',
  compare: '<path d="M4 5h16v14H4z"/><path d="M12 5v14"/>',
  chevronLeft: '<path d="m15 18-6-6 6-6"/>',
  chevronRight: '<path d="m9 18 6-6-6-6"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9"/><path d="M18 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M20 15.2A8.5 8.5 0 0 1 8.8 4 8.5 8.5 0 1 0 20 15.2Z"/>',
  wifi: '<path d="M3 9a14 14 0 0 1 18 0M6.5 12.5a9 9 0 0 1 11 0M10 16a4 4 0 0 1 4 0"/><circle cx="12" cy="20" r=".7" fill="currentColor"/>',
  database: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',
  eye: '<path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z"/><circle cx="12" cy="12" r="2.5"/>',
  download: '<path d="M12 3v12M7 10l5 5 5-5M4 21h16"/>'
};

function icon(name, size = 18, className = '') {
  return `<svg class="icon ${className}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] || ICON_PATHS.info}</svg>`;
}

function brandMark() {
  return `<span class="brand-mark" aria-hidden="true">
    <svg viewBox="0 0 34 26" fill="none">
      <path d="M3 8.5c4.5-5.8 8.2 4.3 13-.2 4.1-3.9 7.2 1.8 14.8-2.8" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"/>
      <path d="M3 14.5c5.2-4.1 8.1 3.2 13-.1 4.4-3 8 2.5 14.8-.9" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" opacity=".72"/>
      <path d="M5.5 20.2c4.7-3.2 7.5 1.8 11.7-.2 4.1-2 7.1 1.5 11.2-.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" opacity=".45"/>
    </svg>
  </span>`;
}

function resolvedTheme(theme = state.theme) {
  if (theme !== 'system') return theme;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme(theme = state.theme) {
  state.theme = ['light', 'dark', 'system'].includes(theme) ? theme : 'system';
  const resolved = resolvedTheme(state.theme);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.themePreference = state.theme;
  document.documentElement.style.colorScheme = resolved;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#1D1C1A' : '#F8F7F4');
  localStorage.setItem('tidetrace.theme', state.theme);
}

function syncChromeState() {
  document.body.classList.toggle('has-app-chrome', Boolean(state.me));
  document.body.classList.toggle('sidebar-collapsed', state.sidebarCollapsed);
  document.body.classList.toggle('sidebar-open', state.sidebarOpen);
  document.body.classList.toggle('focus-mode', state.focusMode);
  const sidebarToggle = document.querySelector('[data-action="toggle-sidebar"]');
  if (sidebarToggle) {
    const label = state.sidebarCollapsed ? t('sidebar_expand') : t('sidebar_collapse');
    sidebarToggle.setAttribute('title', label);
    sidebarToggle.setAttribute('aria-label', label);
    sidebarToggle.setAttribute('aria-expanded', state.sidebarCollapsed ? 'false' : 'true');
  }
  const focusToggle = document.querySelector('[data-action="focus-mode"]');
  if (focusToggle) {
    const label = state.focusMode ? t('sidebar_exit_focus') : t('sidebar_focus');
    focusToggle.setAttribute('title', label);
    focusToggle.setAttribute('aria-label', label);
    focusToggle.setAttribute('aria-pressed', state.focusMode ? 'true' : 'false');
  }
}

function formatDate(value, withTime = true) {
  if (!value) return t('unknown');
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return esc(value);
  return new Intl.DateTimeFormat(getLanguage() === 'zh' ? 'zh-CN' : 'en-GB', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    ...(withTime ? { hour: '2-digit', minute: '2-digit', hour12: false } : {})
  }).format(date);
}

function formatBytes(value) {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function toLocalDateTimeInput(date = new Date()) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}

function toast(message, type = '') {
  const element = document.createElement('div');
  element.className = `toast ${type}`.trim();
  element.textContent = message;
  toastRoot.appendChild(element);
  setTimeout(() => element.remove(), 4200);
}

function createBackgroundRenderGuard() {
  return { background: true, epoch: state.interaction.renderEpoch };
}

function canCommitBackgroundRender(renderGuard) {
  if (!renderGuard || renderGuard.background !== true) return true;
  return renderGuard.epoch === state.interaction.renderEpoch
    && !state.interaction.pointerDown
    && Date.now() - state.interaction.lastPointerAt >= 350;
}

function statusBadge(item) {
  const stateValue = item.withdrawn_at ? 'withdrawn' : item.state;
  const classMap = {
    human_confirmed: 'badge-confirmed',
    ai_candidate: 'badge-ai',
    unable_to_determine: 'badge-unable',
    unclassified: 'badge-unclassified',
    withdrawn: 'badge-withdrawn'
  };
  return `<span class="badge ${classMap[stateValue] || ''}">${esc(stateLabel(stateValue))}</span>`;
}

function categoryName(categoryId) {
  return state.report?.categories?.find((category) => category.id === categoryId)?.name || t('none');
}

function batchCode(batchId) {
  return state.report?.batches?.find((batch) => batch.id === batchId)?.code || t('unknown');
}

function uniqueAreas() {
  return [...new Set((state.report?.batches || []).map((batch) => batch.area_name))];
}

function navigate(path) {
  if (location.hash === `#${path}`) route();
  else location.hash = path;
}

function parseRoute() {
  const raw = (location.hash || '#/home').replace(/^#/, '') || '/home';
  const [path, queryString = ''] = raw.split('?');
  const page = path.replace(/^\/+/, '').split('/')[0] || 'home';
  return { page, query: new URLSearchParams(queryString) };
}

function publicHeader() {
  return `
    <header class="topbar public-topbar">
      <div class="topbar-inner">
        <a class="brand" href="#/home" data-nav="/home">
          ${brandMark()}
          <span>${esc(t('brand'))}</span>
          <small>${esc(localized('环境证据档案', 'Environmental evidence'))}</small>
        </a>
        <div class="topbar-spacer"></div>
        <div class="topbar-tools">
          <button class="text-btn compact-control" data-action="lang-toggle">${icon('info', 16)}<span>${esc(t('language'))}</span></button>
          ${state.me
            ? `<a class="btn btn-sm btn-primary" href="#/home" data-nav="/home">${esc(t('nav_home'))}</a>`
            : `<a class="btn btn-sm btn-primary" href="#/auth" data-nav="/auth">${esc(t('nav_signin'))}</a>`}
        </div>
      </div>
    </header>
  `;
}

function appHeader(active) {
  const projectOptions = state.projects.map((project) =>
    `<option value="${esc(project.id)}" ${project.id === state.projectId ? 'selected' : ''}>${esc(project.name)}</option>`
  ).join('');
  const nav = [
    ['home', t('nav_home'), 'home'],
    ['capture', t('nav_capture'), 'camera'],
    ['search', t('nav_search'), 'search'],
    ['archive', t('nav_archive'), 'archive'],
    ['analysis', t('nav_analysis'), 'chart'],
    ['review', t('nav_review'), 'check'],
    ['team', t('nav_team'), 'users'],
    ['settings', t('nav_settings'), 'settings']
  ].map(([key, label, iconName]) =>
    `<a href="#/${key}" data-nav="/${key}" class="${active === key ? 'active' : ''}" title="${esc(label)}" ${active === key ? 'aria-current="page"' : ''}>${icon(iconName, 19)}<span>${esc(label)}</span></a>`
  ).join('');
  const status = state.systemStatus;
  const workerReady = (status?.model?.workerConnections || state.workerConnections || 0) > 0;
  const storageValue = status?.storage
    ? `${formatBytes(status.storage.dataBytes)}${status.storage.diskFreeBytes != null ? ` · ${localized('可用', 'free')} ${formatBytes(status.storage.diskFreeBytes)}` : ''}`
    : localized('读取中', 'Loading');
  const mode = status?.runtime?.mode === 'demo' ? t('mode_demo') : t('mode_production');
  const resolved = resolvedTheme();
  return `
    <aside class="sidebar no-print" id="app-sidebar" aria-label="${esc(localized('主导航', 'Primary navigation'))}">
      <div class="sidebar-brand-row">
        <a class="brand" href="#/home" data-nav="/home">
          ${brandMark()}
          <span class="brand-copy"><strong>${esc(t('brand'))}</strong><small>${esc(localized('环境证据档案', 'Environmental evidence'))}</small></span>
        </a>
        <button class="icon-btn sidebar-collapse-btn" data-action="toggle-sidebar" title="${esc(state.sidebarCollapsed ? t('sidebar_expand') : t('sidebar_collapse'))}" aria-label="${esc(state.sidebarCollapsed ? t('sidebar_expand') : t('sidebar_collapse'))}" aria-expanded="${state.sidebarCollapsed ? 'false' : 'true'}">${icon('panel', 18)}</button>
      </div>
      <div class="sidebar-project">
        <span>${esc(t('nav_project'))}</span>
        ${state.projects.length
          ? `<select id="project-switcher" class="project-picker" aria-label="${esc(t('nav_project'))}">${projectOptions}</select>`
          : `<strong>${esc(localized('尚未创建项目', 'No project yet'))}</strong>`}
      </div>
      <nav class="side-nav" aria-label="Primary">${nav}</nav>
      <div class="sidebar-spacer"></div>
      <div class="sidebar-runtime" data-sidebar-runtime>
        <div class="runtime-mode ${status?.runtime?.mode === 'demo' ? 'is-demo' : ''}"><span class="runtime-dot"></span>${esc(mode)}</div>
        <div class="runtime-row" data-sidebar-status="model">
          ${icon('check', 16)}<span><small>${esc(t('sidebar_model'))}</small><strong>${esc(workerReady ? t('sidebar_worker_ready') : t('sidebar_worker_waiting'))}</strong></span>
        </div>
        <div class="runtime-row" data-sidebar-status="storage">
          ${icon('database', 16)}<span><small>${esc(t('sidebar_storage'))}</small><strong>${esc(storageValue)}</strong></span>
        </div>
        <div class="runtime-row" data-sidebar-status="connection">
          ${icon('wifi', 16)}<span><small>${esc(t('sidebar_connection'))}</small><strong>${esc(navigator.onLine ? t('sidebar_online') : t('sidebar_offline'))}</strong></span>
        </div>
        <a class="runtime-settings-link" href="#/settings" data-nav="/settings">${icon('settings', 16)}<span>${esc(t('nav_settings'))}</span></a>
      </div>
    </aside>
    <button class="mobile-scrim no-print" data-action="close-sidebar" aria-label="${esc(t('close'))}"></button>
    <header class="topbar no-print">
      <div class="topbar-inner">
        <button class="icon-btn mobile-menu-btn" data-action="open-sidebar" aria-label="${esc(t('sidebar_expand'))}">${icon('menu', 20)}</button>
        <div class="topbar-context">
          <span class="topbar-project">${esc(state.project?.name || t('nav_workbench'))}</span>
          <span class="topbar-crumb">${esc(localized('可追溯环境调查', 'Traceable field survey'))}</span>
        </div>
        <div class="topbar-spacer"></div>
        <div class="topbar-tools">
          <button class="icon-btn" data-action="focus-mode" title="${esc(state.focusMode ? t('sidebar_exit_focus') : t('sidebar_focus'))}" aria-label="${esc(state.focusMode ? t('sidebar_exit_focus') : t('sidebar_focus'))}" aria-pressed="${state.focusMode}">${icon('focus', 18)}</button>
          <button class="text-btn compact-control" data-action="theme-cycle" title="${esc(t('theme_label'))}">${icon(resolved === 'dark' ? 'moon' : 'sun', 17)}<span>${esc(resolved === 'dark' ? t('theme_dark') : t('theme_light'))}</span></button>
          <button class="text-btn compact-control" data-action="lang-toggle" title="${esc(t('language'))}">${esc(t('language'))}</button>
          <span class="topbar-user" title="${esc(state.me?.displayName || state.me?.username || '')}">${esc((state.me?.displayName || state.me?.username || '?').slice(0, 1).toUpperCase())}</span>
          <button class="text-btn topbar-signout" data-action="logout">${esc(t('nav_signout'))}</button>
        </div>
      </div>
    </header>
  `;
}

function renderLanding() {
  disposeTransientUrls();
  appRoot.innerHTML = `
    ${publicHeader()}
    <section class="landing-hero">
      <div class="landing-hero-inner">
        <div>
          <p class="eyebrow" style="color:var(--cyan)">${esc(t('home_eyebrow'))}</p>
          <h1>${esc(t('home_title_1'))}<span>${esc(t('home_title_2'))}</span></h1>
          <p class="lead">${esc(t('home_lead'))}</p>
          <div class="landing-actions">
            <a class="btn btn-cyan" href="${state.me ? '#/home' : '#/auth'}" data-nav="${state.me ? '/home' : '/auth'}">${esc(state.me ? t('home_cta') : t('auth_submit_login'))}</a>
            ${state.me ? '' : `<a class="btn btn-secondary" href="#/auth?mode=register" data-nav="/auth?mode=register">${esc(t('auth_register'))}</a>`}
          </div>
        </div>
        <div class="hero-evidence-visual" aria-label="${esc(t('home_visual_label'))}">
          <div class="hero-visual-label"><span>${esc(t('home_visual_label'))}</span><span>DINOv2 · cosine</span></div>
          <div class="sample-query">
            <div class="sample-art" aria-hidden="true"></div>
            <div>
              <small style="color:#92b2bf">QUERY · 2026</small>
              <strong>${esc(getLanguage() === 'zh' ? '未预设的新问题' : 'A new, unplanned question')}</strong>
              <p>${esc(getLanguage() === 'zh' ? '现场拍摄 · 等待人工复核' : 'Captured live · awaiting human review')}</p>
            </div>
          </div>
          <div class="sample-timeline">
            <div class="sample-date">
              <small>2025 · 10 · BATCH 08</small>
              <div class="sample-row">
                <div class="sample-thumb"><b></b></div>
                <div class="sample-thumb"><b></b></div>
                <div class="sample-thumb"><b></b></div>
                <span class="sample-score">0.91</span>
              </div>
            </div>
            <div class="sample-date">
              <small>2024 · 06 · BATCH 03</small>
              <div class="sample-row">
                <div class="sample-thumb"><b></b></div>
                <div class="sample-thumb"><b></b></div>
                <span class="sample-score">0.86</span>
              </div>
            </div>
            <div class="sample-date">
              <small>2023 · 11 · BATCH 01</small>
              <div class="sample-row">
                <div class="sample-thumb"><b></b></div>
                <span class="sample-score">0.81</span>
              </div>
            </div>
          </div>
          <div class="notice notice-dark small">${esc(getLanguage() === 'zh' ? '流程示意，非真实档案数据。真实系统只展示服务器返回的原图与分数。' : 'Conceptual illustration, not archive data. The real system only shows server-returned originals and scores.')}</div>
        </div>
      </div>
    </section>
    <section class="landing-section">
      <p class="eyebrow">Re-investigate</p>
      <h2>${esc(getLanguage() === 'zh' ? '从“识别一次”到“持续重调查”' : 'From one-off recognition to continuous re-investigation')}</h2>
      <div class="steps-grid">
        <article class="step-card"><span class="step-number">01</span><h3>${esc(t('home_step_1_title'))}</h3><p>${esc(t('home_step_1_text'))}</p></article>
        <article class="step-card"><span class="step-number">02</span><h3>${esc(t('home_step_2_title'))}</h3><p>${esc(t('home_step_2_text'))}</p></article>
        <article class="step-card"><span class="step-number">03</span><h3>${esc(t('home_step_3_title'))}</h3><p>${esc(t('home_step_3_text'))}</p></article>
      </div>
    </section>
    <section class="boundary-band">
      <div class="landing-section">
        <p class="eyebrow" style="color:var(--cyan)">Scientific honesty</p>
        <h2>${esc(t('home_boundary_title'))}</h2>
        <div class="boundary-grid">
          <article class="boundary-card"><strong>01</strong><h3>${esc(t('home_boundary_1_title'))}</h3><p>${esc(t('home_boundary_1_text'))}</p></article>
          <article class="boundary-card"><strong>02</strong><h3>${esc(t('home_boundary_2_title'))}</h3><p>${esc(t('home_boundary_2_text'))}</p></article>
          <article class="boundary-card"><strong>03</strong><h3>${esc(t('home_boundary_3_title'))}</h3><p>${esc(t('home_boundary_3_text'))}</p></article>
        </div>
      </div>
    </section>
    <footer class="landing-footer">TideTrace · ${esc(getLanguage() === 'zh' ? '证据优先，人工复核，真实可追溯。' : 'Evidence first. Human review. Real traceability.')}</footer>
  `;
}

function renderAuth() {
  disposeTransientUrls();
  appRoot.innerHTML = `
    ${publicHeader()}
    <main class="auth-wrap">
      <section class="auth-card">
        <p class="eyebrow">TideTrace Workspace</p>
        <h1>${esc(t('auth_title'))}</h1>
        <p class="muted">${esc(t('auth_lead'))}</p>
        <div class="auth-tabs">
          <button type="button" data-auth-tab="login" class="${state.authMode === 'login' ? 'active' : ''}">${esc(t('auth_login'))}</button>
          <button type="button" data-auth-tab="register" class="${state.authMode === 'register' ? 'active' : ''}">${esc(t('auth_register'))}</button>
        </div>
        <form id="auth-form" class="auth-form">
          ${state.authMode === 'register' ? `
            <div class="field"><label for="auth-invite">${esc(t('auth_invite'))}</label><input id="auth-invite" name="inviteCode" required autocomplete="off" value="${esc(state.route.query.get('invite') || '')}"></div>
            <div class="field"><label for="auth-display">${esc(t('auth_display_name'))}</label><input id="auth-display" name="displayName" required maxlength="80"></div>
          ` : ''}
          <div class="field"><label for="auth-username">${esc(t('auth_username'))}</label><input id="auth-username" name="username" required minlength="3" maxlength="32" autocomplete="username"></div>
          <div class="field"><label for="auth-password">${esc(t('auth_password'))}</label><input id="auth-password" name="password" type="password" required minlength="10" autocomplete="${state.authMode === 'login' ? 'current-password' : 'new-password'}"></div>
          <button class="btn btn-primary" type="submit">${esc(state.authMode === 'login' ? t('auth_submit_login') : t('auth_submit_register'))}</button>
          <button class="btn btn-quiet" type="button" data-auth-switch>${esc(state.authMode === 'login' ? t('auth_no_account') : t('auth_has_account'))}</button>
        </form>
        <div class="divider"></div>
        <p class="small muted">${esc(t('auth_demo_note'))}</p>
      </section>
    </main>
  `;
  appRoot.querySelectorAll('[data-auth-tab]').forEach((button) => button.addEventListener('click', () => {
    state.authMode = button.dataset.authTab;
    renderAuth();
  }));
  appRoot.querySelector('[data-auth-switch]').addEventListener('click', () => {
    state.authMode = state.authMode === 'login' ? 'register' : 'login';
    renderAuth();
  });
  appRoot.querySelector('#auth-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = event.submitter;
    button.disabled = true;
    const data = Object.fromEntries(new FormData(event.currentTarget));
    try {
      const result = await api(state.authMode === 'login' ? '/auth/login' : '/auth/register', {
        method: 'POST',
        body: data
      });
      state.me = result.user;
      await loadProjects();
      const targetProject = result.projectId || state.projectId;
      if (targetProject) await selectProject(targetProject, { rerender: false });
      navigate(targetProject ? '/capture' : '/home');
    } catch (error) {
      toast(t(state.authMode === 'login' ? 'toast_login_failed' : 'toast_register_failed', { message: error.message }), 'error');
      button.disabled = false;
    }
  });
}

async function renderHome(renderGuard = null) {
  if (!state.me) {
    renderLanding();
    return;
  }
  if (!state.projectId || !state.projects.length) {
    if (!canCommitBackgroundRender(renderGuard)) return false;
    disposeTransientUrls();
    appRoot.innerHTML = `
      ${appHeader('home')}
      <main class="shell">
        <div class="page-head">
          <div><p class="eyebrow">Start here</p><h1>${esc(t('project_none_title'))}</h1><p>${esc(t('project_none_text'))}</p></div>
        </div>
        <section class="card" style="max-width:720px">
          <form id="first-project-form" class="stack">
            <div class="field"><label>${esc(t('project_name'))}</label><input name="name" required minlength="2" maxlength="120" value="${esc(getLanguage() === 'zh' ? '海岸垃圾调查' : 'Coastal litter survey')}"></div>
            <div class="field"><label>${esc(t('project_description'))}</label><textarea name="description"></textarea></div>
            <button class="btn btn-primary" type="submit">${esc(t('project_create'))}</button>
          </form>
        </section>
      </main>
    `;
    appRoot.querySelector('#first-project-form').addEventListener('submit', createProjectFromForm);
    return;
  }

  await loadProjectData();
  if (state.route.page !== 'home') return;
  const report = state.report;
  const summary = report.summary;
  const workerOnline = state.workerConnections > 0;
  const recentBatches = report.batchCounts.slice().reverse().slice(0, 5);
  const onboarding = state.onboardingDismissed ? '' : `
    <section class="onboarding-strip" aria-labelledby="onboarding-title">
      <div class="onboarding-heading">
        <p class="eyebrow">${esc(localized('首次使用', 'First run'))}</p>
        <h2 id="onboarding-title">${esc(t('onboarding_title'))}</h2>
        <p>${esc(t('onboarding_detail'))}</p>
      </div>
      <div class="onboarding-steps">
        <div class="onboarding-step is-ready"><span>01</span><div><strong>${esc(t('onboarding_step_1'))}</strong><small>${esc(t('onboarding_ready'))} · Node ${esc(state.systemStatus?.runtime?.node || '—')}</small></div></div>
        <div class="onboarding-step ${workerOnline ? 'is-ready' : ''}"><span>02</span><div><strong>${esc(t('onboarding_step_2'))}</strong><small>${esc(state.systemStatus?.model?.activeModel || state.activeModel || '—')} · ${esc(workerOnline ? t('onboarding_ready') : t('onboarding_waiting'))}</small></div></div>
        <div class="onboarding-step ${summary.batches ? 'is-ready' : ''}"><span>03</span><div><strong>${esc(t('onboarding_step_3'))}</strong><small>${esc(summary.batches ? `${summary.batches} ${t('batch')}` : t('onboarding_waiting'))}</small></div></div>
      </div>
      <button class="btn btn-primary" data-action="dismiss-onboarding">${esc(t('onboarding_dismiss'))}</button>
    </section>
  `;
  if (!canCommitBackgroundRender(renderGuard)) return false;
  disposeTransientUrls();
  appRoot.innerHTML = `
    ${appHeader('home')}
    <main class="shell">
      ${onboarding}
      <section class="card home-hero">
        <p class="eyebrow">${esc(state.project.name)}</p>
        <h1>${esc(t('home_title_1'))}${esc(t('home_title_2'))}</h1>
        <p>${esc(t('home_lead'))}</p>
        <div class="btn-row home-hero-actions">
          <a class="btn btn-primary" href="#/capture" data-nav="/capture">${esc(t('capture_title'))}</a>
          <a class="btn btn-secondary" href="#/search" data-nav="/search">${esc(t('search_title'))}</a>
          <a class="btn btn-secondary" href="#/analysis" data-nav="/analysis">${esc(t('analysis_title'))}</a>
        </div>
      </section>

      <div class="notice ${workerOnline ? '' : 'notice-warn'}" style="margin-bottom:20px">
        <strong>${esc(workerOnline ? t('worker_connected') : t('worker_offline'))}</strong>
        <p>${esc(workerOnline ? `${state.activeModel || report.model || ''} · SSE ${state.workerConnections}` : t('worker_offline_text'))}</p>
      </div>

      <div class="metric-grid">
        <a class="metric-card" href="#/archive" data-nav="/archive"><small>${esc(t('analysis_total'))}</small><strong>${summary.total}</strong><span>${esc(t('analysis_click_evidence'))}</span></a>
        <a class="metric-card" href="#/archive?state=human_confirmed" data-nav="/archive?state=human_confirmed"><small>${esc(t('analysis_confirmed'))}</small><strong>${summary.human_confirmed}</strong><span>${esc(t('analysis_click_evidence'))}</span></a>
        <a class="metric-card" href="#/archive?state=ai_candidate" data-nav="/archive?state=ai_candidate"><small>${esc(t('analysis_ai'))}</small><strong>${summary.ai_candidate}</strong><span>${esc(t('analysis_click_evidence'))}</span></a>
        <a class="metric-card" href="#/archive?state=unable_to_determine" data-nav="/archive?state=unable_to_determine"><small>${esc(t('analysis_unable'))}</small><strong>${summary.unable_to_determine}</strong><span>${esc(t('analysis_click_evidence'))}</span></a>
        <a class="metric-card" href="#/archive?state=unclassified" data-nav="/archive?state=unclassified"><small>${esc(t('analysis_unclassified'))}</small><strong>${summary.unclassified}</strong><span>${esc(t('analysis_click_evidence'))}</span></a>
        <a class="metric-card" href="#/team" data-nav="/team"><small>${esc(t('team_worker'))}</small><strong>${state.workerConnections}</strong><span>${esc(state.activeModel || '')}</span></a>
      </div>

      <div class="analysis-grid">
        <section class="panel">
          <div class="panel-head"><h2>${esc(t('team_batches'))}</h2><a class="btn btn-sm btn-secondary" href="#/team" data-nav="/team">${esc(t('team_title'))}</a></div>
          <div class="panel-body">
            ${recentBatches.length ? `<table class="data-table"><thead><tr><th>${esc(t('batch'))}</th><th>${esc(t('area'))}</th><th>${esc(t('analysis_total_short'))}</th><th>${esc(t('analysis_confirmed_short'))}</th></tr></thead><tbody>
              ${recentBatches.map((batch) => `<tr class="clickable" data-nav="/archive?batchId=${encodeURIComponent(batch.batchId)}"><td>${esc(batch.batchCode)}</td><td>${esc(batch.areaName)}</td><td>${batch.total}</td><td>${batch.confirmed}</td></tr>`).join('')}
            </tbody></table>` : `<div class="empty-state"><h3>${esc(t('capture_no_batch'))}</h3><p>${esc(t('batch_create'))}</p></div>`}
          </div>
        </section>
        <section class="panel">
          <div class="panel-head"><h2>${esc(t('home_boundary_title'))}</h2></div>
          <div class="panel-body stack-sm">
            <div class="notice"><strong>${esc(t('home_boundary_1_title'))}</strong><p>${esc(t('home_boundary_1_text'))}</p></div>
            <div class="notice notice-warn"><strong>${esc(t('home_boundary_3_title'))}</strong><p>${esc(t('home_boundary_3_text'))}</p></div>
          </div>
        </section>
      </div>
    </main>
  `;
}

async function createProjectFromForm(event) {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  const data = Object.fromEntries(new FormData(event.currentTarget));
  try {
    const result = await api('/projects', { method: 'POST', body: data });
    await loadProjects();
    await selectProject(result.project.id, false);
    toast(t('project_created'), 'success');
    navigate('/capture');
  } catch (error) {
    toast(error.message, 'error');
    button.disabled = false;
  }
}

function localized(zh, en) {
  return getLanguage() === 'zh' ? zh : en;
}

function canReview() {
  return ['reviewer', 'admin'].includes(state.project?.role);
}

function canAdmin() {
  return state.project?.role === 'admin';
}

function disposeTransientUrls() {
  for (const url of state.transientUrls) URL.revokeObjectURL(url);
  state.transientUrls.clear();
}

function setBlobImage(image, blob) {
  const url = URL.createObjectURL(blob);
  state.transientUrls.add(url);
  image.src = url;
}

function handleError(error) {
  if (error instanceof ApiError && error.status === 401) {
    disconnectProjectEvents();
    state.me = null;
    state.projects = [];
    state.projectId = null;
    state.project = null;
    localStorage.removeItem('tidetrace.projectId');
    toast(localized('登录已过期，请重新登录。', 'Session expired. Please sign in again.'), 'error');
    navigate('/auth');
    return;
  }
  toast(error?.message || localized('操作失败', 'Operation failed'), 'error');
}

async function loadProjects() {
  const result = await api('/projects');
  state.projects = result.projects || [];
  state.workerConnections = Number(result.workerConnections) || 0;
  if (state.projectId && !state.projects.some((project) => project.id === state.projectId)) {
    state.projectId = null;
    localStorage.removeItem('tidetrace.projectId');
  }
  if (!state.projectId && state.projects.length) {
    state.projectId = state.projects[0].id;
    localStorage.setItem('tidetrace.projectId', state.projectId);
  }
  if (state.projectId) {
    const selected = state.projects.find((project) => project.id === state.projectId);
    state.project = { ...(state.project || {}), ...selected };
  }
}

async function loadProjectData({ members = false } = {}) {
  if (!state.projectId) return;
  const projectId = state.projectId;
  const overview = await api(`/projects/${encodeURIComponent(projectId)}/overview`);
  if (projectId !== state.projectId) return;
  state.report = overview.report;
  state.activeModel = overview.activeModel || state.activeModel;
  state.workerConnections = Number(overview.workerConnections) || 0;
  if (members || state.route.page === 'team') {
    const memberResult = await api(`/projects/${encodeURIComponent(projectId)}/members`);
    state.members = memberResult.members || [];
  }
}

async function loadWorkerStatus() {
  if (!state.projectId) return;
  const result = await api(`/projects/${encodeURIComponent(state.projectId)}/worker-status`);
  state.workerStatus = result;
  state.workers = result.workers || [];
  state.activeModel = result.activeModel || state.activeModel;
  state.workerConnections = Number(result.connected) || 0;
}

function hydrateSidebarStatus() {
  const status = state.systemStatus;
  if (!status) return;
  const worker = document.querySelector('[data-sidebar-status="model"] strong');
  if (worker) worker.textContent = status.model?.workerConnections > 0 ? t('sidebar_worker_ready') : t('sidebar_worker_waiting');
  const storage = document.querySelector('[data-sidebar-status="storage"] strong');
  if (storage) {
    const used = formatBytes(status.storage?.dataBytes || 0);
    const free = status.storage?.diskFreeBytes != null ? ` · ${localized('可用', 'free')} ${formatBytes(status.storage.diskFreeBytes)}` : '';
    storage.textContent = `${used}${free}`;
  }
  const connection = document.querySelector('[data-sidebar-status="connection"] strong');
  if (connection) connection.textContent = navigator.onLine ? t('sidebar_online') : t('sidebar_offline');
}

async function loadSystemStatus({ force = false } = {}) {
  if (!state.me) return null;
  if (!force && state.systemStatus && Date.now() - state.systemStatusAt < 30000) {
    hydrateSidebarStatus();
    return state.systemStatus;
  }
  try {
    state.systemStatus = await api('/system/status');
    state.systemStatusAt = Date.now();
    state.workerConnections = Number(state.systemStatus.model?.workerConnections) || state.workerConnections;
    hydrateSidebarStatus();
  } catch {
    // Runtime diagnostics must never block ordinary capture or review flows.
  }
  return state.systemStatus;
}

function disconnectProjectEvents() {
  if (state.refreshTimer) clearTimeout(state.refreshTimer);
  state.refreshTimer = null;
  state.eventSource?.close();
  state.eventSource = null;
}

function beginInteractionAction() {
  state.interaction.pendingActions += 1;
}

function endInteractionAction() {
  state.interaction.pendingActions = Math.max(0, state.interaction.pendingActions - 1);
  state.interaction.lastPointerAt = Date.now();
}

async function runInteractionAction(action) {
  beginInteractionAction();
  try {
    return await action();
  } finally {
    endInteractionAction();
  }
}

function isUserEditing() {
  const active = document.activeElement;
  return Boolean(
    active
    && appRoot.contains(active)
    && active.matches('input, textarea, select, [contenteditable="true"]')
  );
}

function isSearchJobFinished(job) {
  return job?.status === 'completed' || job?.status === 'failed';
}

async function loadSearchJob(jobId, { adopt = false } = {}) {
  const result = await api(`/search-jobs/${encodeURIComponent(jobId)}`);
  if (adopt || state.search.job?.id === jobId) {
    // A status read started before the completion event can arrive after it.
    if (state.search.job?.id === jobId && isSearchJobFinished(state.search.job) && !isSearchJobFinished(result.job)) {
      return state.search.job;
    }
    state.search.job = result.job;
  }
  state.workerConnections = Number(result.workerConnections) || 0;
  return result.job;
}

function scheduleProjectRefresh() {
  if (state.refreshTimer) clearTimeout(state.refreshTimer);
  state.refreshTimer = setTimeout(async () => {
    state.refreshTimer = null;
    if (!state.projectId || !state.me) return;
    try {
      // Do not replace the current DOM between pointerdown and pointerup (or
      // immediately after a click). An SSE refresh landing at that moment can
      // otherwise swallow a legitimate review button click.
      if (
        state.interaction.pointerDown
        || state.interaction.pendingActions > 0
        || isUserEditing()
        || (state.route.page === 'search' && state.search.completionRenderPending && modalRoot.hasChildNodes())
        || Date.now() - state.interaction.lastPointerAt < 350
      ) {
        state.refreshTimer = setTimeout(() => {
          state.refreshTimer = null;
          scheduleProjectRefresh();
        }, 180);
        return;
      }
      if (state.route.page === 'capture') {
        // Capture owns its explicit redraws after queue, sync and batch
        // actions. Background archive events must still refresh the project
        // data, but replacing the whole page can remove a navigation link or
        // file control while the operator is pressing and releasing it.
        await loadProjectData();
        return;
      }
      // The retrieval workbench owns its own completed-job refresh. Generic
      // archive events (for example embeddings arriving for earlier uploads)
      // must not replace the query form while the operator is choosing the
      // photo, filters, or submit button.
      if (state.route.page === 'search') {
        if (state.search.completionRenderPending) {
          const rendered = await renderSearch(createBackgroundRenderGuard());
          if (rendered === false) scheduleProjectRefresh();
        } else {
          await loadProjectData();
        }
        return;
      }
      if (modalRoot.hasChildNodes()) {
        await loadProjectData();
        return;
      }
      const renderGuard = createBackgroundRenderGuard();
      const rendered = await renderCurrentPage(renderGuard);
      if (rendered === false) scheduleProjectRefresh();
    } catch (error) {
      handleError(error);
    }
  }, 350);
}

async function reconcileSearchCompletion(jobId) {
  const job = await loadSearchJob(jobId);
  if (state.search.job?.id !== jobId || !isSearchJobFinished(job)) return;
  if (state.route.page === 'search') {
    state.search.completionRenderPending = true;
    scheduleProjectRefresh();
  }
}

async function handleProjectEvent(eventName, payload) {
  if ((eventName === 'search_ready' || eventName === 'job_failed') && state.search.job?.id === payload.jobId) {
    await reconcileSearchCompletion(payload.jobId);
    return;
  }
  if (
    (eventName === 'search_feedback' || eventName === 'search_favorite')
    && state.search.job?.id === payload.jobId
  ) {
    try {
      await loadSearchJob(payload.jobId);
      if (
        state.route.page === 'search'
        && !modalRoot.hasChildNodes()
        && state.interaction.pendingActions === 0
        && !state.interaction.pointerDown
      ) {
        const rendered = await renderSearch(createBackgroundRenderGuard());
        if (rendered === false) scheduleProjectRefresh();
      }
    } catch (error) {
      handleError(error);
    }
    return;
  }
  if (eventName === 'worker_status') {
    try {
      await loadWorkerStatus();
    } catch {
      state.workerConnections = Number(payload.connections) || 0;
    }
    loadSystemStatus({ force: true }).catch(() => {});
  }
  scheduleProjectRefresh();
}

function connectProjectEvents() {
  disconnectProjectEvents();
  if (!state.projectId || !state.me) return;
  const source = new EventSource(`/api/projects/${encodeURIComponent(state.projectId)}/events`);
  state.eventSource = source;
  const names = [
    'batch_created', 'batch_updated', 'category_created', 'category_updated',
    'item_uploaded', 'item_updated', 'item_reviewed', 'item_withdrawn', 'item_restored',
    'item_restored_from_revision', 'embedding_ready', 'job_failed', 'search_queued',
    'search_ready', 'search_feedback', 'search_favorite', 'member_updated', 'worker_status'
  ];
  for (const name of names) {
    source.addEventListener(name, (event) => {
      let payload = {};
      try {
        payload = JSON.parse(event.data || '{}');
      } catch {
        payload = {};
      }
      handleProjectEvent(name, payload).catch(handleError);
    });
  }
  source.onopen = () => {
    if (state.eventSource !== source) return;
    loadWorkerStatus().catch(() => {});
    const job = state.search.job;
    if (job && !isSearchJobFinished(job)) reconcileSearchCompletion(job.id).catch(handleError);
  };
}

async function selectProject(projectId, { rerender = true } = {}) {
  if (!projectId) return;
  const result = await api(`/projects/${encodeURIComponent(projectId)}`);
  disconnectProjectEvents();
  state.projectId = projectId;
  state.project = result.project;
  state.activeModel = result.activeModel;
  state.workerConnections = Number(result.workerConnections) || 0;
  localStorage.setItem('tidetrace.projectId', projectId);
  localStorage.removeItem('tidetrace.batchId');
  state.capture.batchId = null;
  state.capture.gridDraft?.bitmap?.close?.();
  state.capture.gridDraft = null;
  state.capture.note = '';
  if (state.search.queryPreviewUrl) URL.revokeObjectURL(state.search.queryPreviewUrl);
  state.search = defaultSearchState();
  state.members = [];
  state.workerStatus = null;
  state.outbox = await getOutbox(projectId).catch(() => []);
  await loadProjectData();
  connectProjectEvents();
  if (rerender) await renderCurrentPage();
}

async function renderCurrentPage(renderGuard = null) {
  applyTheme();
  syncChromeState();
  const page = state.route.page;
  if (!state.me) {
    if (page === 'auth') renderAuth();
    else renderLanding();
    return;
  }
  if (!state.projects.length) {
    await loadProjects();
  }
  if (!state.projects.length) {
    await renderHome();
    return;
  }
  if (!state.projectId) {
    await selectProject(state.projects[0].id, { rerender: false });
  }
  if (page === 'auth') {
    navigate('/home');
    return;
  }
  await loadSystemStatus();
  if (page === 'capture') return renderCapture(renderGuard);
  if (page === 'search') return renderSearch(renderGuard);
  if (page === 'archive') return renderArchive(renderGuard);
  if (page === 'analysis') return renderAnalysis(renderGuard);
  if (page === 'review') return renderReview(renderGuard);
  if (page === 'team') return renderTeam(renderGuard);
  if (page === 'settings') return renderSettings(renderGuard);
  if (page === 'report') return renderReport(renderGuard);
  return renderHome(renderGuard);
}

async function route() {
  state.route = parseRoute();
  if (!state.me && !['home', 'auth'].includes(state.route.page)) {
    navigate('/auth');
    return;
  }
  if (state.route.page === 'auth') {
    state.authMode = state.route.query.get('mode') === 'register' ? 'register' : 'login';
  }
  try {
    await renderCurrentPage();
  } catch (error) {
    handleError(error);
  }
  window.scrollTo(0, 0);
}

function pageHead(eyebrow, title, lead, action = '') {
  return `
    <div class="page-head">
      <div><p class="eyebrow">${esc(eyebrow)}</p><h1>${esc(title)}</h1><p>${esc(lead)}</p></div>
      ${action}
    </div>
  `;
}

async function renderCapture(renderGuard = null) {
  await loadProjectData();
  if (state.route.page !== 'capture') return;
  const projectId = state.projectId;
  state.outbox = await getOutbox(projectId).catch(() => []);
  if (state.route.page !== 'capture') return;
  const batches = state.report.batches || [];
  if (!batches.some((batch) => batch.id === state.capture.batchId)) {
    state.capture.batchId = batches.at(-1)?.id || null;
  }
  if (state.capture.batchId) localStorage.setItem('tidetrace.batchId', state.capture.batchId);
  const selectedBatch = batches.find((batch) => batch.id === state.capture.batchId) || null;
  const selectedBatchCount = (state.report.batchCounts || []).find((batch) => batch.batchId === state.capture.batchId);
  const batchOptions = batches.map((batch) =>
    `<option value="${esc(batch.id)}" ${batch.id === state.capture.batchId ? 'selected' : ''}>${esc(batch.code)} · ${esc(batch.area_name)}</option>`
  ).join('');
  const nowCode = `B-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}`;
  const gridHtml = Array.from({ length: 9 }, (_, index) => `
    <div class="grid-nine-slot"><b>${index + 1}</b><span class="small">${esc(localized('格位', 'cell'))}</span></div>
  `).join('');

  if (!canCommitBackgroundRender(renderGuard)) return false;
  disposeTransientUrls();
  appRoot.innerHTML = `
    ${appHeader('capture')}
    <main class="shell">
      ${pageHead('Evidence first', t('capture_title'), t('capture_lead'))}
      <section class="card stack" style="margin-bottom:20px">
        <div class="form-grid cols-3" style="align-items:end">
          <div class="field span-2">
            <label for="capture-batch">${esc(t('capture_batch'))}</label>
            ${batches.length
              ? `<select id="capture-batch">${batchOptions}</select>`
              : `<div class="notice notice-warn">${esc(t('capture_no_batch'))}</div>`}
          </div>
          <div class="field">
            <label for="capture-note">${esc(t('note'))}</label>
            <input id="capture-note" maxlength="1000" value="${esc(state.capture.note)}" placeholder="${esc(localized('例如：北侧样带，清理后分拣', 'e.g. north transect, post-sort'))}">
          </div>
        </div>
        ${selectedBatch ? `
          <div class="row wrap small muted">
            <span>${esc(formatDate(selectedBatch.surveyed_at))}</span>
            <span>·</span>
            <span>${esc(localized('面积', 'Area'))}: ${selectedBatch.area_m2 ? `${selectedBatch.area_m2} m²` : esc(t('unknown'))}</span>
            <span>·</span>
            <span>${esc(localized('时长', 'Duration'))}: ${selectedBatch.duration_min ? `${selectedBatch.duration_min} min` : esc(t('unknown'))}</span>
            <span>·</span>
            <span>${esc(localized('已有', 'Archived'))}: ${selectedBatchCount?.total ?? 0}</span>
          </div>
        ` : ''}
      </section>

      ${batches.length ? `
        <div class="capture-layout">
          <section class="card">
            <div class="row between wrap">
              <div><h2 style="margin:0">${esc(t('capture_photo'))}</h2><p class="muted small" style="margin:4px 0 0">${esc(localized('拍照先进入本机离线队列；完整原图不会被裁切或覆盖。', 'Photos enter the local offline queue first; full originals are never cropped or overwritten.'))}</p></div>
              <div class="btn-row">
                <button class="btn btn-sm btn-secondary" data-capture-grid>${esc(t(state.capture.gridMode ? 'capture_nine_disable' : 'capture_nine_enable'))}</button>
              </div>
            </div>
            <div class="capture-actions">
              <label class="capture-action ${state.capture.processing ? 'hidden' : ''}">
                <div><strong>${esc(t('capture_photo'))}</strong><span>${esc(localized('调用手机后置相机', 'Open the phone rear camera'))}</span></div>
                <span class="badge badge-ocean">capture=environment</span>
                <input id="capture-camera" class="sr-only" type="file" accept="image/*" capture="environment">
              </label>
              <label class="capture-action ${state.capture.processing ? 'hidden' : ''}">
                <div><strong>${esc(t('capture_upload'))}</strong><span>${esc(localized('一次选择多张分拣照片', 'Select multiple sorted-item photos'))}</span></div>
                <span class="badge badge-ocean">JPEG · PNG · WebP</span>
                <input id="capture-files" class="sr-only" type="file" accept="image/*" multiple>
              </label>
            </div>
            ${state.capture.processing ? `<div class="notice">${esc(t('capture_processing'))}</div>` : ''}

            <div class="divider"></div>
            <div class="row between wrap">
              <div><strong>${esc(t('capture_nine_title'))}</strong><p class="muted small" style="margin:4px 0 0">${esc(t('capture_nine_text'))}</p></div>
              ${state.capture.gridMode ? `<span class="badge badge-dark">${esc(localized('单张原图 · 自动 3×3', 'One original · automatic 3×3'))}</span>` : ''}
            </div>
            ${state.capture.gridMode ? `<div class="grid-nine">${gridHtml}</div>` : ''}
          </section>

          <aside class="stack">
            <section class="panel">
              <div class="panel-head">
                <h2>${esc(t('capture_outbox_title'))}</h2>
                <button class="btn btn-sm btn-primary" id="sync-outbox" ${state.syncing || !state.outbox.length ? 'disabled' : ''}>${esc(state.syncing ? t('capture_syncing') : t('capture_sync_now'))}</button>
              </div>
              <div class="panel-body">
                <div class="notice ${navigator.onLine ? '' : 'notice-warn'}" style="margin-bottom:12px">
                  <strong>${esc(navigator.onLine ? t('online') : t('offline'))}</strong>
                  <p>${esc(localized(`本机队列 ${state.outbox.length} 张。同步时按 clientId 与 SHA-256 幂等去重。`, `${state.outbox.length} photo(s) in the local queue. Sync is idempotent by clientId and SHA-256.`))}</p>
                </div>
                ${state.outbox.length ? `<div class="queue-list">${state.outbox.map((row) => {
                  const warnings = [...(row.quality?.warnings || [])];
                  if (row.quality?.duplicateHint) warnings.push('duplicate');
                  return `
                    <article class="queue-item">
                      <img data-outbox-preview="${esc(row.id)}" alt="">
                      <div>
                        <strong class="small">${esc(row.filename || row.id)}</strong>
                        <div class="small muted">${esc(formatDate(row.capturedAt))}${row.kind === 'grid' ? ` · ${esc(localized('九宫格完整原图', 'Full 3×3 source'))}` : ''}</div>
                        <div class="quality-list">${warnings.map((warning) => `<span class="badge badge-unable">${esc(warningLabel(warning))}</span>`).join('')}</div>
                        <div class="small ${row.status === 'failed' ? 'strong' : 'muted'}" style="${row.status === 'failed' ? 'color:var(--red)' : ''}">${esc(row.status === 'failed' ? `${t('capture_failed')}: ${row.lastError || ''}` : row.status === 'uploaded' ? t('capture_synced') : t('capture_queued'))}</div>
                      </div>
                      <span class="badge ${row.status === 'failed' ? 'badge-withdrawn' : 'badge-unclassified'}">${esc(row.status === 'failed' ? t('capture_failed') : formatBytes(row.size))}</span>
                    </article>
                  `;
                }).join('')}</div>` : `<div class="empty-state"><h3>${esc(t('capture_outbox_title'))}</h3><p>${esc(t('capture_empty'))}</p></div>`}
              </div>
            </section>
            <section class="panel">
              <div class="panel-head"><h2>${esc(t('capture_quality_title'))}</h2></div>
              <div class="panel-body stack-sm small muted">
                <p style="margin:0">${esc(localized('清晰度、亮度、边缘密度和 dHash 只提示质量风险，不自动删除或拒绝证据。', 'Sharpness, brightness, edge density and dHash only flag risk; they never delete or reject evidence.'))}</p>
                <p style="margin:0">${esc(t('delete_none'))}</p>
              </div>
            </section>
          </aside>
        </div>
      ` : ''}

      <details class="card" style="margin-top:20px" ${batches.length ? '' : 'open'}>
        <summary style="cursor:pointer;font-weight:700">${esc(t('batch_create'))}</summary>
        <form id="batch-form" class="stack" style="margin-top:16px">
          <div class="form-grid cols-3">
            <div class="field"><label>${esc(t('batch_code'))}</label><input name="code" required maxlength="40" value="${esc(nowCode)}"></div>
            <div class="field span-2"><label>${esc(t('batch_area'))}</label><input name="areaName" required maxlength="160" placeholder="${esc(localized('例如：东岸 3 号样带', 'e.g. East shore transect 3'))}"></div>
            <div class="field"><label>${esc(t('batch_date'))}</label><input name="surveyedAt" type="datetime-local" required value="${esc(toLocalDateTimeInput())}"></div>
            <div class="field"><label>${esc(t('batch_area_m2'))}</label><input name="areaM2" type="number" min="0" step="0.01"></div>
            <div class="field"><label>${esc(t('batch_duration'))}</label><input name="durationMin" type="number" min="0" step="1"></div>
            <div class="field"><label>${esc(t('batch_lat'))}</label><input name="latitude" type="number" min="-90" max="90" step="any"></div>
            <div class="field"><label>${esc(t('batch_lon'))}</label><input name="longitude" type="number" min="-180" max="180" step="any"></div>
            <div class="field span-all"><label>${esc(t('batch_notes'))}</label><textarea name="notes" maxlength="1000"></textarea></div>
          </div>
          <div><button class="btn btn-primary" type="submit">${esc(t('batch_create'))}</button></div>
        </form>
      </details>
    </main>
  `;

  for (const image of appRoot.querySelectorAll('[data-outbox-preview]')) {
    const row = state.outbox.find((entry) => entry.id === image.dataset.outboxPreview);
    if (row?.blob) setBlobImage(image, row.blob);
  }
  appRoot.querySelector('#capture-batch')?.addEventListener('change', (event) => {
    state.capture.batchId = event.target.value || null;
    if (state.capture.batchId) localStorage.setItem('tidetrace.batchId', state.capture.batchId);
    else localStorage.removeItem('tidetrace.batchId');
    renderCapture().catch(handleError);
  });
  appRoot.querySelector('#capture-note')?.addEventListener('input', (event) => {
    state.capture.note = event.target.value;
  });
  appRoot.querySelector('[data-capture-grid]')?.addEventListener('click', () => {
    state.capture.gridMode = !state.capture.gridMode;
    renderCapture().catch(handleError);
  });
  appRoot.querySelector('#capture-camera')?.addEventListener('change', (event) => {
    queueCapturedFiles(event.target.files).catch(handleError);
  });
  appRoot.querySelector('#capture-files')?.addEventListener('change', (event) => {
    queueCapturedFiles(event.target.files).catch(handleError);
  });
  appRoot.querySelector('#sync-outbox')?.addEventListener('click', () => {
    syncOutbox().catch(handleError);
  });
  appRoot.querySelector('#batch-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = event.submitter;
    button.disabled = true;
    const form = Object.fromEntries(new FormData(event.currentTarget));
    try {
      const result = await api(`/projects/${encodeURIComponent(state.projectId)}/batches`, {
        method: 'POST',
        body: form
      });
      state.capture.batchId = result.batch.id;
      localStorage.setItem('tidetrace.batchId', state.capture.batchId);
      await loadProjectData();
      toast(t('toast_saved'), 'success');
      await renderCapture();
    } catch (error) {
      handleError(error);
      button.disabled = false;
    }
  });
}

async function queueCapturedFiles(fileList) {
  const files = [...(fileList || [])].filter((file) => file.type.startsWith('image/'));
  if (!files.length) return;
  if (!state.capture.batchId) {
    toast(t('capture_no_batch'), 'error');
    return;
  }
  if (state.capture.gridMode) {
    if (files.length > 1) toast(localized('九宫格模式每次只处理一张采样底纸照片。', 'Grid mode processes one sampling-sheet photo at a time.'), 'error');
    await beginGridCapture(files[0]).catch(handleError);
    return;
  }
  state.capture.processing = true;
  await renderCapture();
  const existingBatch = state.outbox.filter((row) => row.batchId === state.capture.batchId && row.quality?.dHash);
  for (const file of files) {
    try {
      const sha256 = await sha256Blob(file);
      const quality = await analyzeImage(file);
      const near = existingBatch
        .map((row) => ({ row, distance: hammingDistance(quality.dHash, row.quality.dHash) }))
        .filter((entry) => entry.distance <= 6)
        .sort((left, right) => left.distance - right.distance)[0];
      if (near) quality.duplicateHint = { distance: near.distance, clientId: near.row.id };
      const capturedAt = new Date().toISOString();
      const clientId = `cli_${sha256.slice(0, 16)}_${crypto.randomUUID()}`;
      const entry = {
        id: clientId,
        clientId,
        projectId: state.projectId,
        batchId: state.capture.batchId,
        filename: file.name || `photo-${capturedAt}.jpg`,
        mime: file.type || 'image/jpeg',
        size: file.size,
        sha256,
        capturedAt,
        note: state.capture.note || '',
        quality,
        blob: file,
        status: 'queued',
        createdAt: capturedAt
      };
      await putOutbox(entry);
      existingBatch.push(entry);
      state.outbox.push(entry);
    } catch (error) {
      toast(`${file.name}: ${error.message}`, 'error');
    }
  }
  state.outbox = await getOutbox(state.projectId).catch(() => state.outbox);
  state.capture.processing = false;
  await renderCapture();
  if (navigator.onLine) await syncOutbox();
}

async function syncOutbox() {
  if (state.syncing || !navigator.onLine || !state.projectId) return;
  state.syncing = true;
  if (state.route.page === 'capture') await renderCapture();
  let uploaded = 0;
  try {
    state.outbox = await getOutbox(state.projectId);
    for (const entry of state.outbox) {
      try {
        if (entry.kind === 'grid') {
          const result = await api(`/projects/${encodeURIComponent(state.projectId)}/items/grid`, {
            method: 'POST',
            headers: {
              'content-type': entry.mime || 'application/octet-stream',
              'x-tidetrace-meta': base64UrlJson({
                clientId: entry.clientId,
                batchId: entry.batchId,
                filename: entry.filename,
                mime: entry.mime,
                sha256: entry.sha256,
                capturedAt: entry.capturedAt,
                note: entry.note,
                quality: entry.quality,
                grid: entry.grid
              })
            },
            body: entry.blob
          });
          if (!result.duplicate) {
            for (const item of result.items || []) {
              const media = (entry.gridMedia || []).find((cell) => Number(cell.slot) === Number(item.grid_slot));
              if (!media?.blob) continue;
              try {
                await api(`/items/${encodeURIComponent(item.id)}/corrected`, {
                  method: 'POST',
                  headers: { 'content-type': 'image/jpeg' },
                  body: media.blob
                });
                const thumbnail = await makeThumbnail(media.blob);
                await api(`/items/${encodeURIComponent(item.id)}/thumbnail`, {
                  method: 'POST',
                  headers: { 'content-type': 'image/jpeg' },
                  body: thumbnail
                });
              } catch {
                // The full original and cell coordinates are already durable. A
                // derived crop failure is visible in the archive and can be retried.
              }
            }
            toast(`${result.items?.length || 0} ${localized('件九宫格证据已建档', 'grid evidence item(s) archived')}`, 'success');
          } else {
            toast(t('capture_duplicate_server'), '');
          }
          await deleteOutbox(entry.id);
          uploaded += 1;
          continue;
        }
        const meta = {
          clientId: entry.clientId,
          batchId: entry.batchId,
          filename: entry.filename,
          mime: entry.mime,
          sha256: entry.sha256,
          capturedAt: entry.capturedAt,
          gridSlot: entry.gridSlot,
          note: entry.note,
          quality: entry.quality
        };
        const result = await api(`/projects/${encodeURIComponent(state.projectId)}/items/upload`, {
          method: 'POST',
          headers: {
            'content-type': entry.mime || 'application/octet-stream',
            'x-tidetrace-meta': base64UrlJson(meta)
          },
          body: entry.blob
        });
        if (!result.duplicate && result.item?.id) {
          try {
            const thumbnail = await makeThumbnail(entry.blob);
            await api(`/items/${encodeURIComponent(result.item.id)}/thumbnail`, {
              method: 'POST',
              headers: { 'content-type': 'image/jpeg' },
              body: thumbnail
            });
          } catch {
            // The immutable original is already archived; thumbnail failure is non-fatal.
          }
          toast(t('capture_item_archived', { code: result.item.item_code }), 'success');
        } else if (result.duplicate) {
          toast(t('capture_duplicate_server'), '');
        }
        await deleteOutbox(entry.id);
        uploaded += 1;
      } catch (error) {
        if (error instanceof ApiError && error.status === 0) break;
        const failed = { ...entry, status: 'failed', lastError: error.message };
        await putOutbox(failed).catch(() => {});
      }
    }
  } finally {
    state.outbox = await getOutbox(state.projectId).catch(() => []);
    state.syncing = false;
    if (uploaded) {
      try {
        await loadProjectData();
      } catch {
        // SSE will reconcile later.
      }
    }
    if (state.route.page === 'capture') await renderCapture();
  }
}

function gridDraftMetadata(draft) {
  return {
    schemaVersion: 'tidetrace-grid-v1',
    markerSpec: draft.detection.markerSpec || 'tidetrace-four-squares-v1',
    corners: draft.corners,
    rectified: draft.plan.rectified,
    detection: {
      ...draft.plan.detection,
      confidence: draft.detection.confidence ?? 0,
      manualAdjusted: draft.manualAdjusted === true
    },
    cells: draft.plan.cells.map((cell) => ({
      slot: cell.slot,
      row: cell.row,
      column: cell.column,
      status: cell.status,
      occupied: draft.overrides[cell.slot] ?? cell.occupied,
      polygon: cell.polygon,
      bbox: cell.bbox,
      rectifiedRect: cell.rectifiedRect,
      quality: cell.quality
    }))
  };
}

function drawGridEditorCanvas(draft) {
  const canvas = modalRoot.querySelector('#grid-editor-canvas');
  if (!canvas || !draft.bitmap) return;
  const context = canvas.getContext('2d');
  const width = canvas.width;
  const height = canvas.height;
  context.clearRect(0, 0, width, height);
  context.drawImage(draft.bitmap, 0, 0, width, height);
  const pointAt = (u, v) => {
    const topX = draft.corners[0].x + (draft.corners[1].x - draft.corners[0].x) * u;
    const topY = draft.corners[0].y + (draft.corners[1].y - draft.corners[0].y) * u;
    const bottomX = draft.corners[3].x + (draft.corners[2].x - draft.corners[3].x) * u;
    const bottomY = draft.corners[3].y + (draft.corners[2].y - draft.corners[3].y) * u;
    return {
      x: (topX + (bottomX - topX) * v) * width,
      y: (topY + (bottomY - topY) * v) * height
    };
  };
  context.save();
  context.strokeStyle = '#36c9bf';
  context.lineWidth = Math.max(2, width / 360);
  context.beginPath();
  const first = pointAt(0, 0);
  context.moveTo(first.x, first.y);
  for (const [u, v] of [[1, 0], [1, 1], [0, 1]]) {
    const point = pointAt(u, v);
    context.lineTo(point.x, point.y);
  }
  context.closePath();
  context.stroke();
  context.strokeStyle = 'rgba(255,255,255,.92)';
  context.lineWidth = Math.max(1.5, width / 520);
  for (const fraction of draft.cuts.slice(0, 2)) {
    context.beginPath();
    const start = pointAt(fraction, 0);
    const end = pointAt(fraction, 1);
    context.moveTo(start.x, start.y);
    context.lineTo(end.x, end.y);
    context.stroke();
  }
  for (const fraction of draft.cuts.slice(2, 4)) {
    context.beginPath();
    const start = pointAt(0, fraction);
    const end = pointAt(1, fraction);
    context.moveTo(start.x, start.y);
    context.lineTo(end.x, end.y);
    context.stroke();
  }
  context.restore();
  modalRoot.querySelectorAll('[data-grid-corner]').forEach((handle) => {
    const point = draft.corners[Number(handle.dataset.gridCorner)];
    handle.style.left = `${point.x * 100}%`;
    handle.style.top = `${point.y * 100}%`;
  });
  modalRoot.querySelectorAll('[data-grid-cut]').forEach((handle) => {
    const index = Number(handle.dataset.gridCut);
    if (index < 2) {
      handle.style.left = `${draft.cuts[index] * 100}%`;
      handle.style.top = '50%';
    } else {
      handle.style.left = '50%';
      handle.style.top = `${draft.cuts[index] * 100}%`;
    }
  });
}

function gridCellCardsHtml(draft) {
  if (!draft.plan) return '<div class="notice">正在校正透视并分析九个格位…</div>';
  return draft.plan.cells.map((cell) => {
    const occupied = draft.overrides[cell.slot] ?? cell.occupied;
    const statusText = cell.status === 'empty'
      ? localized('可能为空', 'probably empty')
      : cell.status === 'abnormal'
        ? localized('异常，保留证据', 'abnormal, retain evidence')
        : localized('正常', 'normal');
    return `
      <label class="grid-cell-review ${occupied ? 'is-included' : ''}">
        <img data-grid-cell-preview="${cell.slot}" alt="">
        <span>
          <strong>${esc(t('capture_grid_slot', { slot: cell.slot }))}</strong>
          <small>${esc(statusText)}</small>
        </span>
        <input type="checkbox" data-grid-cell-toggle="${cell.slot}" ${occupied ? 'checked' : ''}>
      </label>
    `;
  }).join('');
}

function hydrateGridCellPreviews() {
  const draft = state.capture.gridDraft;
  if (!draft?.plan) return;
  modalRoot.querySelectorAll('[data-grid-cell-preview]').forEach((image) => {
    const cell = draft.plan.cells.find((entry) => entry.slot === Number(image.dataset.gridCellPreview));
    if (!cell?.previewBlob) return;
    const url = URL.createObjectURL(cell.previewBlob);
    state.transientUrls.add(url);
    image.src = url;
  });
}

function refreshGridEditorDom() {
  const draft = state.capture.gridDraft;
  if (!draft) return;
  const cards = modalRoot.querySelector('#grid-cell-review-grid');
  const status = modalRoot.querySelector('#grid-editor-status');
  const save = modalRoot.querySelector('#grid-editor-save');
  if (cards) {
    cards.innerHTML = gridCellCardsHtml(draft);
    hydrateGridCellPreviews();
    modalRoot.querySelectorAll('[data-grid-cell-toggle]').forEach((input) => {
      input.addEventListener('change', () => {
        draft.overrides[Number(input.dataset.gridCellToggle)] = input.checked;
        input.closest('.grid-cell-review')?.classList.toggle('is-included', input.checked);
      });
    });
  }
  if (status) {
    status.textContent = draft.planBusy
      ? localized('边界已改变，正在重新校正格位…', 'Boundaries changed; recalculating cells…')
      : draft.detection.detected
        ? localized(`已确认 4 个定位标记，置信信号 ${(draft.detection.confidence * 100).toFixed(0)}%。可拖动四角校正底纸，或拖动四条内部线调整九宫格边界。`, `Four fiducials confirmed, confidence signal ${(draft.detection.confidence * 100).toFixed(0)}%. Drag the corners to align the mat, or the four internal lines to adjust cell boundaries.`)
        : localized('未确认四个定位标记。请先按采样底纸印刷规范摆放，或拖动四角校正底纸、拖动内部线调整格位；系统不会把低置信度当作自动成功。', 'Four fiducials were not confirmed. Use the printed mat, align the four corners, and adjust the internal lines as needed; low confidence is never reported as automatic success.');
  }
  if (save) save.disabled = Boolean(draft.planBusy || !draft.plan);
}

async function recomputeGridDraft(draft) {
  const token = ++draft.planToken;
  draft.planBusy = true;
  refreshGridEditorDom();
  try {
    const plan = await planGridCapture(draft.file, draft.corners, {
      ...draft.detection,
      method: draft.manualAdjusted ? 'browser_fiducial_plus_manual_corners_v1' : draft.detection.method,
      manualAdjusted: draft.manualAdjusted
    }, draft.cuts);
    if (token !== draft.planToken || state.capture.gridDraft !== draft) return;
    draft.plan = plan;
  } catch (error) {
    if (token !== draft.planToken || state.capture.gridDraft !== draft) return;
    draft.plan = null;
    toast(error.message, 'error');
  } finally {
    if (token === draft.planToken && state.capture.gridDraft === draft) {
      draft.planBusy = false;
      refreshGridEditorDom();
      drawGridEditorCanvas(draft);
    }
  }
}

function openGridEditor(draft) {
  state.capture.gridDraft = draft;
  openModal(`
    <section class="modal wide" role="dialog" aria-modal="true" aria-label="${esc(t('capture_nine_title'))}">
      <div class="modal-head">
        <div><h2>${esc(t('capture_nine_title'))}</h2><p class="small muted" style="margin:3px 0 0">${esc(localized('系统保留完整原图；透视校正和切图都是可追溯派生结果。', 'The complete original is preserved; rectification and crops are traceable derivatives.'))}</p></div>
        <button class="icon-btn" data-modal-close aria-label="Close">×</button>
      </div>
      <div class="modal-body">
        <div class="notice ${draft.detection.detected ? '' : 'notice-warn'}" id="grid-editor-status"></div>
        <div class="grid-editor-layout">
          <div class="grid-editor-stage" id="grid-editor-stage">
            <canvas id="grid-editor-canvas" width="900" height="${Math.max(360, Math.round(900 * draft.imageHeight / draft.imageWidth))}"></canvas>
            ${[0, 1, 2, 3].map((index) => `<button class="corner-handle" data-grid-corner="${index}" aria-label="Corner ${index + 1}"></button>`).join('')}
            ${[0, 1, 2, 3].map((index) => `<button class="grid-cut-handle ${index < 2 ? 'vertical' : 'horizontal'}" data-grid-cut="${index}" aria-label="Grid split line ${index + 1}"></button>`).join('')}
          </div>
          <div>
            <div class="row between"><strong>${esc(localized('自动判断与人工覆盖', 'Automatic checks and human override'))}</strong><a class="small" href="/sampling-mat.svg" download>${esc(localized('下载标准采样底纸', 'Download sampling mat'))}</a></div>
            <div class="grid-cell-review-grid" id="grid-cell-review-grid">${gridCellCardsHtml(draft)}</div>
            <p class="small muted" style="margin:10px 0 0">${esc(localized('四条内部线可分别移动，允许非均匀九宫格。空白判断只是视觉提示；取消勾选可排除空格，勾选可补录。异常格位默认保留。', 'Move the four internal lines independently for a non-uniform grid. Empty-slot decisions are visual hints: uncheck to exclude a blank or check to recover one. Abnormal cells are retained by default.'))}</p>
          </div>
        </div>
      </div>
      <div class="modal-foot">
        <button class="btn btn-secondary" type="button" id="grid-editor-reset">${esc(localized('恢复自动四角', 'Reset detected corners'))}</button>
        <button class="btn btn-secondary" data-modal-close type="button">${esc(localized('取消', 'Cancel'))}</button>
        <button class="btn btn-primary" type="button" id="grid-editor-save" disabled>${esc(localized('确认边界并加入离线队列', 'Confirm boundaries and queue'))}</button>
      </div>
    </section>
  `);
  drawGridEditorCanvas(draft);
  refreshGridEditorDom();
  let dragIndex = null;
  let dragKind = null;
  const stage = modalRoot.querySelector('#grid-editor-stage');
  modalRoot.querySelectorAll('[data-grid-corner], [data-grid-cut]').forEach((handle) => {
    handle.addEventListener('pointerdown', (event) => {
      dragKind = handle.hasAttribute('data-grid-corner') ? 'corner' : 'cut';
      dragIndex = Number(handle.dataset.gridCorner ?? handle.dataset.gridCut);
      handle.setPointerCapture?.(event.pointerId);
      event.preventDefault();
    });
  });
  const move = (event) => {
    if (!dragKind || dragIndex == null || !stage) return;
    const rect = stage.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const y = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
    if (dragKind === 'corner') {
      draft.corners[dragIndex] = { x: Number(x.toFixed(6)), y: Number(y.toFixed(6)) };
    } else if (dragIndex < 2) {
      const minimum = dragIndex === 0 ? 0.15 : Math.max(0.15, draft.cuts[0] + 0.12);
      const maximum = dragIndex === 0 ? Math.min(0.85, draft.cuts[1] - 0.12) : 0.85;
      draft.cuts[dragIndex] = Number(Math.min(maximum, Math.max(minimum, x)).toFixed(6));
    } else {
      const minimum = dragIndex === 2 ? 0.15 : Math.max(0.15, draft.cuts[2] + 0.12);
      const maximum = dragIndex === 2 ? Math.min(0.85, draft.cuts[3] - 0.12) : 0.85;
      draft.cuts[dragIndex] = Number(Math.min(maximum, Math.max(minimum, y)).toFixed(6));
    }
    draft.manualAdjusted = true;
    drawGridEditorCanvas(draft);
  };
  const stop = () => {
    if (!dragKind || dragIndex == null) return;
    dragKind = null;
    dragIndex = null;
    recomputeGridDraft(draft).catch(handleError);
  };
  stage?.addEventListener('pointermove', move);
  stage?.addEventListener('pointerup', stop);
  stage?.addEventListener('pointercancel', stop);
  modalRoot.querySelector('#grid-editor-reset')?.addEventListener('click', () => {
    draft.corners = (draft.initialCorners || draft.detection.corners).map((point) => ({ ...point }));
    draft.cuts = [...(draft.initialCuts || DEFAULT_GRID_CUTS)];
    draft.manualAdjusted = false;
    drawGridEditorCanvas(draft);
    recomputeGridDraft(draft).catch(handleError);
  });
  modalRoot.querySelector('#grid-editor-save')?.addEventListener('click', () => {
    saveGridDraft(draft).catch(handleError);
  });
  recomputeGridDraft(draft).catch(handleError);
}

async function beginGridCapture(file) {
  if (!file || !state.capture.batchId) return;
  state.capture.processing = true;
  await renderCapture();
  try {
    const [detection, quality, sha256, bitmap] = await Promise.all([
      detectGridSheet(file),
      analyzeImage(file),
      sha256Blob(file),
      createImageBitmap(file)
    ]);
    const capturedAt = new Date().toISOString();
    const clientId = `grid_${sha256.slice(0, 16)}_${crypto.randomUUID()}`;
    const draft = {
      file,
      bitmap,
      imageWidth: bitmap.width,
      imageHeight: bitmap.height,
      filename: file.name || `grid-${capturedAt}.jpg`,
      mime: file.type || 'image/jpeg',
      size: file.size,
      sha256,
      quality,
      capturedAt,
      clientId,
      detection,
      initialCorners: detection.corners.map((point) => ({ ...point })),
      corners: detection.corners.map((point) => ({ ...point })),
      initialCuts: [...DEFAULT_GRID_CUTS],
      cuts: [...DEFAULT_GRID_CUTS],
      manualAdjusted: false,
      overrides: {},
      plan: null,
      planBusy: true,
      planToken: 0
    };
    state.capture.processing = false;
    await renderCapture();
    openGridEditor(draft);
  } catch (error) {
    state.capture.processing = false;
    await renderCapture();
    throw error;
  }
}

async function saveGridDraft(draft) {
  if (!draft.plan || draft.planBusy) return;
  const grid = gridDraftMetadata(draft);
  if (!grid.cells.some((cell) => cell.occupied)) {
    toast(localized('至少需要保留一个格位。', 'Keep at least one occupied cell.'), 'error');
    return;
  }
  const entry = {
    id: draft.clientId,
    clientId: draft.clientId,
    kind: 'grid',
    projectId: state.projectId,
    batchId: state.capture.batchId,
    filename: draft.filename,
    mime: draft.mime,
    size: draft.size,
    sha256: draft.sha256,
    capturedAt: draft.capturedAt,
    note: state.capture.note || '',
    quality: draft.quality,
    grid,
    gridMedia: draft.plan.cells.map((cell) => ({ slot: cell.slot, blob: cell.previewBlob })),
    blob: draft.file,
    status: 'queued',
    createdAt: draft.capturedAt
  };
  await putOutbox(entry);
  draft.bitmap?.close?.();
  state.capture.gridDraft = null;
  closeModal();
  toast(`${grid.cells.filter((cell) => cell.occupied).length} ${localized('个格位已写入离线队列', 'cell(s) queued locally')}`, 'success');
  await renderCapture();
  if (navigator.onLine) await syncOutbox();
}

function closeModal() {
  modalRoot.innerHTML = '';
}

function openModal(content) {
  modalRoot.innerHTML = `<div class="modal-backdrop" data-modal-backdrop>${content}</div>`;
  modalRoot.querySelector('[data-modal-backdrop]')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeModal();
  });
  modalRoot.querySelectorAll('[data-modal-close]').forEach((button) => button.addEventListener('click', closeModal));
}

function lockActiveModal() {
  const surface = modalRoot.querySelector('.drawer, .modal');
  if (!surface) return null;
  const previousBusy = surface.getAttribute('aria-busy');
  surface.inert = true;
  surface.setAttribute('aria-busy', 'true');
  return { surface, previousBusy };
}

function unlockActiveModal(lock) {
  if (!lock?.surface?.isConnected) return;
  lock.surface.inert = false;
  if (lock.previousBusy === null) lock.surface.removeAttribute('aria-busy');
  else lock.surface.setAttribute('aria-busy', lock.previousBusy);
}

function decisionLabel(decision) {
  if (decision === 'confirmed') return localized('已确认', 'Confirmed');
  if (decision === 'excluded') return localized('已排除', 'Excluded');
  if (decision === 'uncertain') return t('state_unable_to_determine');
  if (decision === 'excluded_all') return localized('均不匹配', 'None match');
  return decision;
}

function renderSearchTimeline(candidates) {
  if (!candidates.length) return `<div class="empty-state">${esc(t('search_timeline_empty'))}</div>`;
  const groups = new Map();
  for (const candidate of candidates) {
    const day = String(candidate.capturedAt || '').slice(0, 10) || t('unknown');
    groups.set(day, (groups.get(day) || 0) + 1);
  }
  const rows = [...groups.entries()].sort(([left], [right]) => right.localeCompare(left));
  const max = Math.max(1, ...rows.map(([, count]) => count));
  return `<div class="timeline-chart">${rows.map(([day, count]) => `
    <div class="timeline-row">
      <span class="mono">${esc(day)}</span>
      <div class="timeline-track"><div class="timeline-bar" style="width:${(count / max) * 100}%"></div></div>
      <strong>${count}</strong>
    </div>
  `).join('')}</div>`;
}

function renderSearchLocations(candidates) {
  const counts = new Map();
  for (const candidate of candidates) {
    const area = candidate.areaName || t('unknown');
    counts.set(area, (counts.get(area) || 0) + 1);
  }
  if (!counts.size) return `<div class="empty-state">${esc(t('search_location_spread'))}</div>`;
  return `<div class="row wrap">${[...counts.entries()].sort((left, right) => right[1] - left[1]).map(([area, count]) =>
    `<span class="badge badge-ocean">${esc(area)} · ${count}</span>`
  ).join('')}</div>`;
}

function selectedSearchCandidate(job) {
  const candidates = job?.result?.candidates || [];
  if (!candidates.length) {
    state.search.candidateId = null;
    return null;
  }
  let current = candidates.find((candidate) => candidate.itemId === state.search.candidateId);
  if (!current) {
    const feedbackIds = new Set((job.feedback || []).filter((entry) => entry.itemId).map((entry) => entry.itemId));
    current = candidates.find((candidate) => !feedbackIds.has(candidate.itemId)) || candidates[0];
    state.search.candidateId = current.itemId;
  }
  return current;
}

function filteredSearchCandidates(job) {
  const candidates = job?.result?.candidates || [];
  const feedbackIds = new Set((job.feedback || []).filter((entry) => entry.itemId).map((entry) => entry.itemId));
  const favoriteIds = new Set((job.favorites || []).map((entry) => entry.itemId));
  if (state.search.candidateFilter === 'pending') return candidates.filter((candidate) => !feedbackIds.has(candidate.itemId));
  if (state.search.candidateFilter === 'reviewed') return candidates.filter((candidate) => feedbackIds.has(candidate.itemId));
  if (state.search.candidateFilter === 'favorite') return candidates.filter((candidate) => favoriteIds.has(candidate.itemId));
  return candidates;
}

function searchTransformStyle() {
  const zoom = Math.max(1, Math.min(4, Number(state.search.zoom) || 1));
  return `translate(${state.search.panX}px, ${state.search.panY}px) scale(${zoom})`;
}

function renderSearchCandidates(job) {
  const result = job.result;
  if (!result || !result.candidates) return '';
  const candidates = result.candidates;
  const current = selectedSearchCandidate(job);
  const feedbackByItem = new Map();
  for (const entry of job.feedback || []) {
    if (entry.itemId) feedbackByItem.set(entry.itemId, entry);
  }
  const favoriteIds = new Set((job.favorites || []).map((entry) => entry.itemId));
  const excludedAll = (job.feedback || []).some((entry) => entry.decision === 'excluded_all');
  const reviewer = canReview();
  const queryUrl = state.search.queryPreviewUrl || job.queryImageUrl || '';
  const currentFeedback = current ? feedbackByItem.get(current.itemId) : null;
  const currentFavorite = current ? favoriteIds.has(current.itemId) : false;
  const currentIndex = current ? candidates.findIndex((entry) => entry.itemId === current.itemId) : -1;
  const coverageWarning = result.completeIndex
    ? ''
    : `<div class="notice notice-warn">${esc(t('search_incomplete', { indexed: result.indexedArchiveItems, expected: result.expectedArchiveItems }))}</div>`;
  let score = localized('无候选分数', 'No candidate score');
  if (result.scoreSummary) {
    score = result.scoreSummary.twentieth != null
      ? t('search_score_summary', {
          top: Number(result.scoreSummary.top).toFixed(3),
          twentieth: Number(result.scoreSummary.twentieth).toFixed(3)
        })
      : t('search_score_summary_short', {
          top: Number(result.scoreSummary.top).toFixed(3),
          count: candidates.length
        });
  }
  const transformed = esc(searchTransformStyle());
  const layer = (role, label, url) => `
    <div class="compare-pane compare-pane-${role}" data-image-role="${role}">
      <div class="compare-pane-label">${esc(label)}</div>
      <div class="compare-image-transform" style="transform:${transformed}"><img src="${esc(url)}" alt="${esc(label)}" draggable="false"></div>
    </div>`;
  const compareStage = state.search.compareMode === 'slide'
    ? `<div class="slide-compare" style="--split:${state.search.split}">
        <div class="slide-layer slide-query"><div class="compare-image-transform" data-image-role="query" style="transform:${transformed}"><img src="${esc(queryUrl)}" alt="${esc(t('search_query_detail'))}" draggable="false"></div></div>
        <div class="slide-layer slide-candidate"><div class="compare-image-transform" data-image-role="candidate" style="transform:${transformed}"><img src="${esc(current?.imageUrl || '')}" alt="${esc(current?.itemCode || '')}" draggable="false"></div></div>
        <div class="slide-divider" aria-hidden="true"><span></span></div>
        <input class="slide-range" type="range" min="10" max="90" step="1" value="${state.search.split}" aria-label="${esc(t('search_compare_slide'))}">
        <span class="slide-caption slide-caption-left">${esc(t('search_query_detail'))}</span>
        <span class="slide-caption slide-caption-right">${esc(t('search_match_details'))}</span>
      </div>`
    : `<div class="side-compare">${layer('query', t('search_query_detail'), queryUrl)}${layer('candidate', current ? `${current.itemCode} · ${Number(current.similarity).toFixed(3)}` : t('search_match_details'), current?.imageUrl || '')}</div>`;
  const scoreWidth = current ? Math.max(0, Math.min(100, Number(current.similarity) * 100)) : 0;
  const visible = filteredSearchCandidates(job);
  const selectedCount = state.search.selectedIds.size;
  const filmstrip = candidates.length ? `
    <section class="filmstrip-section">
      <div class="filmstrip-tools">
        <div class="row wrap">
          <label class="compact-field"><span>${esc(t('search_filter'))}</span>
            <select id="search-candidate-filter">
              ${['all', 'pending', 'reviewed', 'favorite'].map((value) => `<option value="${value}" ${state.search.candidateFilter === value ? 'selected' : ''}>${esc(t(`search_filter_${value === 'reviewed' ? 'reviewed' : value}`))}</option>`).join('')}
            </select>
          </label>
          <span class="small muted">${esc(t('search_shortcuts'))}</span>
        </div>
        ${reviewer && selectedCount ? `<div class="bulk-actions">
          <span class="badge">${esc(t('search_selected', { count: selectedCount }))}</span>
          <button class="btn btn-sm btn-secondary" data-bulk-decision="excluded">${esc(t('search_batch_exclude'))}</button>
          <button class="btn btn-sm btn-secondary" data-bulk-decision="uncertain">${esc(t('search_batch_uncertain'))}</button>
          <button class="btn btn-sm btn-quiet" data-clear-bulk>${esc(t('cancel'))}</button>
        </div>` : ''}
      </div>
      <div class="candidate-filmstrip" role="listbox" aria-label="${esc(t('search_result_title'))}">
        ${visible.map((candidate) => {
          const rank = candidates.findIndex((entry) => entry.itemId === candidate.itemId) + 1;
          const feedback = feedbackByItem.get(candidate.itemId);
          const isCurrent = current?.itemId === candidate.itemId;
          return `<div class="filmstrip-item ${isCurrent ? 'is-current' : ''} ${feedback?.decision === 'excluded' ? 'is-excluded' : ''}" data-filmstrip-item="${esc(candidate.itemId)}">
            <button type="button" class="filmstrip-main" data-pick-candidate="${esc(candidate.itemId)}" role="option" aria-selected="${isCurrent}">
              <span class="filmstrip-rank">#${String(rank).padStart(2, '0')}</span>
              <img src="${esc(candidate.imageUrl)}" alt="${esc(candidate.itemCode)}" loading="lazy">
              <span class="filmstrip-score">${Number(candidate.similarity).toFixed(3)}</span>
              ${favoriteIds.has(candidate.itemId) ? `<span class="filmstrip-star">${icon('star', 13)}</span>` : ''}
              ${feedback ? `<span class="filmstrip-decision">${esc(decisionLabel(feedback.decision))}</span>` : ''}
            </button>
            ${reviewer ? `<label class="filmstrip-select" title="${esc(t('search_select'))}"><input type="checkbox" data-select-candidate="${esc(candidate.itemId)}" ${state.search.selectedIds.has(candidate.itemId) ? 'checked' : ''}><span aria-hidden="true"></span></label>` : ''}
          </div>`;
        }).join('')}
      </div>
      ${!visible.length ? `<div class="empty-state compact"><p>${esc(localized('当前筛选条件下没有候选。', 'No candidates match this filter.'))}</p></div>` : ''}
    </section>` : '';

  return `
    <div class="search-summary-bar">
      <div>
        <p class="eyebrow">${esc(t('search_result_title'))}</p>
        <h2>${esc(t('search_result_subtitle'))}</h2>
        <p>${esc(result.metricDisclaimer || t('search_not_probability'))}</p>
      </div>
      <div class="search-metrics">
        <span class="badge">${esc(score)}</span>
        <span class="badge">${esc(t('search_archive_coverage', { indexed: result.indexedArchiveItems, expected: result.expectedArchiveItems }))}</span>
        <span class="badge">${esc(result.model || state.activeModel || '')}</span>
      </div>
    </div>
    ${coverageWarning}
    ${excludedAll ? `<div class="notice"><strong>${esc(t('search_marked_none'))}</strong><p>${esc(t('search_not_probability'))}</p></div>` : ''}
    ${!reviewer ? `<div class="notice notice-warn">${esc(localized('当前角色是记录员，可查看候选；确认、排除和“均不匹配”必须由审核员完成。', 'You are a recorder and can inspect candidates. Confirmation, exclusion and no-match decisions require a reviewer.'))}</div>` : ''}
    ${current ? `
      <section class="search-workbench ${state.search.panelCollapsed ? 'is-panel-collapsed' : ''}" id="search-workbench">
        <div class="compare-workspace">
          <div class="compare-toolbar">
            <div class="segmented-control compact">
              <button type="button" data-compare-mode="side" class="${state.search.compareMode === 'side' ? 'active' : ''}">${icon('compare', 16)}${esc(t('search_compare_side'))}</button>
              <button type="button" data-compare-mode="slide" class="${state.search.compareMode === 'slide' ? 'active' : ''}">${icon('panel', 16)}${esc(t('search_compare_slide'))}</button>
            </div>
            <div class="compare-toolbar-group">
              <button class="icon-btn" data-search-zoom="-0.25" title="${esc(t('search_zoom_out'))}">${icon('minus', 17)}</button>
              <span class="zoom-readout" data-zoom-readout>${Math.round(state.search.zoom * 100)}%</span>
              <button class="icon-btn" data-search-zoom="0.25" title="${esc(t('search_zoom_in'))}">${icon('plus', 17)}</button>
              <button class="icon-btn" data-search-zoom-reset title="${esc(t('search_zoom_reset'))}">${icon('fit', 17)}</button>
              <button class="chip-button ${state.search.syncZoom ? 'active' : ''}" data-toggle-sync-zoom aria-pressed="${state.search.syncZoom}">${esc(t('search_sync_zoom'))}</button>
            </div>
          </div>
          <div class="compare-viewport mode-${state.search.compareMode}" id="search-compare-viewport" tabindex="0">
            ${compareStage}
            <span class="canvas-hint">${icon('eye', 14)} ${esc(localized('滚轮缩放 · 放大后拖动查看', 'Wheel to zoom · drag when enlarged'))}</span>
          </div>
          <div class="compare-caption-row">
            <span><strong>${esc(t('search_query_detail'))}</strong> · ${esc(formatDate(job.completedAt || job.createdAt))}</span>
            <span><strong>${esc(t('search_match_details'))}</strong> · ${esc(current.itemCode)}</span>
          </div>
        </div>

        <aside class="review-panel">
          <div class="review-panel-head">
            <div><p class="eyebrow">${esc(t('search_review_panel'))}</p><h3>#${String(currentIndex + 1).padStart(2, '0')} · ${esc(current.itemCode)}</h3></div>
            <button class="icon-btn" id="toggle-review-panel" title="${esc(state.search.panelCollapsed ? t('search_expand_panel') : t('search_collapse_panel'))}">${icon(state.search.panelCollapsed ? 'chevronLeft' : 'chevronRight', 18)}</button>
          </div>
          <div class="review-panel-body">
            <div class="review-score-card">
              <div class="row between"><span class="small muted">${esc(t('search_similarity_raw'))}</span><strong class="raw-score">${Number(current.similarity).toFixed(3)}</strong></div>
              <div class="score-bar"><span style="width:${scoreWidth}%"></span></div>
              <p class="small muted">${esc(t('search_not_probability'))}</p>
            </div>
            ${currentFeedback ? `<div class="decision-banner decision-${esc(currentFeedback.decision)}"><span>${esc(decisionLabel(currentFeedback.decision))}</span>${currentFeedback.note ? `<small>${esc(currentFeedback.note)}</small>` : ''}</div>` : `<div class="decision-banner is-pending"><span>${esc(localized('尚未复核', 'Not reviewed yet'))}</span></div>`}
            <dl class="detail-list compact-list">
              <div><dt>${esc(localized('原始编号', 'Original ID'))}</dt><dd class="mono">${esc(current.itemCode)}</dd></div>
              <div><dt>${esc(t('date'))}</dt><dd>${esc(formatDate(current.capturedAt))}</dd></div>
              <div><dt>${esc(t('area'))}</dt><dd>${esc(current.areaName || t('unknown'))}</dd></div>
              <div><dt>${esc(t('batch'))}</dt><dd>${esc(current.batchCode || t('unknown'))}</dd></div>
              <div><dt>${esc(t('status'))}</dt><dd>${esc(stateLabel(current.state))}</dd></div>
              <div><dt>${esc(localized('匹配依据', 'Match basis'))}</dt><dd>${esc(localized('冻结图像特征的余弦相似度', 'Cosine similarity of frozen image features'))}</dd></div>
            </dl>
            ${reviewer && !excludedAll ? `<div class="review-actions">
              <button class="btn btn-primary" data-search-confirm="${esc(current.itemId)}">${icon('check', 16)}${esc(t('search_confirm'))}</button>
              <div class="btn-row">
                <button class="btn btn-secondary" data-search-decision="excluded" data-search-item="${esc(current.itemId)}">${esc(t('search_exclude'))}</button>
                <button class="btn btn-secondary" data-search-decision="uncertain" data-search-item="${esc(current.itemId)}">${esc(t('search_uncertain'))}</button>
              </div>
              <div class="btn-row">
                <button class="btn btn-quiet" data-toggle-favorite="${esc(current.itemId)}" aria-pressed="${currentFavorite}">${icon('star', 16)}${esc(currentFavorite ? t('search_unfavorite') : t('search_favorite'))}</button>
                <button class="btn btn-quiet" data-search-undo="${esc(current.itemId)}" ${currentFeedback ? '' : 'disabled'}>${icon('undo', 16)}${esc(t('search_undo'))}</button>
              </div>
            </div>` : `<div class="btn-row"><button class="btn btn-secondary" data-toggle-favorite="${esc(current.itemId)}" ${reviewer ? '' : 'disabled'}>${icon('star', 16)}${esc(currentFavorite ? t('search_unfavorite') : t('search_favorite'))}</button></div>`}
            <div class="evidence-link-row">
              <button class="btn btn-quiet" data-open-item="${esc(current.itemId)}">${icon('archive', 16)}${esc(localized('查看原始证据与修订', 'Open original evidence'))}</button>
            </div>
          </div>
          <div class="review-panel-nav">
            <button class="icon-btn" data-step-candidate="-1" title="${esc(t('search_previous'))}">${icon('chevronLeft', 18)}</button>
            <span class="small muted">${currentIndex + 1} / ${candidates.length}</span>
            <button class="icon-btn" data-step-candidate="1" title="${esc(t('search_next'))}">${icon('chevronRight', 18)}</button>
          </div>
        </aside>
      </section>
      ${filmstrip}
    ` : `
      <div class="empty-state">
        <h3>${esc(localized('候选集为空', 'Empty candidate set'))}</h3>
        <p>${esc(localized('档案中没有符合过滤条件且已完成索引的物品。系统没有强行生成答案。', 'No indexed item matches the filters. The system has not forced an answer.'))}</p>
      </div>
    `}
    <details class="search-distribution">
      <summary>${icon('chart', 17)}<span>${esc(localized('查看候选时间与区域分布', 'View candidate time and area distribution'))}</span>${icon('chevronDown', 16)}</summary>
      <div class="analysis-grid">
        <section class="panel"><div class="panel-head"><h2>${esc(t('search_timeline'))}</h2></div><div class="panel-body">${renderSearchTimeline(candidates)}</div></section>
        <section class="panel"><div class="panel-head"><h2>${esc(t('search_location_spread'))}</h2></div><div class="panel-body">${renderSearchLocations(candidates)}<p class="small muted">${esc(t('search_match_basis'))}</p></div></section>
      </div>
    </details>
    ${reviewer && !excludedAll ? `<div class="no-match-row">
      <div><strong>${esc(t('search_mark_none'))}</strong><p class="small muted">${esc(localized('只有在人工看过候选后，才能把本次检索记录为人工复核空题。', 'Only after reviewing candidates may a person record this query as a human-reviewed no-match.'))}</p></div>
      <button class="btn btn-secondary" id="mark-no-match">${esc(t('search_mark_no_match'))}</button>
    </div>` : ''}
  `;
}

function moveSearchSelection(job, direction = 1, preferPending = false) {
  const candidates = job?.result?.candidates || [];
  if (!candidates.length) return;
  const currentIndex = Math.max(0, candidates.findIndex((candidate) => candidate.itemId === state.search.candidateId));
  const feedbackIds = new Set((job.feedback || []).filter((entry) => entry.itemId).map((entry) => entry.itemId));
  const nextPending = () => {
    for (let offset = 1; offset <= candidates.length; offset += 1) {
      const candidate = candidates[(currentIndex + offset) % candidates.length];
      if (!feedbackIds.has(candidate.itemId)) return candidate;
    }
    return null;
  };
  const next = preferPending
    ? (nextPending() || candidates[(currentIndex + direction + candidates.length) % candidates.length])
    : candidates[(currentIndex + direction + candidates.length) % candidates.length];
  if (next) state.search.candidateId = next.itemId;
}

function setSearchReviewBusy(busy) {
  appRoot.querySelectorAll(
    '[data-search-confirm], [data-search-decision], [data-search-undo], [data-bulk-decision], #mark-no-match, '
      + '[data-pick-candidate], [data-select-candidate], [data-step-candidate], [data-toggle-favorite]'
  ).forEach((button) => {
    button.disabled = busy;
  });
  appRoot.querySelector('#search-workbench')?.setAttribute('aria-busy', String(busy));
}

function runSearchReviewAction(action) {
  if (state.interaction.pendingActions > 0) return Promise.resolve();
  return runInteractionAction(async () => {
    setSearchReviewBusy(true);
    try {
      return await action();
    } finally {
      setSearchReviewBusy(false);
    }
  });
}

function updateSearchTransform() {
  const stage = document.getElementById('search-compare-viewport');
  if (!stage) return;
  state.search.zoom = Math.max(1, Math.min(4, state.search.zoom));
  const transform = searchTransformStyle();
  stage.querySelectorAll('[data-image-role]').forEach((element) => {
    const role = element.dataset.imageRole;
    element.style.transform = state.search.syncZoom || role === 'candidate' ? transform : 'none';
  });
  const readout = stage.parentElement?.querySelector('[data-zoom-readout]');
  if (readout) readout.textContent = `${Math.round(state.search.zoom * 100)}%`;
}

function hydrateSearchWorkbench() {
  const stage = document.getElementById('search-compare-viewport');
  if (!stage) return;
  stage.addEventListener('wheel', (event) => {
    event.preventDefault();
    state.search.zoom = Math.max(1, Math.min(4, state.search.zoom + (event.deltaY < 0 ? 0.2 : -0.2)));
    if (state.search.zoom <= 1) {
      state.search.panX = 0;
      state.search.panY = 0;
    }
    updateSearchTransform();
  }, { passive: false });
  stage.addEventListener('pointerdown', (event) => {
    if (event.target.closest('.slide-range') || state.search.zoom <= 1) return;
    state.search.drag = { x: event.clientX, y: event.clientY, panX: state.search.panX, panY: state.search.panY, pointerId: event.pointerId };
    stage.setPointerCapture?.(event.pointerId);
    stage.classList.add('is-panning');
  });
  stage.addEventListener('pointermove', (event) => {
    if (!state.search.drag) return;
    const maxPan = 380 * (state.search.zoom - 1) + 120;
    state.search.panX = Math.max(-maxPan, Math.min(maxPan, state.search.drag.panX + event.clientX - state.search.drag.x));
    state.search.panY = Math.max(-maxPan, Math.min(maxPan, state.search.drag.panY + event.clientY - state.search.drag.y));
    updateSearchTransform();
  });
  const finishPan = () => {
    state.search.drag = null;
    stage.classList.remove('is-panning');
  };
  stage.addEventListener('pointerup', finishPan);
  stage.addEventListener('pointercancel', finishPan);
  stage.querySelector('.slide-range')?.addEventListener('input', (event) => {
    state.search.split = Number(event.target.value);
    stage.querySelector('.slide-compare')?.style.setProperty('--split', state.search.split);
  });
}

async function applySearchDecision(itemId, decision, extra = {}) {
  const job = state.search.job;
  if (!job || !itemId) return;
  await api(`/search-jobs/${encodeURIComponent(job.id)}/feedback`, {
    method: 'POST',
    body: { decision, itemId, ...extra }
  });
  await loadSearchJob(job.id);
  await loadProjectData();
  if (['confirmed', 'excluded', 'uncertain'].includes(decision)) moveSearchSelection(state.search.job, 1, true);
  if (decision === 'excluded') toast(t('search_feedback_excluded'), 'success');
  else if (decision === 'uncertain') toast(t('search_feedback_uncertain'), 'success');
  else toast(t('search_feedback_saved'), 'success');
  await renderSearch({ fast: true });
}

async function toggleSearchFavorite(itemId) {
  const job = state.search.job;
  if (!job) return;
  const favorite = !(job.favorites || []).some((entry) => entry.itemId === itemId);
  await api(`/search-jobs/${encodeURIComponent(job.id)}/favorites`, {
    method: 'POST',
    body: { itemId, favorite }
  });
  await loadSearchJob(job.id);
  toast(favorite ? t('search_favorite_added') : t('search_favorite_removed'), 'success');
  await renderSearch({ fast: true });
}

async function undoSearchDecision(itemId) {
  const job = state.search.job;
  if (!job) return;
  const result = await api(`/search-jobs/${encodeURIComponent(job.id)}/feedback`, {
    method: 'POST',
    body: { decision: 'clear', itemId }
  });
  await loadSearchJob(job.id);
  await loadProjectData();
  toast(result.undo?.reverted ? t('search_undo_success') : t('search_clear_success'), 'success');
  await renderSearch({ fast: true });
}

async function applyBulkSearchDecision(decision) {
  const job = state.search.job;
  const ids = [...state.search.selectedIds];
  if (!job || !ids.length) return;
  for (const itemId of ids) {
    await api(`/search-jobs/${encodeURIComponent(job.id)}/feedback`, {
      method: 'POST',
      body: { decision, itemId }
    });
  }
  state.search.selectedIds.clear();
  await loadSearchJob(job.id);
  await loadProjectData();
  moveSearchSelection(state.search.job, 1, true);
  toast(t('search_feedback_saved'), 'success');
  await renderSearch({ fast: true });
}

function renderSearchStage() {
  const job = state.search.job;
  if (state.search.busy) {
    return `<div class="panel search-stage empty"><div><p class="eyebrow">SSE task queue</p><h2>${esc(t('search_queueing'))}</h2><p class="muted">${esc(t('search_waiting'))}</p></div></div>`;
  }
  if (!job) {
    return `<div class="panel search-stage empty"><div><p class="eyebrow">Re-investigate</p><h2>${esc(localized('上传今天的物品，开始历史重调查。', 'Upload today’s item to re-investigate the archive.'))}</h2><p class="muted">${esc(t('search_lead'))}</p></div></div>`;
  }
  if (job.status === 'failed') {
    return `<div class="notice notice-danger">${esc(t('search_failed', { message: job.error || t('unknown') }))}</div>`;
  }
  if (job.status === 'queued' || job.status === 'dispatched') {
    const noWorker = state.workerConnections < 1;
    return `<div class="panel search-stage empty"><div style="max-width:650px">
      <p class="eyebrow">${esc(job.status === 'dispatched' ? 'Processing' : 'Queued')}</p>
      <h2>${esc(t('search_waiting'))}</h2>
      <p class="muted">${esc(noWorker ? t('search_no_worker') : t('worker_connected'))}</p>
      ${noWorker ? `<button class="btn btn-secondary" id="open-worker-guide">${esc(localized('查看 Windows 计算端接入说明', 'Open Windows worker setup'))}</button>` : ''}
    </div></div>`;
  }
  if (job.status === 'completed') return renderSearchCandidates(job);
  return '';
}

async function renderSearch(renderGuard = null) {
  await loadProjectData();
  if (state.route.page !== 'search') return;
  const requestedJobId = state.route.query.get('jobId');
  if (requestedJobId && state.search.job?.id !== requestedJobId) {
    try {
      await loadSearchJob(requestedJobId, { adopt: true });
    } catch (error) {
      state.search.job = null;
      state.route.query.delete('jobId');
      history.replaceState(null, '', '#/search');
      handleError(error);
    }
  }
  const report = state.report;
  const filters = state.search.filters;
  const areas = uniqueAreas();
  const queryUrl = state.search.queryPreviewUrl || state.search.job?.queryImageUrl || '';
  const job = state.search.job;
  const emptyArchive = (report.summary.total || 0) === 0;

  if (!canCommitBackgroundRender(renderGuard)) return false;
  state.search.completionRenderPending = false;
  disposeTransientUrls();
  appRoot.innerHTML = `
    ${appHeader('search')}
    <main class="shell">
      ${pageHead('Cross-time retrieval', t('search_title'), t('search_lead'))}
      ${emptyArchive ? `<div class="notice notice-warn" style="margin-bottom:18px">${esc(t('search_empty_archive'))}</div>` : ''}
      <div class="search-layout">
        <aside class="search-sidebar">
          <section class="panel">
            <div class="panel-head"><h2>${esc(t('search_query_title'))}</h2></div>
            <div class="panel-body stack">
              <label class="query-drop" for="search-file">
                ${queryUrl ? `<img src="${esc(queryUrl)}" alt="${esc(t('search_query_title'))}">` : `<div><strong>${esc(t('search_choose'))}</strong><p class="small muted">${esc(t('search_query_hint'))}</p></div>`}
              </label>
              <input id="search-file" class="sr-only" type="file" accept="image/*" capture="environment">
              <p class="small muted" style="margin:0">${esc(t('search_query_hint'))}</p>
            </div>
          </section>
          <section class="panel">
            <div class="panel-head"><h2>${esc(t('search_filters'))}</h2></div>
            <div class="panel-body">
              <form id="search-form" class="stack-sm">
                <div class="form-grid">
                  <div class="field"><label>${esc(t('search_date_from'))}</label><input type="date" name="dateFrom" value="${esc(filters.dateFrom || '')}"></div>
                  <div class="field"><label>${esc(t('search_date_to'))}</label><input type="date" name="dateTo" value="${esc(filters.dateTo || '')}"></div>
                </div>
                <div class="field"><label>${esc(t('search_area'))}</label><select name="area"><option value="">${esc(t('all'))}</option>${areas.map((area) => `<option value="${esc(area)}" ${filters.area === area ? 'selected' : ''}>${esc(area)}</option>`).join('')}</select></div>
                <div class="field"><label>${esc(t('search_batch'))}</label><select name="batchId"><option value="">${esc(t('all'))}</option>${(report.batches || []).map((batch) => `<option value="${esc(batch.id)}" ${filters.batchId === batch.id ? 'selected' : ''}>${esc(batch.code)} · ${esc(batch.area_name)}</option>`).join('')}</select></div>
                <div class="field"><label>${esc(t('search_category'))}</label><select name="categoryId"><option value="">${esc(t('all'))}</option>${(report.categories || []).map((category) => `<option value="${esc(category.id)}" ${filters.categoryId === category.id ? 'selected' : ''}>${esc(category.name)}</option>`).join('')}</select></div>
                <div class="field"><label>${esc(t('search_state'))}</label><select name="state"><option value="">${esc(t('all'))}</option>${['unclassified', 'ai_candidate', 'human_confirmed', 'unable_to_determine'].map((value) => `<option value="${value}" ${filters.state === value ? 'selected' : ''}>${esc(stateLabel(value))}</option>`).join('')}</select></div>
                <div class="field"><label>${esc(t('search_topk'))}</label><input type="number" name="topK" min="1" max="100" value="${esc(filters.topK || 20)}"></div>
                <button class="btn btn-primary" type="submit" ${state.search.busy || !state.search.queryBlob ? 'disabled' : ''}>${esc(t('search_submit'))}</button>
              </form>
            </div>
          </section>
        </aside>
        <section>${renderSearchStage()}</section>
      </div>
    </main>
  `;

  appRoot.querySelector('#search-file')?.addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (state.search.queryPreviewUrl) URL.revokeObjectURL(state.search.queryPreviewUrl);
    state.search.queryBlob = file;
    state.search.queryPreviewUrl = URL.createObjectURL(file);
    state.search.job = null;
    state.search.candidateId = null;
    state.search.selectedIds.clear();
    state.search.zoom = 1;
    state.search.panX = 0;
    state.search.panY = 0;
    state.route.query.delete('jobId');
    history.replaceState(null, '', '#/search');
    renderSearch().catch(handleError);
  });
  appRoot.querySelector('#search-form')?.addEventListener('submit', submitSearch);
  appRoot.querySelector('#mark-no-match')?.addEventListener('click', openNoMatchModal);
  appRoot.querySelector('#open-worker-guide')?.addEventListener('click', openWorkerGuide);
  appRoot.querySelectorAll('[data-open-item]').forEach((element) => element.addEventListener('click', () => {
    openItemDrawer(element.dataset.openItem).catch(handleError);
  }));
  appRoot.querySelectorAll('[data-search-confirm]').forEach((button) => button.addEventListener('click', () => {
    if (state.interaction.pendingActions > 0) return;
    const candidate = state.search.job?.result?.candidates?.find((entry) => entry.itemId === button.dataset.searchConfirm);
    if (candidate) openSearchConfirmModal(candidate);
  }));
  appRoot.querySelectorAll('[data-search-decision]').forEach((button) => button.addEventListener('click', async () => {
    try {
      await runSearchReviewAction(
        () => applySearchDecision(button.dataset.searchItem, button.dataset.searchDecision)
      );
    } catch (error) {
      handleError(error);
    }
  }));
  appRoot.querySelectorAll('[data-pick-candidate]').forEach((button) => button.addEventListener('click', () => {
    if (state.interaction.pendingActions > 0) return;
    state.search.candidateId = button.dataset.pickCandidate;
    renderSearch().catch(handleError);
  }));
  appRoot.querySelectorAll('[data-select-candidate]').forEach((input) => input.addEventListener('change', () => {
    if (state.interaction.pendingActions > 0) return;
    if (input.checked) state.search.selectedIds.add(input.dataset.selectCandidate);
    else state.search.selectedIds.delete(input.dataset.selectCandidate);
    renderSearch().catch(handleError);
  }));
  appRoot.querySelectorAll('[data-compare-mode]').forEach((button) => button.addEventListener('click', () => {
    state.search.compareMode = button.dataset.compareMode === 'slide' ? 'slide' : 'side';
    state.search.zoom = 1;
    state.search.panX = 0;
    state.search.panY = 0;
    renderSearch().catch(handleError);
  }));
  appRoot.querySelectorAll('[data-search-zoom]').forEach((button) => button.addEventListener('click', () => {
    state.search.zoom = Math.max(1, Math.min(4, state.search.zoom + Number(button.dataset.searchZoom)));
    if (state.search.zoom <= 1) {
      state.search.panX = 0;
      state.search.panY = 0;
    }
    updateSearchTransform();
  }));
  appRoot.querySelector('[data-search-zoom-reset]')?.addEventListener('click', () => {
    state.search.zoom = 1;
    state.search.panX = 0;
    state.search.panY = 0;
    updateSearchTransform();
  });
  appRoot.querySelector('[data-toggle-sync-zoom]')?.addEventListener('click', (event) => {
    state.search.syncZoom = !state.search.syncZoom;
    event.currentTarget.classList.toggle('active', state.search.syncZoom);
    event.currentTarget.setAttribute('aria-pressed', String(state.search.syncZoom));
    updateSearchTransform();
  });
  appRoot.querySelector('#toggle-review-panel')?.addEventListener('click', () => {
    state.search.panelCollapsed = !state.search.panelCollapsed;
    renderSearch().catch(handleError);
  });
  appRoot.querySelectorAll('[data-step-candidate]').forEach((button) => button.addEventListener('click', () => {
    moveSearchSelection(state.search.job, Number(button.dataset.stepCandidate) || 1);
    renderSearch().catch(handleError);
  }));
  appRoot.querySelectorAll('[data-toggle-favorite]').forEach((button) => button.addEventListener('click', async () => {
    try {
      await runSearchReviewAction(() => toggleSearchFavorite(button.dataset.toggleFavorite));
    } catch (error) {
      handleError(error);
    }
  }));
  appRoot.querySelectorAll('[data-search-undo]').forEach((button) => button.addEventListener('click', async () => {
    try {
      await runSearchReviewAction(() => undoSearchDecision(button.dataset.searchUndo));
    } catch (error) {
      handleError(error);
    }
  }));
  appRoot.querySelectorAll('[data-bulk-decision]').forEach((button) => button.addEventListener('click', async () => {
    try {
      await runSearchReviewAction(() => applyBulkSearchDecision(button.dataset.bulkDecision));
    } catch (error) {
      handleError(error);
    }
  }));
  appRoot.querySelector('[data-clear-bulk]')?.addEventListener('click', () => {
    state.search.selectedIds.clear();
    renderSearch().catch(handleError);
  });
  appRoot.querySelector('#search-candidate-filter')?.addEventListener('change', (event) => {
    state.search.candidateFilter = event.target.value;
    renderSearch().catch(handleError);
  });
  hydrateSearchWorkbench();
}

async function submitSearch(event) {
  event.preventDefault();
  if (!state.search.queryBlob) {
    toast(t('search_choose'), 'error');
    return;
  }
  const values = Object.fromEntries(new FormData(event.currentTarget));
  const filters = {
    dateFrom: values.dateFrom || undefined,
    dateTo: values.dateTo || undefined,
    area: values.area || undefined,
    batchId: values.batchId || undefined,
    categoryId: values.categoryId || undefined,
    state: values.state || undefined
  };
  for (const key of Object.keys(filters)) if (!filters[key]) delete filters[key];
  const topK = Math.min(100, Math.max(1, Number(values.topK) || 20));
  state.search.filters = { ...filters, topK };
  state.search.busy = true;
  await renderSearch();
  try {
    const result = await api(`/projects/${encodeURIComponent(state.projectId)}/search-jobs`, {
      method: 'POST',
      headers: {
        'content-type': state.search.queryBlob.type || 'image/jpeg',
        'x-tidetrace-meta': base64UrlJson({ topK, filters })
      },
      body: state.search.queryBlob
    });
    state.search.job = result.job;
    state.search.completionRenderPending = false;
    state.search.candidateId = null;
    state.search.selectedIds.clear();
    state.route.query.delete('jobId');
    history.replaceState(null, '', '#/search');
    state.workerConnections = result.workerConnected ? Math.max(1, state.workerConnections) : 0;
    state.search.busy = false;
    await loadSearchJob(result.job.id);
    await renderSearch();
  } catch (error) {
    state.search.busy = false;
    handleError(error);
    await renderSearch();
  }
}

function openSearchConfirmModal(candidate) {
  const categories = state.report?.categories || [];
  openModal(`
    <section class="modal">
      <div class="modal-head"><h2>${esc(t('search_confirm_title'))}</h2><button class="icon-btn" data-modal-close style="color:var(--muted)">✕</button></div>
      <form id="search-confirm-form" class="modal-body">
        <div class="row">
          <img src="${esc(candidate.imageUrl)}" alt="" style="width:120px;height:100px;object-fit:contain;background:var(--ink);border-radius:10px">
          <div><strong>${esc(candidate.itemCode)}</strong><div class="small muted">${esc(formatDate(candidate.capturedAt))} · ${esc(candidate.areaName || t('unknown'))}</div><div class="small muted">${esc(t('search_similarity_raw'))} ${Number(candidate.similarity).toFixed(3)} · ${esc(t('search_not_probability'))}</div></div>
        </div>
        <p class="small muted" style="margin:0">${esc(t('search_confirm_text'))}</p>
        <div class="field"><label>${esc(t('search_apply_note'))}</label><textarea name="note" maxlength="1000" placeholder="${esc(localized('例如：同类包装，边缘轮廓一致', 'e.g. same package type, matching contour'))}"></textarea></div>
        <label class="checkbox-row"><input id="apply-to-item" type="checkbox" checked><span>${esc(t('search_apply_category'))}</span></label>
        <div id="apply-fields" class="stack-sm">
          <div class="field"><label>${esc(t('category'))}</label><select name="categoryId"><option value="">${esc(localized('选择已有类别', 'Choose an existing category'))}</option>${categories.filter((category) => category.active).map((category) => `<option value="${esc(category.id)}">${esc(category.name)}</option>`).join('')}</select></div>
          <div class="field"><label>${esc(t('search_new_category_placeholder'))}</label><input name="newCategory" maxlength="120"></div>
          <div class="field"><label>${esc(t('category_definition'))}</label><textarea name="newDefinition" maxlength="1000"></textarea></div>
        </div>
        <div class="modal-foot" style="padding:0;border:0">
          <button class="btn btn-secondary" type="button" data-modal-close>${esc(t('cancel'))}</button>
          <button class="btn btn-primary" type="submit">${esc(t('confirm'))}</button>
        </div>
      </form>
    </section>
  `);
  const apply = modalRoot.querySelector('#apply-to-item');
  const fields = modalRoot.querySelector('#apply-fields');
  apply.addEventListener('change', () => fields.classList.toggle('hidden', !apply.checked));
  modalRoot.querySelector('#search-confirm-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = event.submitter;
    button.disabled = true;
    const values = Object.fromEntries(new FormData(event.currentTarget));
    try {
      let categoryId = values.categoryId || null;
      const createNew = apply.checked && String(values.newCategory || '').trim();
      if (createNew) {
        const created = await api(`/projects/${encodeURIComponent(state.projectId)}/categories`, {
          method: 'POST',
          body: { name: values.newCategory, definition: values.newDefinition || '' }
        });
        categoryId = created.category.id;
      }
      if (apply.checked && !categoryId) throw new Error(localized('请选择已有类别或填写新类别名称。', 'Choose a category or enter a new one.'));
      await api(`/search-jobs/${encodeURIComponent(state.search.job.id)}/feedback`, {
        method: 'POST',
        body: {
          decision: 'confirmed',
          itemId: candidate.itemId,
          note: values.note || '',
          applyToItem: apply.checked,
          applyState: 'human_confirmed',
          categoryId
        }
      });
      closeModal();
      await loadSearchJob(state.search.job.id);
      await loadProjectData();
      moveSearchSelection(state.search.job, 1, true);
      toast(t('search_feedback_saved'), 'success');
      await renderSearch();
    } catch (error) {
      handleError(error);
      button.disabled = false;
    }
  });
}

function openNoMatchModal() {
  openModal(`
    <section class="modal">
      <div class="modal-head"><h2>${esc(t('modal_confirm_none_title'))}</h2><button class="icon-btn" data-modal-close style="color:var(--muted)">✕</button></div>
      <div class="modal-body"><p>${esc(t('modal_confirm_none_text'))}</p></div>
      <div class="modal-foot"><button class="btn btn-secondary" data-modal-close>${esc(t('cancel'))}</button><button class="btn btn-primary" id="confirm-no-match">${esc(t('modal_confirm_none_yes'))}</button></div>
    </section>
  `);
  modalRoot.querySelector('#confirm-no-match').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await api(`/search-jobs/${encodeURIComponent(state.search.job.id)}/feedback`, {
        method: 'POST',
        body: { decision: 'excluded_all' }
      });
      closeModal();
      await loadSearchJob(state.search.job.id);
      toast(t('search_feedback_saved'), 'success');
      await renderSearch();
    } catch (error) {
      handleError(error);
      button.disabled = false;
    }
  });
}

function warningBadges(quality) {
  const warnings = [...(quality?.warnings || [])];
  if (quality?.duplicateHint) warnings.push('duplicate');
  return warnings.map((warning) => `<span class="badge badge-unable">${esc(warningLabel(warning))}</span>`).join('');
}

async function renderArchive(renderGuard = null) {
  await loadProjectData();
  if (state.route.page !== 'archive') return;
  const report = state.report;
  const query = state.route.query;
  const stateFilter = query.get('state') || '';
  const categoryFilter = query.get('categoryId') || '';
  const batchFilter = query.get('batchId') || '';
  const searchFilter = query.get('q') || '';
  const searchLower = searchFilter.trim().toLowerCase();
  const items = (report.items || []).filter((item) => {
    if (stateFilter === 'withdrawn') {
      if (!item.withdrawn_at) return false;
    } else {
      if (item.withdrawn_at) return false;
      if (stateFilter && item.state !== stateFilter) return false;
    }
    if (categoryFilter && item.category_id !== categoryFilter) return false;
    if (batchFilter && item.batch_id !== batchFilter) return false;
    if (searchLower) {
      const haystack = `${item.item_code || ''} ${item.note || ''} ${item.original_filename || ''}`.toLowerCase();
      if (!haystack.includes(searchLower)) return false;
    }
    return true;
  });
  const stateOptions = ['unclassified', 'ai_candidate', 'human_confirmed', 'unable_to_determine', 'withdrawn'];
  const active = report.summary.total;

  if (!canCommitBackgroundRender(renderGuard)) return false;
  disposeTransientUrls();
  appRoot.innerHTML = `
    ${appHeader('archive')}
    <main class="shell">
      ${pageHead('Immutable originals', t('archive_title'), t('archive_lead'), `<span class="badge badge-dark">${esc(t('archive_count', { count: items.length }))}</span>`)}
      <div class="archive-layout">
        <aside class="archive-side">
          <section class="panel">
            <div class="panel-head"><h2>${esc(localized('筛选证据', 'Filter evidence'))}</h2></div>
            <div class="panel-body">
              <form id="archive-filter-form" class="stack-sm">
                <div class="field"><label>${esc(t('archive_filter_state'))}</label><select name="state"><option value="">${esc(t('all'))}</option>${stateOptions.map((value) => `<option value="${value}" ${stateFilter === value ? 'selected' : ''}>${esc(stateLabel(value))}</option>`).join('')}</select></div>
                <div class="field"><label>${esc(t('archive_filter_category'))}</label><select name="categoryId"><option value="">${esc(t('all'))}</option>${(report.categories || []).map((category) => `<option value="${esc(category.id)}" ${categoryFilter === category.id ? 'selected' : ''}>${esc(category.name)}</option>`).join('')}</select></div>
                <div class="field"><label>${esc(t('archive_filter_batch'))}</label><select name="batchId"><option value="">${esc(t('all'))}</option>${(report.batches || []).map((batch) => `<option value="${esc(batch.id)}" ${batchFilter === batch.id ? 'selected' : ''}>${esc(batch.code)} · ${esc(batch.area_name)}</option>`).join('')}</select></div>
                <div class="field"><label>${esc(t('archive_search'))}</label><input name="q" maxlength="100" value="${esc(searchFilter)}"></div>
                <button class="btn btn-primary" type="submit">${esc(localized('应用筛选', 'Apply filters'))}</button>
                <button class="btn btn-quiet" type="button" id="archive-filter-reset">${esc(localized('清除筛选', 'Clear filters'))}</button>
              </form>
            </div>
          </section>
          <section class="panel">
            <div class="panel-head"><h2>${esc(t('category_manage'))}</h2></div>
            <div class="panel-body">
              <form id="archive-category-form" class="stack-sm">
                <div class="field"><label>${esc(t('category_name'))}</label><input name="name" required maxlength="120"></div>
                <div class="field"><label>${esc(t('category_definition'))}</label><textarea name="definition" maxlength="1000"></textarea></div>
                <button class="btn btn-secondary" type="submit">${esc(t('category_create'))}</button>
              </form>
              <p class="small muted" style="margin:10px 0 0">${esc(localized('新类别可立即用于历史物品重分类，无须重新采集。', 'A new category can immediately reclassify historical items without recapture.'))}</p>
            </div>
          </section>
        </aside>
        <section>
          <div class="row wrap" style="margin-bottom:14px">
            <span class="badge badge-confirmed">${esc(t('analysis_confirmed'))} ${report.summary.human_confirmed}</span>
            <span class="badge badge-ai">${esc(t('analysis_ai'))} ${report.summary.ai_candidate}</span>
            <span class="badge badge-unable">${esc(t('analysis_unable'))} ${report.summary.unable_to_determine}</span>
            <span class="badge badge-unclassified">${esc(t('analysis_unclassified'))} ${report.summary.unclassified}</span>
            <span class="badge badge-withdrawn">${esc(t('state_withdrawn'))} ${report.summary.withdrawn}</span>
            <span class="small muted">${esc(localized(`有效档案 ${active} 件`, `${active} active item(s)`))}</span>
          </div>
          ${items.length ? `<div class="item-grid">${items.map((item) => {
            const category = (report.categories || []).find((entry) => entry.id === item.category_id);
            const batch = (report.batches || []).find((entry) => entry.id === item.batch_id);
            return `
              <article class="item-card" data-archive-item="${esc(item.id)}">
                <div class="item-thumb">
                  <img src="${esc(item.thumbnailUrl || item.imageUrl)}" alt="${esc(item.item_code)}" loading="lazy">
                  ${statusBadge(item)}
                </div>
                <div class="item-card-body">
                  <strong>${esc(item.item_code)}</strong>
                  <p>${esc(category?.name || t('state_unclassified'))}</p>
                  <p>${esc(formatDate(item.captured_at, false))} · ${esc(batch?.area_name || t('unknown'))}</p>
                  <div class="quality-list">${warningBadges(item.quality)}</div>
                </div>
              </article>
            `;
          }).join('')}</div>` : `<div class="empty-state"><h3>${esc(t('archive_no_items'))}</h3><p>${esc(localized('调整筛选，或从采集页建立第一批证据。', 'Adjust the filters or capture the first evidence batch.'))}</p></div>`}
        </section>
      </div>
    </main>
  `;

  appRoot.querySelector('#archive-filter-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    const next = new URLSearchParams();
    for (const key of ['state', 'categoryId', 'batchId', 'q']) {
      if (String(values[key] || '').trim()) next.set(key, String(values[key]).trim());
    }
    const queryString = next.toString();
    navigate(`/archive${queryString ? `?${queryString}` : ''}`);
  });
  appRoot.querySelector('#archive-filter-reset')?.addEventListener('click', () => navigate('/archive'));
  appRoot.querySelectorAll('[data-archive-item]').forEach((card) =>
    card.addEventListener('click', () => openItemDrawer(card.dataset.archiveItem).catch(handleError))
  );
  appRoot.querySelector('#archive-category-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    beginInteractionAction();
    const button = event.submitter;
    button.disabled = true;
    const body = Object.fromEntries(new FormData(event.currentTarget));
    try {
      await api(`/projects/${encodeURIComponent(state.projectId)}/categories`, { method: 'POST', body });
      await loadProjectData();
      toast(t('category_created'), 'success');
      await renderArchive();
    } catch (error) {
      handleError(error);
      button.disabled = false;
    } finally {
      endInteractionAction();
    }
  });
  const itemToOpen = query.get('item');
  if (itemToOpen) await openItemDrawer(itemToOpen);
}

async function openItemDrawer(itemId) {
  const requestSerial = ++drawerRequestSerial;
  state.drawer = itemId;
  modalRoot.innerHTML = `
    <div class="drawer-backdrop" data-drawer-backdrop>
      <aside class="drawer" role="dialog" aria-modal="true" aria-label="${esc(t('archive_detail'))}">
        <div class="drawer-head"><h2>${esc(t('archive_detail'))}</h2><button class="icon-btn" data-drawer-close>✕</button></div>
        <div class="drawer-body"><div class="empty-state">${esc(t('loading'))}</div></div>
      </aside>
    </div>
  `;
  modalRoot.querySelector('[data-drawer-backdrop]')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeDrawer();
  });
  modalRoot.querySelector('[data-drawer-close]')?.addEventListener('click', closeDrawer);
  let detail;
  try {
    detail = await api(`/items/${encodeURIComponent(itemId)}`);
  } catch (error) {
    if (requestSerial !== drawerRequestSerial || state.drawer !== itemId) return;
    closeDrawer();
    throw error;
  }
  if (requestSerial !== drawerRequestSerial || state.drawer !== itemId) return;
  const item = detail.item;
  const revisions = detail.revisions || [];
  const reviewer = ['reviewer', 'admin'].includes(item.role);
  const categories = state.report?.categories || [];
  const states = ['unclassified', 'ai_candidate', 'human_confirmed', 'unable_to_determine'];
  const quality = item.quality || {};
  const models = (item.embeddingModels || []).map((entry) => `${entry.model} · ${entry.dimension}d`).join(', ');
  const batch = (state.report?.batches || []).find((entry) => entry.id === item.batch_id);

  modalRoot.innerHTML = `
    <div class="drawer-backdrop" data-drawer-backdrop>
      <aside class="drawer" role="dialog" aria-modal="true" aria-label="${esc(t('archive_detail'))}">
        <div class="drawer-head">
          <div><h2>${esc(item.item_code)}</h2><div class="small" style="color:#a9c3cd">${esc(item.state === 'human_confirmed' ? categoryName(item.category_id) : stateLabel(item.withdrawn_at ? 'withdrawn' : item.state))}</div></div>
          <button class="icon-btn" data-drawer-close aria-label="${esc(t('close'))}">✕</button>
        </div>
        <div class="drawer-body">
          ${item.withdrawn_at ? `<div class="notice notice-danger">${esc(t('archive_withdrawn_note'))}</div>` : ''}
          <div class="evidence-stage" id="bbox-stage">
            <div id="bbox-wrap" style="position:relative;display:block;max-width:100%;line-height:0">
              <img id="drawer-image" src="${esc(item.imageUrl)}" alt="${esc(t('original_image'))}" style="display:block;width:auto;max-width:100%;max-height:520px;object-fit:contain">
              <div id="bbox-overlay" class="bbox-overlay hidden"></div>
            </div>
          </div>
          <div class="small muted">${esc(t('original_image'))} · ${esc(item.image_mime)} · ${esc(formatBytes(item.image_bytes))} · SHA-256 <span class="mono">${esc(item.image_sha256)}</span></div>
          ${item.correctedUrl ? `<div class="panel"><div class="panel-head"><h3>${esc(t('derived_image'))}</h3><a class="btn btn-sm btn-secondary" href="${esc(item.correctedUrl)}" target="_blank" rel="noopener">${esc(localized('打开', 'Open'))}</a></div></div>` : ''}

          <div class="meta-grid">
            <div class="meta-cell"><small>${esc(t('archive_id'))}</small><strong class="mono">${esc(item.id)}</strong></div>
            <div class="meta-cell"><small>${esc(t('batch'))}</small><strong>${esc(batch?.code || item.batch_code || t('unknown'))}</strong><span>${esc(batch?.area_name || item.area_name || '')}</span></div>
            <div class="meta-cell"><small>${esc(t('archive_captured_at'))}</small><strong>${esc(formatDate(item.captured_at))}</strong></div>
            <div class="meta-cell"><small>${esc(t('archive_uploaded_at'))}</small><strong>${esc(formatDate(item.uploaded_at))}</strong></div>
            <div class="meta-cell"><small>${esc(t('archive_bytes'))}</small><strong>${esc(formatBytes(item.image_bytes))}</strong><span>${esc(item.original_filename)}</span></div>
            <div class="meta-cell"><small>${esc(t('archive_embedding'))}</small><strong>${esc(item.hasEmbedding ? t('archive_embedding_ready', { models }) : t('archive_embedding_missing'))}</strong></div>
          </div>

          <section class="panel">
            <div class="panel-head"><h2>${esc(t('archive_quality'))}</h2></div>
            <div class="panel-body stack-sm">
              <div class="row wrap">
                <span class="badge">${esc(localized('清晰度', 'Sharpness'))} ${Number(quality.blurScore ?? 0).toFixed(1)}</span>
                <span class="badge">${esc(localized('亮度', 'Brightness'))} ${Number(quality.brightness ?? 0).toFixed(1)}</span>
                <span class="badge">${esc(localized('对比度', 'Contrast'))} ${Number(quality.contrast ?? 0).toFixed(1)}</span>
                <span class="badge">dHash <span class="mono">${esc(quality.dHash || '—')}</span></span>
              </div>
              <div class="quality-list">${warningBadges(quality)}</div>
              <p class="small muted" style="margin:0">${esc(localized('这些指标是启发式质量提示，不是物体识别结论，也不会自动丢弃原图。', 'These are heuristic quality hints, not object-recognition findings, and never discard the original.'))}</p>
            </div>
          </section>

          ${reviewer ? `
            <section class="panel">
              <div class="panel-head"><h2>${esc(t('archive_review'))}</h2></div>
              <div class="panel-body stack">
                <form id="item-review-form" class="stack-sm">
                  <div class="form-grid">
                    <div class="field"><label>${esc(t('archive_classification'))}</label><select name="state">${states.map((value) => `<option value="${value}" ${item.state === value ? 'selected' : ''}>${esc(stateLabel(value))}</option>`).join('')}</select></div>
                    <div class="field"><label>${esc(t('archive_category_select'))}</label><select name="categoryId"><option value="">${esc(t('none'))}</option>${categories.map((category) => `<option value="${esc(category.id)}" ${item.category_id === category.id ? 'selected' : ''}>${esc(category.name)}</option>`).join('')}</select></div>
                  </div>
                  <div class="field"><label>${esc(t('archive_review_note'))}</label><textarea name="note" maxlength="1000">${esc(item.note || '')}</textarea></div>
                  <div><button class="btn btn-primary" type="submit">${esc(t('archive_save_review'))}</button></div>
                </form>

                <div class="divider"></div>
                <div>
                  <h3 style="margin:0 0 5px">${esc(t('archive_bbox'))}</h3>
                  <p class="small muted" style="margin:0 0 9px">${esc(t('archive_bbox_start'))}</p>
                  <div class="btn-row">
                    <button class="btn btn-sm btn-secondary" type="button" id="bbox-arm">${esc(t('archive_bbox_start'))}</button>
                    <button class="btn btn-sm btn-secondary" type="button" id="bbox-clear">${esc(t('archive_bbox_clear'))}</button>
                    <button class="btn btn-sm btn-primary" type="button" id="bbox-save">${esc(t('archive_bbox_save'))}</button>
                  </div>
                </div>

                <div class="divider"></div>
                <div>
                  <h3 style="margin:0 0 5px">${esc(t('archive_perspective'))}</h3>
                  <p class="small muted" style="margin:0 0 9px">${esc(t('archive_perspective_text'))}</p>
                  <button class="btn btn-sm btn-secondary" type="button" id="perspective-open">${esc(t('archive_perspective'))}</button>
                </div>
              </div>
            </section>
          ` : `<div class="notice notice-warn">${esc(localized('当前角色为记录员，只读查看证据。审核、框选、透视校正、撤回与修订回退需要审核员或管理员。', 'Recorder access is read-only. Review, box selection, perspective correction, withdrawal and revision revert require a reviewer or admin.'))}</div>`}

          ${reviewer ? `<div class="btn-row">
            ${item.withdrawn_at
              ? `<button class="btn btn-primary" id="item-restore">${esc(t('archive_restore'))}</button>`
              : `<button class="btn btn-danger" id="item-withdraw">${esc(t('archive_withdraw'))}</button>`}
          </div>` : ''}

          <section class="panel">
            <div class="panel-head"><h2>${esc(t('archive_revisions'))}</h2><span class="badge">${revisions.length}</span></div>
            <div class="panel-body">
              <div class="revision-list">${revisions.map((revision) => `
                <article class="revision-item">
                  <header><strong>#${revision.id} · ${esc(revision.action)}</strong><span class="muted">${esc(formatDate(revision.created_at))}</span></header>
                  <div class="muted">${esc(revision.actor_display_name || revision.actor_username || localized('系统', 'System'))}${revision.note ? ` · ${esc(revision.note)}` : ''}</div>
                  <div class="small muted" style="margin-top:4px">${esc(localized('修订前', 'Before'))}: ${esc(revision.before_json?.state || '—')} · ${esc(localized('修订后', 'After'))}: ${esc(revision.after_json?.state || '—')}</div>
                  ${reviewer ? `<button class="btn btn-sm btn-quiet" data-revert-revision="${revision.id}" style="padding-left:0">${esc(t('archive_revert'))}</button>` : ''}
                </article>
              `).join('') || `<div class="muted">${esc(t('none'))}</div>`}</div>
            </div>
          </section>
        </div>
      </aside>
    </div>
  `;

  modalRoot.querySelector('[data-drawer-backdrop]')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeDrawer();
  });
  modalRoot.querySelector('[data-drawer-close]')?.addEventListener('click', closeDrawer);

  const overlay = modalRoot.querySelector('#bbox-overlay');
  const wrap = modalRoot.querySelector('#bbox-wrap');
  const stage = modalRoot.querySelector('#bbox-stage');
  let pendingBox = item.bbox ? [...item.bbox] : null;
  let armed = false;
  let drawing = false;
  let startPoint = null;
  const drawBox = (box) => {
    if (!box || box.length !== 4) {
      overlay.classList.add('hidden');
      return;
    }
    overlay.classList.remove('hidden');
    overlay.style.left = `${box[0] * 100}%`;
    overlay.style.top = `${box[1] * 100}%`;
    overlay.style.width = `${box[2] * 100}%`;
    overlay.style.height = `${box[3] * 100}%`;
  };
  drawBox(pendingBox);

  const pointFromEvent = (event) => {
    const rect = wrap.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))
    };
  };
  modalRoot.querySelector('#bbox-arm')?.addEventListener('click', (event) => {
    armed = true;
    event.currentTarget.textContent = localized('请在上方图片拖动', 'Drag over the image above');
  });
  stage?.addEventListener('pointerdown', (event) => {
    if (!armed || !reviewer) return;
    drawing = true;
    startPoint = pointFromEvent(event);
    stage.setPointerCapture(event.pointerId);
    overlay.classList.add('drawing');
  });
  stage?.addEventListener('pointermove', (event) => {
    if (!drawing || !startPoint) return;
    const current = pointFromEvent(event);
    pendingBox = [
      Math.min(startPoint.x, current.x),
      Math.min(startPoint.y, current.y),
      Math.abs(current.x - startPoint.x),
      Math.abs(current.y - startPoint.y)
    ];
    drawBox(pendingBox);
  });
  stage?.addEventListener('pointerup', (event) => {
    if (!drawing) return;
    drawing = false;
    armed = false;
    startPoint = null;
    overlay.classList.remove('drawing');
    if (pendingBox && (pendingBox[2] < 0.01 || pendingBox[3] < 0.01)) pendingBox = item.bbox ? [...item.bbox] : null;
    drawBox(pendingBox);
    stage.releasePointerCapture?.(event.pointerId);
  });
  modalRoot.querySelector('#bbox-save')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    const modalLock = lockActiveModal();
    try {
      await api(`/items/${encodeURIComponent(item.id)}`, {
        method: 'PATCH',
        body: { bbox: pendingBox, revisionNote: 'Manual bounding box updated from evidence viewer.' }
      });
      await refreshAfterItemChange(item.id);
      toast(t('archive_bbox_saved'), 'success');
    } catch (error) {
      unlockActiveModal(modalLock);
      handleError(error);
      button.disabled = false;
    }
  });
  modalRoot.querySelector('#bbox-clear')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    const modalLock = lockActiveModal();
    try {
      await api(`/items/${encodeURIComponent(item.id)}`, {
        method: 'PATCH',
        body: { bbox: null, revisionNote: 'Manual bounding box cleared.' }
      });
      await refreshAfterItemChange(item.id);
      toast(t('archive_bbox_saved'), 'success');
    } catch (error) {
      unlockActiveModal(modalLock);
      handleError(error);
      button.disabled = false;
    }
  });
  modalRoot.querySelector('#item-review-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = event.submitter;
    button.disabled = true;
    const values = Object.fromEntries(new FormData(event.currentTarget));
    if (['human_confirmed', 'ai_candidate'].includes(values.state) && !values.categoryId) {
      toast(localized('该状态必须选择类别。', 'This state requires a category.'), 'error');
      button.disabled = false;
      return;
    }
    const modalLock = lockActiveModal();
    try {
      await api(`/items/${encodeURIComponent(item.id)}/review`, {
        method: 'POST',
        body: { state: values.state, categoryId: values.categoryId || null, note: values.note || '' }
      });
      await refreshAfterItemChange(item.id);
      toast(t('archive_review_saved'), 'success');
    } catch (error) {
      unlockActiveModal(modalLock);
      handleError(error);
      button.disabled = false;
    }
  });
  modalRoot.querySelector('#item-withdraw')?.addEventListener('click', async (event) => {
    if (!window.confirm(localized('撤回后该物品不进入统计，但原图与修订仍保留。继续？', 'Withdrawn items leave statistics but retain their original and revisions. Continue?'))) return;
    const button = event.currentTarget;
    button.disabled = true;
    const modalLock = lockActiveModal();
    try {
      await api(`/items/${encodeURIComponent(item.id)}/withdraw`, { method: 'POST', body: { note: 'Withdrawn from evidence viewer.' } });
      await refreshAfterItemChange(item.id);
      toast(t('toast_saved'), 'success');
    } catch (error) {
      unlockActiveModal(modalLock);
      handleError(error);
      button.disabled = false;
    }
  });
  modalRoot.querySelector('#item-restore')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    const modalLock = lockActiveModal();
    try {
      await api(`/items/${encodeURIComponent(item.id)}/restore`, { method: 'POST', body: {} });
      await refreshAfterItemChange(item.id);
      toast(t('toast_saved'), 'success');
    } catch (error) {
      unlockActiveModal(modalLock);
      handleError(error);
      button.disabled = false;
    }
  });
  modalRoot.querySelector('#perspective-open')?.addEventListener('click', () => {
    openPerspectiveModal(item).catch(handleError);
  });
  modalRoot.querySelectorAll('[data-revert-revision]').forEach((button) => button.addEventListener('click', async () => {
    if (!window.confirm(localized('恢复到此修订之前的状态？当前状态会作为新修订保留，不会删除历史。', 'Restore the state before this revision? The current state is retained as a new revision.'))) return;
    button.disabled = true;
    const modalLock = lockActiveModal();
    try {
      await api(`/revisions/${encodeURIComponent(button.dataset.revertRevision)}/revert`, { method: 'POST', body: {} });
      await refreshAfterItemChange(item.id);
      toast(t('toast_saved'), 'success');
    } catch (error) {
      unlockActiveModal(modalLock);
      handleError(error);
      button.disabled = false;
    }
  }));
}

async function refreshAfterItemChange(itemId) {
  await loadProjectData();
  await openItemDrawer(itemId);
}

async function openPerspectiveModal(item) {
  openModal(`
    <section class="modal wide">
      <div class="modal-head"><h2>${esc(t('archive_perspective'))}</h2><button class="icon-btn" data-modal-close style="color:var(--muted)">✕</button></div>
      <div class="modal-body">
        <p class="small muted" style="margin:0">${esc(t('archive_perspective_text'))}</p>
        <div class="perspective-stage" id="perspective-stage"><div class="muted">${esc(t('loading'))}</div></div>
        <div class="modal-foot" style="padding:0;border:0">
          <button class="btn btn-secondary" data-modal-close>${esc(t('cancel'))}</button>
          <button class="btn btn-primary" id="perspective-apply" disabled>${esc(t('archive_perspective_apply'))}</button>
        </div>
      </div>
    </section>
  `);
  const stage = modalRoot.querySelector('#perspective-stage');
  const imageResponse = await fetch(item.imageUrl, { credentials: 'same-origin' });
  if (!imageResponse.ok) throw new Error(`Image request failed (${imageResponse.status})`);
  const blob = await imageResponse.blob();
  if (!stage?.isConnected || modalRoot.querySelector('#perspective-stage') !== stage) return;
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  } catch {
    bitmap = await createImageBitmap(blob);
  }
  if (!stage?.isConnected || modalRoot.querySelector('#perspective-stage') !== stage) {
    bitmap.close?.();
    return;
  }
  const availableWidth = Math.max(240, Math.min(760, window.innerWidth - 96));
  const availableHeight = Math.max(220, Math.min(470, window.innerHeight * 0.52));
  const scale = Math.min(1, availableWidth / bitmap.width, availableHeight / bitmap.height);
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const wrap = document.createElement('div');
  wrap.style.cssText = `position:relative;display:inline-block;width:${width}px;height:${height}px;max-width:100%;line-height:0`;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.style.cssText = 'display:block;width:100%;height:100%';
  canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();
  wrap.appendChild(canvas);
  const points = [
    { x: 0.1, y: 0.1 },
    { x: 0.9, y: 0.1 },
    { x: 0.9, y: 0.9 },
    { x: 0.1, y: 0.9 }
  ];
  const handles = points.map((point, index) => {
    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'corner-handle';
    handle.setAttribute('aria-label', `Corner ${index + 1}`);
    handle.style.left = `${point.x * 100}%`;
    handle.style.top = `${point.y * 100}%`;
    handle.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      const move = (moveEvent) => {
        const rect = wrap.getBoundingClientRect();
        point.x = Math.max(0, Math.min(1, (moveEvent.clientX - rect.left) / rect.width));
        point.y = Math.max(0, Math.min(1, (moveEvent.clientY - rect.top) / rect.height));
        handle.style.left = `${point.x * 100}%`;
        handle.style.top = `${point.y * 100}%`;
      };
      const up = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        handle.removeEventListener('pointercancel', up);
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
      handle.addEventListener('pointercancel', up);
    });
    return handle;
  });
  stage.innerHTML = '';
  wrap.append(...handles);
  stage.appendChild(wrap);
  const applyButton = modalRoot.querySelector('#perspective-apply');
  if (!applyButton) return;
  applyButton.disabled = false;
  applyButton.addEventListener('click', async () => {
    applyButton.disabled = true;
    applyButton.textContent = t('capture_processing');
    const modalLock = lockActiveModal();
    try {
      const corrected = await perspectiveCorrect(blob, points.map((point) => ({ x: point.x, y: point.y })));
      await api(`/items/${encodeURIComponent(item.id)}/corrected`, {
        method: 'POST',
        headers: { 'content-type': 'image/jpeg' },
        body: corrected
      });
      closeModal();
      await loadProjectData();
      await openItemDrawer(item.id);
      toast(t('archive_corrected_saved'), 'success');
    } catch (error) {
      unlockActiveModal(modalLock);
      handleError(error);
      applyButton.disabled = false;
      applyButton.textContent = t('archive_perspective_apply');
    }
  });
}

function median(values) {
  const sorted = values.filter((value) => Number.isFinite(Number(value))).map(Number).sort((left, right) => left - right);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function caveatText(caveat) {
  if (caveat.includes('lack sampled area')) {
    return localized('部分批次缺少采样面积；原始计数不能解释为污染密度。', 'Some batches lack sampled area; raw counts cannot be interpreted as pollution density.');
  }
  if (caveat.includes('lack survey duration')) {
    return localized('部分批次缺少调查时长；采样工作量信息不完整。', 'Some batches lack survey duration; sampling effort is incomplete.');
  }
  if (caveat.includes('fewer than 30')) {
    return localized('有效档案少于 30 件；样本量小，不应据此做区域性结论或来源归因。', 'Fewer than 30 active items are archived; avoid regional claims or source attribution.');
  }
  return caveat;
}

function renderTrendSvg(batchCounts) {
  const batches = batchCounts.slice().sort((left, right) => String(left.surveyedAt).localeCompare(String(right.surveyedAt))).slice(-12);
  if (!batches.length) return `<div class="empty-state">${esc(localized('尚无批次趋势数据。', 'No batch trend data yet.'))}</div>`;
  const width = 720;
  const height = 230;
  const left = 42;
  const right = 16;
  const top = 18;
  const bottom = 48;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const max = Math.max(1, ...batches.map((batch) => batch.total));
  const slot = plotWidth / batches.length;
  const barWidth = Math.min(28, slot * 0.52);
  const bars = batches.map((batch, index) => {
    const x = left + slot * index + (slot - barWidth) / 2;
    const totalHeight = (batch.total / max) * plotHeight;
    const confirmedHeight = (batch.confirmed / max) * plotHeight;
    return `
      <rect x="${x.toFixed(2)}" y="${(top + plotHeight - totalHeight).toFixed(2)}" width="${barWidth.toFixed(2)}" height="${totalHeight.toFixed(2)}" rx="3" fill="#c9d9d5"><title>${esc(batch.batchCode)} total ${batch.total}</title></rect>
      <rect x="${x.toFixed(2)}" y="${(top + plotHeight - confirmedHeight).toFixed(2)}" width="${barWidth.toFixed(2)}" height="${confirmedHeight.toFixed(2)}" rx="3" fill="#0d8d96"><title>${esc(batch.batchCode)} confirmed ${batch.confirmed}</title></rect>
      <text x="${(x + barWidth / 2).toFixed(2)}" y="${height - 24}" font-size="10" text-anchor="middle" fill="#607780">${esc(String(batch.batchCode).slice(-8))}</text>
    `;
  }).join('');
  const ticks = [0, 0.5, 1].map((ratio) => {
    const y = top + plotHeight - ratio * plotHeight;
    return `<line x1="${left}" x2="${width - right}" y1="${y}" y2="${y}" stroke="#d4dfdc" stroke-width="1"/><text x="${left - 8}" y="${y + 4}" font-size="10" text-anchor="end" fill="#607780">${Math.round(max * ratio)}</text>`;
  }).join('');
  return `
    <svg class="chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(t('analysis_trend'))}">
      ${ticks}${bars}
    </svg>
    <div class="chart-legend"><span><i class="legend-dot" style="background:#c9d9d5"></i>${esc(t('analysis_total_short'))}</span><span><i class="legend-dot" style="background:#0d8d96"></i>${esc(t('analysis_confirmed_short'))}</span></div>
  `;
}

function renderCoordinateMap(batchCounts) {
  const valid = batchCounts.filter((batch) => batch.latitude != null && batch.longitude != null);
  const missing = batchCounts.filter((batch) => batch.latitude == null || batch.longitude == null);
  if (!valid.length) {
    return `<div class="empty-state"><p>${esc(t('analysis_no_coords'))}</p>${missing.length ? `<p class="small">${esc(t('analysis_missing_coords', { batches: missing.map((batch) => batch.batchCode).join(', ') }))}</p>` : ''}</div>`;
  }
  const lats = valid.map((batch) => Number(batch.latitude));
  const lons = valid.map((batch) => Number(batch.longitude));
  let minLat = Math.min(...lats);
  let maxLat = Math.max(...lats);
  let minLon = Math.min(...lons);
  let maxLon = Math.max(...lons);
  if (maxLat - minLat < 0.0001) { minLat -= 0.001; maxLat += 0.001; }
  if (maxLon - minLon < 0.0001) { minLon -= 0.001; maxLon += 0.001; }
  const width = 640;
  const height = 280;
  const pad = 42;
  const circles = valid.map((batch) => {
    const x = pad + ((Number(batch.longitude) - minLon) / (maxLon - minLon)) * (width - pad * 2);
    const y = height - pad - ((Number(batch.latitude) - minLat) / (maxLat - minLat)) * (height - pad * 2);
    const radius = 5 + Math.min(7, Math.sqrt(batch.total || 0));
    return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${radius.toFixed(1)}" fill="#0d8d96" fill-opacity=".78" stroke="#ffffff" stroke-width="2"><title>${esc(batch.batchCode)} · ${esc(batch.areaName)} · ${batch.total} items</title></circle><text x="${(x + 8).toFixed(1)}" y="${(y - 8).toFixed(1)}" font-size="10" fill="#102a38">${esc(batch.batchCode)}</text>`;
  }).join('');
  const grid = [0.25, 0.5, 0.75].map((ratio) =>
    `<line x1="${pad}" x2="${width - pad}" y1="${height * ratio}" y2="${height * ratio}" stroke="#d4dfdc"/><line x1="${width * ratio}" x2="${width * ratio}" y1="${pad}" y2="${height - pad}" stroke="#d4dfdc"/>`
  ).join('');
  return `
    <svg class="map-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(t('analysis_map'))}">
      ${grid}${circles}
      <text x="${pad}" y="${height - 12}" font-size="10" fill="#607780">lon ${minLon.toFixed(3)}–${maxLon.toFixed(3)} · lat ${minLat.toFixed(3)}–${maxLat.toFixed(3)}</text>
    </svg>
    ${missing.length ? `<p class="small muted">${esc(t('analysis_missing_coords', { batches: missing.map((batch) => batch.batchCode).join(', ') }))}</p>` : ''}
  `;
}

function buildAnomalyPrompts(batchCounts) {
  const byArea = new Map();
  for (const batch of batchCounts) {
    if (!byArea.has(batch.areaName)) byArea.set(batch.areaName, []);
    byArea.get(batch.areaName).push(batch);
  }
  const alerts = [];
  for (const [area, rows] of byArea) {
    const eligible = rows
      .filter((batch) => batch.areaM2 != null && batch.areaM2 > 0)
      .slice()
      .sort((left, right) => String(left.surveyedAt).localeCompare(String(right.surveyedAt)));
    const latest = eligible.at(-1);
    const previous = eligible.slice(0, -1);
    const previousMedian = median(previous.map((batch) => batch.confirmed));
    if (eligible.length >= 4 && latest && previousMedian != null && latest.confirmed > 0 && latest.confirmed > previousMedian * 2) {
      alerts.push({
        type: 'growth',
        text: t('analysis_alert_growth', {
          area,
          batch: latest.batchCode,
          count: latest.confirmed,
          median: Number(previousMedian.toFixed(2))
        })
      });
    } else if (eligible.length < 4) {
      alerts.push({ type: 'insufficient', text: t('analysis_alert_insufficient', { area }) });
    }
  }
  return alerts;
}

async function renderAnalysis(renderGuard = null) {
  await loadProjectData();
  if (state.route.page !== 'analysis') return;
  const report = state.report;
  const summary = report.summary;
  const categoryCounts = (report.categoryCounts || []).filter((entry) => entry.count > 0 || entry.aiCandidateCount > 0);
  const categoryMax = Math.max(1, ...categoryCounts.map((entry) => entry.count));
  const alerts = buildAnomalyPrompts(report.batchCounts || []);
  const caveats = (report.caveats || []).map(caveatText);
  if (!canCommitBackgroundRender(renderGuard)) return false;
  disposeTransientUrls();
  appRoot.innerHTML = `
    ${appHeader('analysis')}
    <main class="shell">
      ${pageHead('Interpretation with limits', t('analysis_title'), t('analysis_lead'), `<span class="badge badge-dark">${esc(formatDate(report.generatedAt))}</span>`)}
      <div class="metric-grid">
        <a class="metric-card" href="#/archive" data-nav="/archive"><small>${esc(t('analysis_total'))}</small><strong>${summary.total}</strong><span>${esc(t('analysis_click_evidence'))}</span></a>
        <a class="metric-card" href="#/archive?state=human_confirmed" data-nav="/archive?state=human_confirmed"><small>${esc(t('analysis_confirmed'))}</small><strong>${summary.human_confirmed}</strong><span>${esc(t('analysis_click_evidence'))}</span></a>
        <a class="metric-card" href="#/archive?state=ai_candidate" data-nav="/archive?state=ai_candidate"><small>${esc(t('analysis_ai'))}</small><strong>${summary.ai_candidate}</strong><span>${esc(t('analysis_click_evidence'))}</span></a>
        <a class="metric-card" href="#/archive?state=unable_to_determine" data-nav="/archive?state=unable_to_determine"><small>${esc(t('analysis_unable'))}</small><strong>${summary.unable_to_determine}</strong><span>${esc(t('analysis_click_evidence'))}</span></a>
        <a class="metric-card" href="#/archive?state=unclassified" data-nav="/archive?state=unclassified"><small>${esc(t('analysis_unclassified'))}</small><strong>${summary.unclassified}</strong><span>${esc(t('analysis_click_evidence'))}</span></a>
        <a class="metric-card" href="#/team" data-nav="/team"><small>${esc(t('team_batches'))}</small><strong>${summary.batches}</strong><span>${esc(localized(`覆盖 ${summary.categories} 个有效类别`, `${summary.categories} active category(ies)`))}</span></a>
      </div>

      <div class="analysis-grid">
        <section class="panel">
          <div class="panel-head"><h2>${esc(t('analysis_categories'))}</h2><span class="badge">${esc(localized('仅人工确认', 'Human-confirmed only'))}</span></div>
          <div class="panel-body">
            ${categoryCounts.length ? `<div class="bar-list">${categoryCounts.map((entry) => `
              <a class="bar-row" href="#/archive?categoryId=${encodeURIComponent(entry.categoryId)}&state=human_confirmed" data-nav="/archive?categoryId=${encodeURIComponent(entry.categoryId)}&state=human_confirmed" style="color:inherit;text-decoration:none">
                <span class="bar-label">${esc(entry.name)}</span>
                <div class="bar-track"><div class="bar-fill" style="width:${(entry.count / categoryMax) * 100}%"></div></div>
                <span class="bar-count">${entry.count}</span>
              </a>
            `).join('')}</div>
            ${categoryCounts.some((entry) => entry.aiCandidateCount > 0) ? `<p class="small muted" style="margin:14px 0 0">${esc(localized('AI 候选单独保留，不并入确认计数。', 'AI candidates remain separate and are excluded from confirmed counts.'))}</p>` : ''}` : `<div class="empty-state"><p>${esc(localized('尚无人工作出确认分类。', 'No human-confirmed classification yet.'))}</p></div>`}
          </div>
        </section>

        <section class="panel">
          <div class="panel-head"><h2>${esc(t('analysis_trend'))}</h2></div>
          <div class="panel-body">
            ${renderTrendSvg(report.batchCounts || [])}
            <p class="small muted" style="margin:8px 0 0">${esc(t('analysis_trend_note'))}</p>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head"><h2>${esc(t('analysis_batches'))}</h2></div>
          <div class="panel-body" style="overflow-x:auto">
            ${(report.batchCounts || []).length ? `<table class="data-table">
              <thead><tr><th>${esc(t('batch'))}</th><th>${esc(t('area'))}</th><th>${esc(t('analysis_surveyed'))}</th><th>${esc(t('analysis_effort'))}</th><th>${esc(t('analysis_total_short'))}</th><th>${esc(t('analysis_confirmed_short'))}</th><th>${esc(t('analysis_rate'))}</th></tr></thead>
              <tbody>${report.batchCounts.map((batch) => `
                <tr class="clickable" data-batch-link="${esc(batch.batchId)}">
                  <td><strong>${esc(batch.batchCode)}</strong></td><td>${esc(batch.areaName)}</td><td>${esc(formatDate(batch.surveyedAt, false))}</td>
                  <td>${batch.areaM2 != null ? `${esc(batch.areaM2)} m²` : '—'} / ${batch.durationMin != null ? `${esc(batch.durationMin)} min` : '—'}</td>
                  <td>${batch.total}</td><td>${batch.confirmed}</td><td>${batch.confirmedPer100M2 != null ? batch.confirmedPer100M2.toFixed(2) : esc(t('analysis_rate_unknown'))}</td>
                </tr>
              `).join('')}</tbody>
            </table>` : `<div class="empty-state"><p>${esc(localized('尚无采样批次。', 'No survey batches yet.'))}</p></div>`}
          </div>
        </section>

        <section class="panel">
          <div class="panel-head"><h2>${esc(t('analysis_alerts'))}</h2></div>
          <div class="panel-body">
            <div class="alert-list">
              ${alerts.length ? alerts.map((alert) => `<div class="notice ${alert.type === 'growth' ? 'notice-warn' : ''}">${esc(alert.text)}</div>`).join('') : `<div class="notice"><strong>${esc(t('analysis_alert_none'))}</strong></div>`}
            </div>
            <p class="small muted" style="margin:12px 0 0">${esc(localized('异常提示只用于决定人工回看哪个批次，不能证明污染来源或因果。', 'Anomaly prompts only prioritise human re-review; they do not prove pollution sources or causation.'))}</p>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head"><h2>${esc(t('analysis_map'))}</h2></div>
          <div class="panel-body">
            ${renderCoordinateMap(report.batchCounts || [])}
            <p class="small muted" style="margin:8px 0 0">${esc(t('analysis_map_note'))}</p>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head"><h2>${esc(t('analysis_caveats'))}</h2></div>
          <div class="panel-body">
            ${caveats.length ? `<ul class="caveat-list">${caveats.map((caveat) => `<li>${esc(caveat)}</li>`).join('')}</ul>` : `<div class="notice">${esc(t('analysis_no_caveats'))}</div>`}
            <div class="notice notice-warn" style="margin-top:12px">${esc(localized('即使没有自动告警，也不能用不同采样面积、时长或方法下的原始数量直接推断污染升降或来源。', 'Even with no automatic warning, raw counts from different areas, durations or methods cannot directly establish pollution trends or sources.'))}</div>
          </div>
        </section>
      </div>
    </main>
  `;
  appRoot.querySelectorAll('[data-batch-link]').forEach((row) =>
    row.addEventListener('click', () => navigate(`/archive?batchId=${encodeURIComponent(row.dataset.batchLink)}`))
  );
}

async function renderReview(renderGuard = null) {
  await loadProjectData();
  if (state.route.page !== 'review') return;
  const queue = await api(`/projects/${encodeURIComponent(state.projectId)}/review-queue`);
  if (state.route.page !== 'review') return;
  state.reviewQueue = queue;
  const summary = queue.summary || {};
  const archive = queue.archiveSummary || state.report?.summary || {};
  const pendingArchive = Number(archive.unclassified || 0) + Number(archive.ai_candidate || 0);
  const jobs = queue.jobs || [];
  if (!canCommitBackgroundRender(renderGuard)) return false;
  disposeTransientUrls();
  appRoot.innerHTML = `
    ${appHeader('review')}
    <main class="shell">
      ${pageHead('Human in the loop', t('review_title'), t('review_lead'), `<span class="badge ${queue.workerConnections > 0 ? 'badge-confirmed' : 'badge-unable'}">${esc(queue.activeModel || state.activeModel || '')}</span>`)}
      <div class="metric-grid review-metrics">
        <div class="metric-card"><small>${esc(t('review_pending_jobs'))}</small><strong>${summary.pendingSearchCount || 0}</strong><span>${esc(localized('按检索结果分组', 'Grouped by search job'))}</span></div>
        <div class="metric-card"><small>${esc(t('review_pending_candidates'))}</small><strong>${summary.pendingCandidateCount || 0}</strong><span>${esc(localized('等待人工判断', 'Waiting for a person'))}</span></div>
        <div class="metric-card"><small>${esc(t('review_completed_searches'))}</small><strong>${summary.completedSearchCount || 0}</strong><span>${esc(localized('含人工空题结论', 'Includes human no-match outcomes'))}</span></div>
        <a class="metric-card" href="#/archive?state=unclassified" data-nav="/archive?state=unclassified"><small>${esc(t('review_archive_pending'))}</small><strong>${pendingArchive}</strong><span>${esc(t('review_open_archive'))}</span></a>
      </div>
      ${!canReview() ? `<div class="notice notice-warn">${esc(localized('当前角色为记录员，可查看复核队列；确认、排除和空题结论需要审核员或管理员。', 'You are a recorder and can inspect the queue. Confirmation, exclusion and no-match decisions require a reviewer or admin.'))}</div>` : ''}
      <section class="review-queue-section">
        <div class="section-heading">
          <div><p class="eyebrow">${esc(localized('待处理队列', 'Pending queue'))}</p><h2>${esc(t('review_pending_jobs'))}</h2></div>
        </div>
        ${jobs.length ? `<div class="review-job-list">${jobs.map((job) => `
          <article class="review-job-card" data-review-job="${esc(job.id)}">
            <div class="review-query-thumb"><img src="${esc(job.queryImageUrl)}" alt="${esc(t('search_query_detail'))}" loading="lazy"></div>
            <div class="review-job-main">
              <div class="row between wrap">
                <div><strong>${esc(formatDate(job.completedAt))}</strong><div class="small muted mono">${esc(job.id)}</div></div>
                <span class="badge badge-ai">${job.pendingCount} ${esc(t('review_pending_candidates'))}</span>
              </div>
              <div class="review-progress" aria-label="${job.reviewedCount}/${job.candidateCount}"><span style="width:${job.candidateCount ? (job.reviewedCount / job.candidateCount) * 100 : 0}%"></span></div>
              <div class="row between wrap">
                <span class="small muted">${esc(localized('已复核', 'Reviewed'))} ${job.reviewedCount} / ${job.candidateCount} · ${esc(job.model || '')}</span>
                ${job.topSimilarity != null ? `<span class="mono">${esc(t('search_similarity_raw'))} ${Number(job.topSimilarity).toFixed(3)}</span>` : ''}
              </div>
              <div class="review-preview-row">
                ${(job.pendingPreview || []).map((candidate) => `<button class="review-preview-item" data-open-search-job="${esc(job.id)}" data-search-candidate="${esc(candidate.itemId)}"><img src="${esc(candidate.imageUrl)}" alt="${esc(candidate.itemCode)}" loading="lazy"><span>${esc(candidate.itemCode)}<b>${Number(candidate.similarity).toFixed(3)}</b></span></button>`).join('')}
              </div>
            </div>
            <div class="review-job-action"><button class="btn btn-primary" data-open-search-job="${esc(job.id)}">${esc(t('review_open'))}</button></div>
          </article>
        `).join('')}</div>` : `<div class="empty-state"><h3>${esc(t('review_empty_title'))}</h3><p>${esc(t('review_empty_text'))}</p></div>`}
      </section>
    </main>
  `;
  appRoot.querySelectorAll('[data-open-search-job]').forEach((button) => button.addEventListener('click', () => {
    if (button.dataset.searchCandidate) state.search.candidateId = button.dataset.searchCandidate;
    navigate(`/search?jobId=${encodeURIComponent(button.dataset.openSearchJob)}`);
  }));
}

async function renderSettings(renderGuard = null) {
  await loadProjectData();
  await loadSystemStatus({ force: true });
  if (state.route.page !== 'settings') return;
  const status = state.systemStatus;
  const storage = status?.storage || {};
  const diskUsedRatio = storage.diskTotalBytes
    ? Math.max(0, Math.min(100, ((storage.diskTotalBytes - (storage.diskFreeBytes || 0)) / storage.diskTotalBytes) * 100))
    : 0;
  const workerReady = Number(status?.model?.workerConnections || 0) > 0;
  const demoSecure = status?.demo?.url && /^https?:\/\//i.test(status.demo.url)
    ? status.demo.url
    : null;
  if (!canCommitBackgroundRender(renderGuard)) return false;
  disposeTransientUrls();
  appRoot.innerHTML = `
    ${appHeader('settings')}
    <main class="shell settings-shell">
      ${pageHead('System preferences', t('settings_title'), t('settings_lead'), `<button class="btn btn-secondary" id="recheck-environment">${icon('undo', 16)}${esc(t('settings_recheck'))}</button>`)}
      <div class="settings-grid">
        <section class="panel">
          <div class="panel-head"><h2>${esc(t('settings_appearance'))}</h2></div>
          <div class="panel-body stack">
            <div>
              <div class="settings-label">${esc(t('theme_label'))}</div>
              <div class="segmented-control" role="radiogroup" aria-label="${esc(t('theme_label'))}">
                ${['light', 'dark', 'system'].map((theme) => `<button type="button" data-set-theme="${theme}" class="${state.theme === theme ? 'active' : ''}" role="radio" aria-checked="${state.theme === theme}">${icon(theme === 'light' ? 'sun' : theme === 'dark' ? 'moon' : 'panel', 16)}${esc(t(`theme_${theme}`))}</button>`).join('')}
              </div>
            </div>
            <div>
              <div class="settings-label">${esc(localized('语言', 'Language'))}</div>
              <div class="segmented-control">
                <button type="button" data-set-language="zh" class="${getLanguage() === 'zh' ? 'active' : ''}">中文</button>
                <button type="button" data-set-language="en" class="${getLanguage() === 'en' ? 'active' : ''}">English</button>
              </div>
            </div>
            <p class="small muted">${esc(localized('字体与系统控件完全使用本机资源，不加载外部 CDN。', 'Typography and system controls use local resources with no external CDN.'))}</p>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head"><h2>${esc(t('settings_model'))}</h2><span class="badge ${workerReady ? 'badge-confirmed' : 'badge-unable'}">${esc(workerReady ? t('sidebar_worker_ready') : t('sidebar_worker_waiting'))}</span></div>
          <div class="panel-body">
            <dl class="detail-list">
              <div><dt>${esc(t('settings_model_active'))}</dt><dd class="mono">${esc(status?.model?.activeModel || state.activeModel || '—')}</dd></div>
              <div><dt>${esc(t('settings_worker_state'))}</dt><dd>${esc(workerReady ? t('settings_worker_ready') : t('settings_worker_waiting'))}</dd></div>
              <div><dt>${esc(localized('已连接 Worker', 'Connected workers'))}</dt><dd>${esc(status?.model?.workerConnections ?? state.workerConnections)}</dd></div>
            </dl>
            <button class="btn btn-secondary" id="settings-worker-guide">${icon('info', 16)}${esc(t('settings_worker_setup'))}</button>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head"><h2>${esc(t('settings_runtime'))}</h2></div>
          <div class="panel-body">
            <dl class="detail-list">
              <div><dt>${esc(t('settings_app_version'))}</dt><dd class="mono">${esc(status?.app?.version || '—')}</dd></div>
              <div><dt>${esc(t('settings_node_version'))}</dt><dd class="mono">${esc(status?.runtime?.node || '—')}</dd></div>
              <div><dt>${esc(t('settings_platform'))}</dt><dd class="mono">${esc(status?.runtime?.platform || '—')}</dd></div>
              <div><dt>${esc(t('settings_data_mode'))}</dt><dd>${esc(status?.runtime?.mode === 'demo' ? t('mode_demo') : t('mode_production'))}</dd></div>
            </dl>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head"><h2>${esc(t('settings_storage'))}</h2><span class="badge">${esc(storage.dataDirectoryName || 'data')}</span></div>
          <div class="panel-body stack-sm">
            <dl class="detail-list">
              <div><dt>${esc(t('settings_storage_data'))}</dt><dd>${esc(formatBytes(storage.dataBytes || 0))}</dd></div>
              <div><dt>${esc(t('settings_storage_db'))}</dt><dd>${esc(formatBytes(storage.databaseBytes || 0))}</dd></div>
              <div><dt>${esc(t('settings_storage_files'))}</dt><dd>${esc(storage.fileCount ?? 0)}</dd></div>
              <div><dt>${esc(t('settings_storage_disk'))}</dt><dd>${storage.diskFreeBytes != null ? esc(formatBytes(storage.diskFreeBytes)) : '—'}</dd></div>
            </dl>
            ${storage.diskTotalBytes ? `<div class="storage-meter" title="${diskUsedRatio.toFixed(1)}%"><span style="width:${diskUsedRatio}%"></span></div>` : ''}
            <p class="small muted">${esc(t('settings_storage_note'))}</p>
          </div>
        </section>

        <section class="panel settings-wide">
          <div class="panel-head"><h2>${esc(t('settings_demo'))}</h2><span class="badge ${status?.runtime?.mode === 'demo' ? 'badge-confirmed' : ''}">${esc(status?.runtime?.mode === 'demo' ? t('mode_demo') : t('mode_production'))}</span></div>
          <div class="panel-body row between wrap">
            <p class="small muted" style="margin:0;max-width:760px">${esc(t('settings_demo_note'))}</p>
            ${demoSecure
              ? `<a class="btn btn-secondary" href="${esc(demoSecure)}" target="_blank" rel="noopener">${icon('external', 16)}${esc(t('settings_demo_open'))}</a>`
              : `<span class="small muted">${esc(t('settings_demo_unavailable'))}</span>`}
          </div>
        </section>
      </div>
    </main>
  `;
  appRoot.querySelector('#recheck-environment')?.addEventListener('click', async (event) => {
    event.currentTarget.disabled = true;
    await loadSystemStatus({ force: true });
    toast(localized('运行环境状态已重新读取。', 'Runtime status refreshed.'), 'success');
    await renderSettings();
  });
  appRoot.querySelector('#settings-worker-guide')?.addEventListener('click', openWorkerGuide);
  appRoot.querySelectorAll('[data-set-theme]').forEach((button) => button.addEventListener('click', async () => {
    applyTheme(button.dataset.setTheme);
    await renderSettings();
  }));
  appRoot.querySelectorAll('[data-set-language]').forEach((button) => button.addEventListener('click', async () => {
    setLanguage(button.dataset.setLanguage);
    await renderSettings();
  }));
}

function openWorkerGuide() {
  openModal(`
    <section class="modal">
      <div class="modal-head"><h2>${esc(t('modal_worker_title'))}</h2><button class="icon-btn" data-modal-close style="color:var(--muted)">✕</button></div>
      <div class="modal-body">
        <p style="margin:0">${esc(t('modal_worker_text'))}</p>
        <div class="notice notice-warn">
          <strong>${esc(localized('安全边界', 'Security boundary'))}</strong>
          <p>${esc(localized('worker-config.json 含 Bearer token，只能通过安全渠道复制到受信任的 Windows 电脑；不要提交到 Git、聊天群或浏览器。', 'worker-config.json contains a Bearer token. Copy it only through a secure channel to a trusted Windows PC; never commit it to Git, chat groups or a browser.'))}</p>
        </div>
        <div class="mono" style="background:var(--paper);padding:12px;border-radius:10px">${esc(state.activeModel || 'dinov2-small-onnx')} · 384 dimensions · SSE</div>
      </div>
      <div class="modal-foot"><button class="btn btn-primary" data-modal-close>${esc(t('modal_ok'))}</button></div>
    </section>
  `);
}

function renderMemberRows() {
  return (state.members || []).map((member) => `
    <tr>
      <td><strong>${esc(member.display_name || member.username)}</strong><div class="small muted">@${esc(member.username)}</div></td>
      <td>${canAdmin()
        ? `<select data-member-role="${esc(member.user_id)}" aria-label="${esc(t('team_invite_role'))}">${['recorder', 'reviewer', 'admin'].map((role) => `<option value="${role}" ${member.role === role ? 'selected' : ''}>${esc(roleLabel(role))}</option>`).join('')}</select>`
        : `<span class="badge badge-ocean">${esc(roleLabel(member.role))}</span>`}</td>
      <td>${esc(formatDate(member.joined_at, false))}</td>
    </tr>
  `).join('');
}

async function renderTeam(renderGuard = null) {
  await Promise.all([loadProjectData({ members: true }), loadWorkerStatus()]);
  if (state.route.page !== 'team') return;
  const report = state.report;
  const status = state.workerStatus || { workers: [], connected: state.workerConnections, activeModel: state.activeModel };
  const workerRows = status.workers || [];
  const exportBase = `/api/projects/${encodeURIComponent(state.projectId)}/reports`;
  if (!canCommitBackgroundRender(renderGuard)) return false;
  disposeTransientUrls();
  appRoot.innerHTML = `
    ${appHeader('team')}
    <main class="shell">
      ${pageHead('Team & audit', t('team_title'), t('team_lead'), `<span class="badge badge-dark">${esc(roleLabel(state.project?.role))}</span>`)}
      <div class="team-grid">
        <section class="panel">
          <div class="panel-head"><h2>${esc(t('team_members'))}</h2><span class="badge">${state.members.length}</span></div>
          <div class="panel-body" style="overflow-x:auto">
            <table class="data-table"><thead><tr><th>${esc(localized('成员', 'Member'))}</th><th>${esc(t('team_invite_role'))}</th><th>${esc(localized('加入时间', 'Joined'))}</th></tr></thead><tbody>${renderMemberRows()}</tbody></table>
            ${canAdmin() ? '' : `<p class="small muted" style="margin:12px 0 0">${esc(localized('只有管理员可以修改成员角色。', 'Only admins can change member roles.'))}</p>`}
          </div>
        </section>

        <section class="panel">
          <div class="panel-head"><h2>${esc(t('team_invites'))}</h2></div>
          <div class="panel-body">
            ${canAdmin() ? `
              <form id="invite-form" class="stack-sm">
                <div class="form-grid">
                  <div class="field"><label>${esc(t('team_invite_role'))}</label><select name="role"><option value="recorder">${esc(roleLabel('recorder'))}</option><option value="reviewer">${esc(roleLabel('reviewer'))}</option><option value="admin">${esc(roleLabel('admin'))}</option></select></div>
                  <div class="field"><label>${esc(t('team_invite_hours'))}</label><input name="ttlHours" type="number" min="1" max="720" value="72"></div>
                </div>
                <button class="btn btn-primary" type="submit">${esc(t('team_invite_create'))}</button>
              </form>
              <div id="invite-result"></div>
              <p class="small muted" style="margin:10px 0 0">${esc(t('team_invite_once'))}</p>
            ` : `<div class="notice notice-warn">${esc(localized('只有管理员可以创建一次性邀请码。', 'Only admins can create one-time invites.'))}</div>`}
          </div>
        </section>

        <section class="panel">
          <div class="panel-head"><h2>${esc(t('team_worker'))}</h2><button class="btn btn-sm btn-secondary" data-open-worker>${esc(localized('接入说明', 'Setup guide'))}</button></div>
          <div class="panel-body stack-sm" style="overflow-x:auto">
            <div class="notice ${status.connected > 0 ? '' : 'notice-warn'}">
              <strong>${esc(status.connected > 0 ? t('worker_connected') : t('worker_offline'))}</strong>
              <p>${esc(t('team_worker_model'))}: <span class="mono">${esc(status.activeModel || state.activeModel || '')}</span> · ${esc(t('team_worker_connected'))}: ${status.connected}</p>
            </div>
            ${workerRows.length ? `<table class="data-table"><thead><tr><th>${esc(localized('计算端', 'Worker'))}</th><th>${esc(t('status'))}</th><th>${esc(localized('最近连接', 'Last seen'))}</th></tr></thead><tbody>${workerRows.map((worker) => `
              <tr><td><strong>${esc(worker.name)}</strong><div class="mono muted">${esc(worker.id)}</div></td><td><span class="badge ${worker.online ? 'badge-confirmed' : 'badge-unclassified'}">${esc(worker.online ? t('online') : t('offline'))}</span></td><td>${esc(formatDate(worker.last_seen_at))}</td></tr>
            `).join('')}</tbody></table>` : `<p class="small muted" style="margin:0">${esc(t('team_worker_none'))}</p>`}
            ${canAdmin() ? `<div><button class="btn btn-secondary" id="reindex-button">${esc(t('team_reindex'))}</button></div>` : ''}
          </div>
        </section>

        <section class="panel">
          <div class="panel-head"><h2>${esc(t('team_exports'))}</h2></div>
          <div class="panel-body stack-sm">
            <div class="btn-row">
              <a class="btn btn-primary" href="${exportBase}/export.csv" download>${esc(t('team_export_csv'))}</a>
              <a class="btn btn-secondary" href="${exportBase}/export.pdf" download>${esc(t('team_export_pdf'))}</a>
              <a class="btn btn-secondary" href="#/report" data-nav="/report">${esc(t('team_export_print'))}</a>
            </div>
            <p class="small muted" style="margin:0">${esc(t('team_export_note'))}</p>
            <div class="divider"></div>
            <p class="small muted" style="margin:0">${esc(t('team_backup_note'))}</p>
          </div>
        </section>

        <section class="panel" style="grid-column:1/-1">
          <div class="panel-head"><h2>${esc(t('team_batches'))}</h2><a class="btn btn-sm btn-secondary" href="#/capture" data-nav="/capture">${esc(t('batch_create'))}</a></div>
          <div class="panel-body" style="overflow-x:auto">
            ${(report.batches || []).length ? `<table class="data-table">
              <thead><tr><th>${esc(t('batch'))}</th><th>${esc(t('area'))}</th><th>${esc(t('analysis_surveyed'))}</th><th>${esc(t('batch_area_m2'))}</th><th>${esc(t('batch_duration'))}</th><th>${esc(t('batch_lat'))} / ${esc(t('batch_lon'))}</th><th>${esc(t('analysis_total_short'))}</th><th>${esc(t('actions'))}</th></tr></thead>
              <tbody>${report.batches.map((batch) => {
                const count = (report.batchCounts || []).find((entry) => entry.batchId === batch.id);
                return `<tr>
                  <td><strong>${esc(batch.code)}</strong><div class="small muted">${esc(batch.id)}</div></td>
                  <td>${esc(batch.area_name)}</td><td>${esc(formatDate(batch.surveyed_at))}</td>
                  <td>${batch.area_m2 != null ? `${esc(batch.area_m2)} m²` : esc(t('unknown'))}</td>
                  <td>${batch.duration_min != null ? `${esc(batch.duration_min)} min` : esc(t('unknown'))}</td>
                  <td>${batch.latitude != null && batch.longitude != null ? `${Number(batch.latitude).toFixed(5)}, ${Number(batch.longitude).toFixed(5)}` : esc(t('unknown'))}</td>
                  <td>${count?.total ?? 0}</td>
                  <td><button class="btn btn-sm btn-secondary" data-edit-batch="${esc(batch.id)}">${esc(localized('编辑工作量', 'Edit effort'))}</button></td>
                </tr>`;
              }).join('')}</tbody>
            </table>` : `<div class="empty-state"><h3>${esc(t('capture_no_batch'))}</h3></div>`}
          </div>
        </section>
      </div>
    </main>
  `;

  appRoot.querySelectorAll('[data-member-role]').forEach((select) => select.addEventListener('change', async () => {
    select.disabled = true;
    try {
      await api(`/projects/${encodeURIComponent(state.projectId)}/members/${encodeURIComponent(select.dataset.memberRole)}`, {
        method: 'PATCH',
        body: { role: select.value, note: 'Role updated from team workspace.' }
      });
      await loadProjectData({ members: true });
      toast(t('team_member_role_updated'), 'success');
      await renderTeam();
    } catch (error) {
      handleError(error);
      select.disabled = false;
    }
  }));
  appRoot.querySelector('#invite-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = event.submitter;
    button.disabled = true;
    const body = Object.fromEntries(new FormData(event.currentTarget));
    try {
      const result = await api(`/projects/${encodeURIComponent(state.projectId)}/invites`, { method: 'POST', body });
      const invite = result.invite;
      const inviteUrl = `${location.origin}${location.pathname}#/auth?mode=register&invite=${encodeURIComponent(invite.token)}`;
      const resultRoot = appRoot.querySelector('#invite-result');
      resultRoot.innerHTML = `
        <div class="invite-result">
          <div class="small">${esc(t('team_invite_once'))}</div>
          <code>${esc(invite.token)}</code>
          <div class="small" style="margin-top:8px">${esc(localized('角色', 'Role'))}: ${esc(roleLabel(invite.role))} · ${esc(localized('到期', 'Expires'))}: ${esc(formatDate(invite.expiresAt))}</div>
          <button class="btn btn-sm btn-cyan" type="button" data-copy="${esc(inviteUrl)}" style="margin-top:10px">${esc(localized('复制邀请链接', 'Copy invite link'))}</button>
        </div>
      `;
      button.disabled = false;
    } catch (error) {
      handleError(error);
      button.disabled = false;
    }
  });
  appRoot.querySelector('#reindex-button')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const result = await api(`/projects/${encodeURIComponent(state.projectId)}/reindex`, { method: 'POST', body: {} });
      toast(t('team_reindex_done', { count: result.queued }), 'success');
      button.disabled = false;
    } catch (error) {
      handleError(error);
      button.disabled = false;
    }
  });
  appRoot.querySelectorAll('[data-open-worker]').forEach((button) => button.addEventListener('click', openWorkerGuide));
  appRoot.querySelectorAll('[data-edit-batch]').forEach((button) => button.addEventListener('click', () => {
    const batch = (report.batches || []).find((entry) => entry.id === button.dataset.editBatch);
    if (batch) openBatchEditModal(batch);
  }));
}

function openBatchEditModal(batch) {
  let localDate = '';
  const date = new Date(batch.surveyed_at);
  if (Number.isFinite(date.getTime())) localDate = toLocalDateTimeInput(date);
  openModal(`
    <section class="modal">
      <div class="modal-head"><h2>${esc(batch.code)} · ${esc(t('team_batches'))}</h2><button class="icon-btn" data-modal-close style="color:var(--muted)">✕</button></div>
      <form id="batch-edit-form" class="modal-body">
        <div class="form-grid">
          <div class="field span-2"><label>${esc(t('batch_area'))}</label><input name="areaName" required value="${esc(batch.area_name)}"></div>
          <div class="field"><label>${esc(t('batch_date'))}</label><input name="surveyedAt" type="datetime-local" required value="${esc(localDate)}"></div>
          <div class="field"><label>${esc(t('batch_area_m2'))}</label><input name="areaM2" type="number" min="0" step="0.01" value="${batch.area_m2 ?? ''}"></div>
          <div class="field"><label>${esc(t('batch_duration'))}</label><input name="durationMin" type="number" min="0" step="1" value="${batch.duration_min ?? ''}"></div>
          <div class="field"><label>${esc(t('batch_lat'))}</label><input name="latitude" type="number" step="any" value="${batch.latitude ?? ''}"></div>
          <div class="field"><label>${esc(t('batch_lon'))}</label><input name="longitude" type="number" step="any" value="${batch.longitude ?? ''}"></div>
          <div class="field"><label>${esc(localized('修订说明', 'Revision note'))}</label><input name="note" maxlength="500" placeholder="${esc(localized('为什么修改这些工作量数据', 'Why these effort values changed'))}"></div>
          <div class="field span-all"><label>${esc(t('batch_notes'))}</label><textarea name="notes">${esc(batch.notes || '')}</textarea></div>
        </div>
        <div class="modal-foot" style="padding:0;border:0"><button class="btn btn-secondary" type="button" data-modal-close>${esc(t('cancel'))}</button><button class="btn btn-primary" type="submit">${esc(t('save'))}</button></div>
      </form>
    </section>
  `);
  modalRoot.querySelector('#batch-edit-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = event.submitter;
    button.disabled = true;
    const body = Object.fromEntries(new FormData(event.currentTarget));
    try {
      await api(`/batches/${encodeURIComponent(batch.id)}`, { method: 'PATCH', body });
      closeModal();
      await loadProjectData({ members: true });
      toast(t('toast_saved'), 'success');
      await renderTeam();
    } catch (error) {
      handleError(error);
      button.disabled = false;
    }
  });
}

async function renderReport(renderGuard = null) {
  if (!state.projectId) {
    renderLanding();
    return;
  }
  await loadProjectData();
  if (state.route.page !== 'report') return;
  const report = state.report;
  const summary = report.summary;
  const itemCode = (id) => (report.items || []).find((item) => item.id === id)?.item_code || id;
  const evidenceLinks = (ids, stateValue = '') => ids.map((id) => {
    const suffix = stateValue ? `&state=${encodeURIComponent(stateValue)}` : '';
    return `<a href="#/archive?item=${encodeURIComponent(id)}${suffix}" data-nav="/archive?item=${encodeURIComponent(id)}${suffix}" class="badge badge-ocean" title="${esc(id)}">${esc(itemCode(id))}</a>`;
  }).join(' ');
  const caveats = (report.caveats || []).map(caveatText);

  if (!canCommitBackgroundRender(renderGuard)) return false;
  disposeTransientUrls();
  appRoot.innerHTML = `
    ${appHeader('')}
    <main class="shell report-page">
      <div class="row between wrap" style="margin-bottom:20px">
        <div><p class="eyebrow">Traceable evidence report</p><h1 style="margin:0 0 5px;font-size:36px;letter-spacing:-.035em">${esc(t('report_title'))}</h1><div class="muted">${esc(state.project.name)} · ${esc(t('report_generated'))}: ${esc(formatDate(report.generatedAt))}</div></div>
        <button class="btn btn-primary no-print" id="report-print">${esc(t('report_print'))}</button>
      </div>
      <div class="notice no-print" style="margin-bottom:18px">${esc(t('team_export_note'))}</div>

      <section class="panel" style="margin-bottom:18px">
        <div class="panel-head"><h2>${esc(t('report_summary'))}</h2><span class="badge badge-dark">${esc(report.projectId)}</span></div>
        <div class="panel-body">
          <div class="meta-grid">
            <div class="meta-cell"><small>${esc(t('analysis_total'))}</small><strong>${summary.total}</strong></div>
            <div class="meta-cell"><small>${esc(t('analysis_confirmed'))}</small><strong>${summary.human_confirmed}</strong></div>
            <div class="meta-cell"><small>${esc(t('analysis_ai'))}</small><strong>${summary.ai_candidate}</strong></div>
            <div class="meta-cell"><small>${esc(t('analysis_unable'))}</small><strong>${summary.unable_to_determine}</strong></div>
            <div class="meta-cell"><small>${esc(t('analysis_unclassified'))}</small><strong>${summary.unclassified}</strong></div>
            <div class="meta-cell"><small>${esc(t('state_withdrawn'))}</small><strong>${summary.withdrawn}</strong></div>
          </div>
        </div>
      </section>

      <section class="panel" style="margin-bottom:18px">
        <div class="panel-head"><h2>${esc(t('report_categories'))}</h2></div>
        <div class="panel-body" style="overflow-x:auto">
          ${(report.categoryCounts || []).length ? `<table class="data-table">
            <thead><tr><th>${esc(t('category'))}</th><th>${esc(t('category_definition'))}</th><th>${esc(t('analysis_confirmed_short'))}</th><th>${esc(t('analysis_ai'))}</th><th>${esc(localized('原图证据', 'Original evidence'))}</th></tr></thead>
            <tbody>${report.categoryCounts.map((entry) => `
              <tr><td><strong>${esc(entry.name)}</strong><div class="mono muted">${esc(entry.categoryId)}</div></td><td>${esc(entry.definition || '—')}</td><td><a href="#/archive?categoryId=${encodeURIComponent(entry.categoryId)}&state=human_confirmed" data-nav="/archive?categoryId=${encodeURIComponent(entry.categoryId)}&state=human_confirmed"><strong>${entry.count}</strong></a></td><td>${entry.aiCandidateCount}</td><td>${evidenceLinks(entry.itemIds) || '—'}</td></tr>
            `).join('')}</tbody>
          </table>` : `<div class="empty-state">${esc(t('none'))}</div>`}
        </div>
      </section>

      <section class="panel" style="margin-bottom:18px">
        <div class="panel-head"><h2>${esc(t('report_batches'))}</h2></div>
        <div class="panel-body" style="overflow-x:auto">
          ${(report.batchCounts || []).length ? `<table class="data-table">
            <thead><tr><th>${esc(t('batch'))}</th><th>${esc(t('area'))}</th><th>${esc(t('analysis_surveyed'))}</th><th>${esc(t('batch_area_m2'))}</th><th>${esc(t('batch_duration'))}</th><th>${esc(t('analysis_total_short'))}</th><th>${esc(t('analysis_confirmed_short'))}</th><th>${esc(t('analysis_rate'))}</th><th>${esc(localized('确认证据', 'Confirmed evidence'))}</th></tr></thead>
            <tbody>${report.batchCounts.map((batch) => `
              <tr><td><strong>${esc(batch.batchCode)}</strong></td><td>${esc(batch.areaName)}</td><td>${esc(formatDate(batch.surveyedAt))}</td><td>${batch.areaM2 ?? esc(t('unknown'))}</td><td>${batch.durationMin ?? esc(t('unknown'))}</td><td>${batch.total}</td><td>${batch.confirmed}</td><td>${batch.confirmedPer100M2 != null ? batch.confirmedPer100M2.toFixed(2) : '—'}</td><td>${evidenceLinks(batch.confirmedItemIds, 'human_confirmed') || '—'}</td></tr>
            `).join('')}</tbody>
          </table>` : `<div class="empty-state">${esc(t('none'))}</div>`}
        </div>
      </section>

      <section class="panel" style="margin-bottom:18px">
        <div class="panel-head"><h2>${esc(t('report_state_evidence'))}</h2></div>
        <div class="panel-body stack-sm">
          ${['human_confirmed', 'ai_candidate', 'unable_to_determine', 'unclassified'].map((stateValue) => `
            <div class="row wrap"><strong style="min-width:150px">${esc(stateLabel(stateValue))} (${report.stateEvidence?.[stateValue]?.length || 0})</strong><div class="row wrap">${evidenceLinks(report.stateEvidence?.[stateValue] || [], stateValue) || `<span class="muted">${esc(t('none'))}</span>`}</div></div>
          `).join('')}
        </div>
      </section>

      <section class="panel" style="margin-bottom:18px">
        <div class="panel-head"><h2>${esc(t('report_caveats'))}</h2></div>
        <div class="panel-body stack-sm">
          ${caveats.length ? `<ul class="caveat-list">${caveats.map((caveat) => `<li>${esc(caveat)}</li>`).join('')}</ul>` : `<p class="muted">${esc(t('analysis_no_caveats'))}</p>`}
          <div class="notice notice-warn">${esc(t('report_disclaimer'))}</div>
        </div>
      </section>
      <footer class="landing-footer" style="padding:20px 0">TideTrace · ${esc(localized('每个统计数字都返回可验证原图与修订记录。', 'Every statistic returns to an original image and revision history.'))}</footer>
    </main>
  `;
  appRoot.querySelector('#report-print')?.addEventListener('click', () => window.print());
}

function closeDrawer() {
  drawerRequestSerial += 1;
  state.drawer = null;
  closeModal();
  if (state.route.page === 'archive') {
    const query = new URLSearchParams(state.route.query);
    if (query.has('item')) {
      query.delete('item');
      const next = query.toString();
      navigate(`/archive${next ? `?${next}` : ''}`);
    } else {
      renderArchive().catch(handleError);
    }
  } else if (state.route.page === 'search') {
    renderSearch().catch(handleError);
  } else {
    renderCurrentPage().catch(handleError);
  }
}

async function toggleLanguage() {
  setLanguage(getLanguage() === 'zh' ? 'en' : 'zh');
  await renderCurrentPage();
}

async function logout() {
  try {
    await api('/auth/logout', { method: 'POST', body: {} });
  } catch {
    // Local session state is cleared even if the server is temporarily unreachable.
  }
  if ('caches' in window) await caches.delete('tidetrace-api-v1').catch(() => false);
  disconnectProjectEvents();
  if (state.search.queryPreviewUrl) URL.revokeObjectURL(state.search.queryPreviewUrl);
  state.me = null;
  state.projects = [];
  state.projectId = null;
  state.project = null;
  state.report = null;
  state.search = defaultSearchState();
  localStorage.removeItem('tidetrace.projectId');
  localStorage.removeItem('tidetrace.batchId');
  navigate('/home');
}

async function handleGlobalClick(event) {
  const actionTarget = event.target.closest('[data-action]');
  if (actionTarget) {
    const action = actionTarget.dataset.action;
    if (action === 'toggle-sidebar') {
      state.sidebarCollapsed = !state.sidebarCollapsed;
      localStorage.setItem('tidetrace.sidebarCollapsed', state.sidebarCollapsed ? '1' : '0');
      syncChromeState();
      return;
    }
    if (action === 'open-sidebar') {
      state.sidebarOpen = true;
      syncChromeState();
      return;
    }
    if (action === 'close-sidebar') {
      state.sidebarOpen = false;
      syncChromeState();
      return;
    }
    if (action === 'focus-mode') {
      state.focusMode = !state.focusMode;
      state.sidebarOpen = false;
      localStorage.setItem('tidetrace.focusMode', state.focusMode ? '1' : '0');
      syncChromeState();
      await renderCurrentPage();
      return;
    }
    if (action === 'theme-cycle') {
      const nextTheme = state.theme === 'light' ? 'dark' : state.theme === 'dark' ? 'system' : 'light';
      applyTheme(nextTheme);
      await renderCurrentPage();
      return;
    }
    if (action === 'dismiss-onboarding') {
      state.onboardingDismissed = true;
      localStorage.setItem('tidetrace.onboarding.v1', '1');
      await renderCurrentPage();
      return;
    }
    if (action === 'lang-toggle') {
      // setLanguage updates <html lang> before the current route finishes
      // re-rendering. Disable this button for that window so a fast second
      // click cannot hit a different control at the same coordinates after
      // the DOM replacement.
      actionTarget.disabled = true;
      try {
        await toggleLanguage();
      } finally {
        actionTarget.disabled = false;
      }
      return;
    }
    if (action === 'logout') {
      await logout();
      return;
    }
  }
  const copyTarget = event.target.closest('[data-copy]');
  if (copyTarget) {
    try {
      await navigator.clipboard.writeText(copyTarget.dataset.copy);
      toast(t('toast_copied'), 'success');
    } catch {
      toast(localized('复制失败，请手动选择文本。', 'Copy failed; select the text manually.'), 'error');
    }
  }
}

function handleSearchShortcut(event) {
  if (state.route.page !== 'search' || modalRoot.hasChildNodes()) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (state.interaction.pendingActions > 0) return;
  const target = event.target;
  if (target?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
  const current = selectedSearchCandidate(state.search.job);
  if (!current) return;
  const key = event.key.toLowerCase();
  if (key === 'arrowleft' || key === 'arrowright') {
    event.preventDefault();
    moveSearchSelection(state.search.job, key === 'arrowleft' ? -1 : 1);
    renderSearch().catch(handleError);
  } else if (key === 'f') {
    event.preventDefault();
    runSearchReviewAction(() => toggleSearchFavorite(current.itemId)).catch(handleError);
  } else if (key === 'z') {
    event.preventDefault();
    runSearchReviewAction(() => undoSearchDecision(current.itemId)).catch(handleError);
  } else if (canReview() && key === 'enter') {
    event.preventDefault();
    openSearchConfirmModal(current);
  } else if (canReview() && key === 'x') {
    event.preventDefault();
    runSearchReviewAction(() => applySearchDecision(current.itemId, 'excluded')).catch(handleError);
  } else if (canReview() && key === 'u') {
    event.preventDefault();
    runSearchReviewAction(() => applySearchDecision(current.itemId, 'uncertain')).catch(handleError);
  }
}

async function init() {
  setLanguage(localStorage.getItem('tidetrace.language') || 'zh');
  applyTheme();
  syncChromeState();
  document.addEventListener('click', (event) => {
    handleGlobalClick(event).catch(handleError);
  });
  document.addEventListener('change', (event) => {
    if (event.target.id === 'project-switcher') {
      selectProject(event.target.value).catch(handleError);
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && modalRoot.hasChildNodes()) {
      if (state.drawer) closeDrawer();
      else closeModal();
      return;
    }
    handleSearchShortcut(event);
  });
  document.addEventListener('pointerdown', () => {
    state.interaction.pointerDown = true;
    state.interaction.lastPointerAt = Date.now();
    state.interaction.renderEpoch += 1;
  }, true);
  document.addEventListener('pointermove', () => {
    state.interaction.lastPointerAt = Date.now();
  }, { capture: true, passive: true });
  const finishPointerInteraction = () => {
    state.interaction.pointerDown = false;
    state.interaction.lastPointerAt = Date.now();
  };
  document.addEventListener('pointerup', finishPointerInteraction, true);
  document.addEventListener('pointercancel', finishPointerInteraction, true);
  window.addEventListener('hashchange', () => {
    route().catch(handleError);
  });
  window.addEventListener('online', () => {
    if (state.me) {
      toast(localized('网络已恢复，开始同步本机队列。', 'Network restored. Syncing the local queue.'), 'success');
      syncOutbox().catch(handleError);
    }
  });
  window.addEventListener('offline', () => {
    toast(localized('当前离线。采集仍会保存在本机，联网后一次同步。', 'Offline. Capture remains in the local queue and syncs once when online.'));
  });
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
    if (state.theme === 'system') {
      applyTheme('system');
      renderCurrentPage().catch(handleError);
    }
  });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  try {
    const result = await api('/auth/me');
    state.me = result.user;
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401)) handleError(error);
    state.me = null;
  }
  if (state.me) {
    try {
      await loadProjects();
      if (state.projectId) {
        await selectProject(state.projectId, { rerender: false });
      }
    } catch (error) {
      handleError(error);
    }
  }
  await route();
}

init().catch((error) => {
  appRoot.innerHTML = `<main class="auth-wrap"><section class="auth-card"><h1>${esc(localized('启动失败', 'Startup failed'))}</h1><p>${esc(error.message)}</p><button class="btn btn-primary" id="boot-retry">${esc(t('retry'))}</button></section></main>`;
  document.getElementById('boot-retry')?.addEventListener('click', () => location.reload());
});
