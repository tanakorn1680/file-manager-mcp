// ── GitHub File Manager — app.js ──────────────────────────────────────────

'use strict';

// ── State ──────────────────────────────────────────────────────────────────
const state = {
  repos: [],
  currentRepo: null,
  currentBranch: 'main',
  currentPath: '',
  files: [],
  branches: [],
  selectMode: false,
  selected: new Set(), // file paths
  uploadMode: 'files', // 'files' | 'zip'
  uploadFiles: [],     // File[] for regular upload
  uploadZip: null,     // File for zip upload
  editingFile: null,   // { path, sha, name }
  editorDirty: false,  // true when textarea has unsaved changes
  editorOriginal: '',  // original content loaded from GitHub
  actionTarget: null,  // file item being actioned
  repoActionTarget: null, // { name, branch, private } for repo action sheet
  pendingNavCallback: null, // fn to call after unsaved-changes dialog resolves
  // Staging area: path → { path, sha, name, content (base64), originalContent }
  stagedFiles: new Map(),
  editMode: 'quick', // 'quick' | 'stage'
  releases: [],
  currentRelease: null, // full release object incl. assets, while on detail screen
};

// ── API ────────────────────────────────────────────────────────────────────
const API = '/api/github';

async function api(action, params = {}, method = 'GET') {
  let res;
  if (method === 'GET') {
    const q = new URLSearchParams({ action, ...params });
    res = await fetch(`${API}?${q}`);
  } else {
    res = await fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...params }),
    });
  }

  // Vercel rejects an oversized request body (>4.5MB) before it ever
  // reaches our handler, returning a plain-text/HTML 413 rather than the
  // { ok, error } JSON our own code returns. Without this check that shows
  // up to the user as a cryptic "Unexpected token < in JSON" — surface the
  // real cause instead. This is the specific failure this app hits when a
  // single upload/upload-batch payload is too large.
  if (res.status === 413) {
    throw new Error('This batch is too large for a single request (over the 4.5MB server limit). Try again with fewer or smaller files per upload.');
  }

  let data;
  try {
    data = await res.json();
  } catch (parseErr) {
    throw new Error(`Server returned an unexpected response (HTTP ${res.status}). It may be temporarily unavailable — please try again.`);
  }

  if (!data.ok) throw new Error(data.error || 'Unknown error');
  return data.data;
}

// ── Batch upload helper ───────────────────────────────────────────────────
// Vercel serverless functions hard-cap the request body at 4.5MB — this is
// not configurable on any plan. Base64 inflates raw bytes by ~1.37x, and
// each entry also carries JSON overhead (path string, braces, escaping).
// So any "upload" call with an unbounded file list can fail outright on
// large ZIPs or large batches of files (100MB+, 1000+ files). This helper
// splits an already-in-memory list of {content: base64, ...} items into
// batches that stay well under the ceiling, and commits each batch as its
// own 'upload' call. For very large sets this means multiple commits
// instead of one — that's the tradeoff for staying under the payload limit
// reliably rather than failing outright.
//
// File-count cap, explained: the backend now inlines text files straight
// into the tree-create call (no per-file request), but binary files
// (images, executables, archives, fonts) still need an individual
// POST /git/blobs each, done sequentially to stay under GitHub's secondary
// rate limit. On Vercel Hobby, a serverless function is killed at 10
// seconds — there is no way to know from here which files in a batch are
// binary before the server decodes them, so the cap has to assume the
// worst case (every file in the batch is binary) and still finish in time.
// At roughly 400ms per sequential blob-create round trip, ~17 binary files
// is the safe ceiling for a 10s budget; 20 leaves a little headroom removed
// for the tree/commit/ref calls that always run. Text-heavy batches (most
// real uploads) finish far faster than this cap implies, since text files
// skip the per-file blob call entirely — this number only protects the
// worst case, not the typical case.
const UPLOAD_BATCH_MAX_BYTES = 3.5 * 1024 * 1024; // budget for base64 content
const UPLOAD_BATCH_MAX_FILES = 20; // safe even if every file in the batch is binary

// Split `items` (each with a base64 `content` field) into batches under the
// byte/count budget. Pure — does no I/O, just groups an already-read list.
function splitIntoBatches(items) {
  const batches = [];
  let current = [];
  let currentBytes = 0;

  for (const item of items) {
    const size = item.content ? item.content.length : 0;
    const wouldOverflow = current.length > 0 &&
      (currentBytes + size > UPLOAD_BATCH_MAX_BYTES || current.length >= UPLOAD_BATCH_MAX_FILES);
    if (wouldOverflow) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += size;
  }
  if (current.length) batches.push(current);
  return batches;
}

// Commit a list of {path, content, sha?} items via one or more 'upload'
// calls, batched under the payload limit. Calls onProgress(doneCount,
// totalCount, batchNum, batchCount) after each batch lands.
async function uploadInBatches({ repo, branch, items, message, onProgress }) {
  const batches = splitIntoBatches(items);
  const batchCount = batches.length;
  let done = 0;

  for (let b = 0; b < batchCount; b++) {
    const batch = batches[b];
    const label = batchCount > 1 ? `${message} (batch ${b + 1}/${batchCount})` : message;
    try {
      await api('upload', {
        repo, branch,
        files: batch.map(f => ({ path: f.path, content: f.content, sha: f.sha })),
        message: label,
      }, 'POST');
    } catch (err) {
      throw new Error(`Batch ${b + 1}/${batchCount} (files ${done + 1}-${done + batch.length} of ${items.length}) failed: ${err.message}`);
    }
    done += batch.length;
    if (onProgress) onProgress(done, items.length, b + 1, batchCount);
  }

  return { committed: done, batchCount };
}

// ── Helpers ────────────────────────────────────────────────────────────────
function $(id) { return document.getElementById(id); }

function showScreen(name) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  $(`screen-${name}`).classList.add('active');
}

let toastTimer;
function toast(msg, type = '', duration = 3000) {
  const el = $('toast');
  el.textContent = msg;
  el.className = type ? `show ${type}` : 'show';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, duration);
}

function formatSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function isTextFile(name) {
  const ext = name.split('.').pop().toLowerCase();
  return [
    'txt','md','html','htm','css','js','ts','jsx','tsx','json','xml',
    'yaml','yml','toml','ini','cfg','conf','sh','bash','zsh','py','rb',
    'php','java','c','cpp','h','hpp','cs','go','rs','swift','kt','vue',
    'svelte','sql','gitignore','env','lock','log','csv','svg','dockerfile',
    'makefile','editorconfig','prettierrc','eslintrc','babelrc',
  ].includes(ext) || !name.includes('.');
}

function b64ToBlob(b64, type = 'application/octet-stream') {
  const binary = atob(b64);
  const arr = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) arr[i] = binary.charCodeAt(i);
  return new Blob([arr], { type });
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = e => resolve(e.target.result.split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function overlayOpen(id) { $(id).classList.add('active'); }
function overlayClose(id) { $(id).classList.remove('active'); }

// In-app replacement for window.confirm(): the browser's native confirm()
// renders as a system dialog that ignores all page CSS, so on a dark-themed
// page it shows up as a jarring light-mode popup. This reuses the app's own
// overlay/dialog styling (and therefore the dark theme) and resolves the
// same way confirm() would — true for OK, false for Cancel/dismiss —
// so call sites can keep writing `if (!(await appConfirm(...))) return;`.
function appConfirm(body, title = 'Are you sure?') {
  return new Promise(resolve => {
    $('app-confirm-title').textContent = title;
    $('app-confirm-body').textContent = body;
    overlayOpen('overlay-app-confirm');

    const cleanup = (result) => {
      overlayClose('overlay-app-confirm');
      $('btn-app-confirm-ok').removeEventListener('click', onOk);
      $('btn-app-confirm-cancel').removeEventListener('click', onCancel);
      $('overlay-app-confirm').removeEventListener('click', onBackdrop);
      resolve(result);
    };
    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);
    const onBackdrop = (e) => { if (e.target === $('overlay-app-confirm')) cleanup(false); };

    $('btn-app-confirm-ok').addEventListener('click', onOk);
    $('btn-app-confirm-cancel').addEventListener('click', onCancel);
    $('overlay-app-confirm').addEventListener('click', onBackdrop);
  });
}

function setLoading(listEl, msg = 'Loading…') {
  listEl.innerHTML = `<div class="loading-overlay"><div>
    <div class="spinner" style="margin-bottom:12px"></div>
    <div style="text-align:center;color:var(--text-muted);font-size:14px">${msg}</div>
  </div></div>`;
}

function setError(listEl, msg, retryFn) {
  listEl.innerHTML = `<div class="state-msg">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
      <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
    </svg>
    <p>${msg}</p>
    ${retryFn ? `<button class="btn btn-outline retry-btn">Retry</button>` : ''}
  </div>`;
  if (retryFn) listEl.querySelector('.retry-btn').onclick = retryFn;
}

// ── SVG Icons ──────────────────────────────────────────────────────────────
const SVG = {
  folder: `<svg class="folder-ico" viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4c-1.11 0-2 .89-2 2v12a2 2 0 002 2h16a2 2 0 002-2V8a2 2 0 00-2-2h-8l-2-2z"/></svg>`,
  file: `<svg class="file-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`,
  check: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg>`,
  repo: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3h18v18H3zM12 8v8M8 12h8"/></svg>`,
};

// ── Repo Screen ────────────────────────────────────────────────────────────
async function loadRepos() {
  const list = $('repo-list');
  setLoading(list, 'Loading repositories…');
  try {
    state.repos = await api('repos');
    renderRepos(state.repos);
  } catch (err) {
    setError(list, err.message, loadRepos);
  }
}

function renderRepos(repos) {
  const list = $('repo-list');
  if (!repos.length) {
    list.innerHTML = `<div class="state-msg"><p>No repositories found.</p></div>`;
    return;
  }
  list.innerHTML = repos.map(r => `
    <div class="repo-item" data-name="${r.name}" data-branch="${r.defaultBranch || 'main'}" data-private="${r.private}">
      <div class="repo-icon">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 00-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0020 4.77 5.07 5.07 0 0019.91 1S18.73.65 16 2.48a13.38 13.38 0 00-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 005 4.77a5.44 5.44 0 00-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 009 18.13V22"/>
        </svg>
      </div>
      <div class="repo-info">
        <div class="repo-name">${r.name.split('/')[1] || r.name}</div>
        ${r.description ? `<div class="repo-desc">${r.description}</div>` : ''}
      </div>
      <span class="repo-badge ${r.private ? 'private' : 'public'}">
        ${r.private ? 'Private' : 'Public'}
      </span>
      <button class="repo-edit-btn" data-repo="${r.name}" data-branch="${r.defaultBranch || 'main'}" aria-label="Edit">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/>
          <path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/>
        </svg>
      </button>
      <button class="repo-more-btn" data-repo="${r.name}" data-branch="${r.defaultBranch || 'main'}" data-private="${r.private}" aria-label="More options">
        <svg viewBox="0 0 24 24" fill="currentColor">
          <circle cx="12" cy="5" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="12" cy="19" r="1.5"/>
        </svg>
      </button>
    </div>
  `).join('');

  list.querySelectorAll('.repo-item').forEach(el => {
    el.addEventListener('click', () => openRepo(el.dataset.name, el.dataset.branch));
    // Long-press → open repo action sheet
    let pressTimer;
    el.addEventListener('touchstart', () => {
      pressTimer = setTimeout(() => openRepoAction(el.dataset.name, el.dataset.branch, el.dataset.private === 'true'), 500);
    }, { passive: true });
    el.addEventListener('touchend', () => clearTimeout(pressTimer), { passive: true });
    el.addEventListener('touchmove', () => clearTimeout(pressTimer), { passive: true });
    el.addEventListener('contextmenu', e => { e.preventDefault(); openRepoAction(el.dataset.name, el.dataset.branch, el.dataset.private === 'true'); });
  });

  // Three-dot button → repo action sheet (stop propagation so row click doesn't fire)
  list.querySelectorAll('.repo-more-btn').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      openRepoAction(btn.dataset.repo, btn.dataset.branch, btn.dataset.private === 'true');
    });
  });

  // Edit button → edit mode sheet
  list.querySelectorAll('.repo-edit-btn').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      openEditModeSheet(btn.dataset.repo, btn.dataset.branch);
    });
  });
}

function confirmVisibility(repo, currentlyPrivate) {
  const toPrivate = !currentlyPrivate;
  $('vis-repo-name').textContent = repo.split('/')[1] || repo;
  $('vis-current').textContent = currentlyPrivate ? 'Private' : 'Public';
  $('vis-target').textContent = toPrivate ? 'Private' : 'Public';
  $('vis-warning').textContent = toPrivate
    ? 'The repository will no longer be publicly accessible.'
    : 'Anyone on the internet will be able to see this repository.';
  $('btn-vis-confirm').textContent = `Make ${toPrivate ? 'Private' : 'Public'}`;
  $('btn-vis-confirm').className = `btn ${toPrivate ? 'btn-outline' : 'btn-danger'}`;
  overlayOpen('overlay-visibility');
  $('btn-vis-confirm').onclick = () => doSetVisibility(repo, toPrivate);
}

async function doSetVisibility(repo, toPrivate) {
  overlayClose('overlay-visibility');
  toast('Updating…');
  try {
    await api('setVisibility', { repo, private: toPrivate }, 'POST');
    // Update local state
    const r = state.repos.find(x => x.name === repo);
    if (r) r.private = toPrivate;
    toast(`Set to ${toPrivate ? 'Private' : 'Public'}`, 'success');
    renderRepos(state.repos);
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ── Repo Action Sheet ──────────────────────────────────────────────────────
function openRepoAction(name, branch, isPrivate) {
  state.repoActionTarget = { name, branch, isPrivate };
  $('repo-action-name').textContent = name.split('/')[1] || name;
  overlayOpen('overlay-repo-action');
}

$('repo-action-open').addEventListener('click', () => {
  overlayClose('overlay-repo-action');
  const { name, branch } = state.repoActionTarget;
  openRepo(name, branch);
});

$('repo-action-visibility').addEventListener('click', () => {
  overlayClose('overlay-repo-action');
  const { name, isPrivate } = state.repoActionTarget;
  confirmVisibility(name, isPrivate);
});

$('repo-action-delete').addEventListener('click', () => {
  overlayClose('overlay-repo-action');
  openDeleteRepoDialog(state.repoActionTarget.name);
});

$('overlay-repo-action').addEventListener('click', e => {
  if (e.target === $('overlay-repo-action')) overlayClose('overlay-repo-action');
});

// ── Create Repository ──────────────────────────────────────────────────────
$('btn-create-repo').addEventListener('click', () => {
  $('create-repo-name').value = '';
  $('create-repo-desc').value = '';
  $('toggle-repo-private').setAttribute('aria-pressed', 'false');
  $('toggle-repo-init').setAttribute('aria-pressed', 'true');
  // Remove any old hint
  const oldHint = $('overlay-create-repo').querySelector('.field-hint');
  if (oldHint) oldHint.remove();
  overlayOpen('overlay-create-repo');
  setTimeout(() => $('create-repo-name').focus(), 300);
});

// Toggle buttons inside create-repo dialog
$('toggle-repo-private').addEventListener('click', () => {
  const pressed = $('toggle-repo-private').getAttribute('aria-pressed') === 'true';
  $('toggle-repo-private').setAttribute('aria-pressed', String(!pressed));
});
$('toggle-repo-init').addEventListener('click', () => {
  const pressed = $('toggle-repo-init').getAttribute('aria-pressed') === 'true';
  $('toggle-repo-init').setAttribute('aria-pressed', String(!pressed));
});

// Validate repo name while typing
$('create-repo-name').addEventListener('input', () => {
  const val = $('create-repo-name').value.trim();
  let hint = $('overlay-create-repo').querySelector('.field-hint');
  if (!hint) {
    hint = document.createElement('p');
    hint.className = 'field-hint';
    $('create-repo-name').insertAdjacentElement('afterend', hint);
  }
  if (!val) { hint.textContent = ''; hint.className = 'field-hint'; return; }
  if (/^[a-zA-Z0-9._-]+$/.test(val)) {
    hint.textContent = '✓ Valid name';
    hint.className = 'field-hint ok';
  } else {
    hint.textContent = 'Use letters, numbers, hyphens, underscores, or dots only.';
    hint.className = 'field-hint error';
  }
});

$('btn-create-repo-cancel').addEventListener('click', () => overlayClose('overlay-create-repo'));
$('overlay-create-repo').addEventListener('click', e => {
  if (e.target === $('overlay-create-repo')) overlayClose('overlay-create-repo');
});

$('btn-create-repo-confirm').addEventListener('click', async () => {
  const name = $('create-repo-name').value.trim();
  if (!name) { toast('Repository name is required', 'error'); return; }
  if (!/^[a-zA-Z0-9._-]+$/.test(name)) { toast('Invalid repository name', 'error'); return; }

  const description = $('create-repo-desc').value.trim();
  const isPrivate = $('toggle-repo-private').getAttribute('aria-pressed') === 'true';
  const autoInit = $('toggle-repo-init').getAttribute('aria-pressed') === 'true';

  $('btn-create-repo-confirm').disabled = true;
  overlayClose('overlay-create-repo');
  toast('Creating repository…');

  try {
    const repo = await api('createRepo', { name, description, private: isPrivate, autoInit }, 'POST');
    state.repos.unshift(repo);
    renderRepos(state.repos);
    toast(`Repository "${name}" created`, 'success');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    $('btn-create-repo-confirm').disabled = false;
  }
});

$('create-repo-name').addEventListener('keydown', e => { if (e.key === 'Enter') $('btn-create-repo-confirm').click(); });

// ── Delete Repository ──────────────────────────────────────────────────────
function openDeleteRepoDialog(fullName) {
  const shortName = fullName.split('/')[1] || fullName;
  $('delete-repo-name-label').textContent = `"${shortName}"`;
  $('delete-repo-confirm-input').value = '';
  $('delete-repo-confirm-input').placeholder = shortName;
  $('delete-repo-confirm-input').classList.remove('match');
  $('btn-delete-repo-confirm').disabled = true;
  overlayOpen('overlay-delete-repo');
  setTimeout(() => $('delete-repo-confirm-input').focus(), 300);
  // Store target for confirm handler
  $('btn-delete-repo-confirm').dataset.target = fullName;
}

$('delete-repo-confirm-input').addEventListener('input', () => {
  const fullName = $('btn-delete-repo-confirm').dataset.target || '';
  const shortName = fullName.split('/')[1] || fullName;
  const val = $('delete-repo-confirm-input').value;
  const match = val === shortName;
  $('btn-delete-repo-confirm').disabled = !match;
  $('delete-repo-confirm-input').classList.toggle('match', match);
});

$('btn-delete-repo-cancel').addEventListener('click', () => overlayClose('overlay-delete-repo'));
$('overlay-delete-repo').addEventListener('click', e => {
  if (e.target === $('overlay-delete-repo')) overlayClose('overlay-delete-repo');
});

$('btn-delete-repo-confirm').addEventListener('click', async () => {
  const fullName = $('btn-delete-repo-confirm').dataset.target;
  if (!fullName) return;
  $('btn-delete-repo-confirm').disabled = true;
  overlayClose('overlay-delete-repo');
  toast('Deleting repository…');
  try {
    await api('deleteRepo', { repo: fullName }, 'POST');
    state.repos = state.repos.filter(r => r.name !== fullName);
    renderRepos(state.repos);
    toast('Repository deleted', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('btn-refresh-repos').addEventListener('click', loadRepos);

$('repo-search').addEventListener('input', e => {
  const q = e.target.value.toLowerCase();
  const filtered = state.repos.filter(r =>
    r.name.toLowerCase().includes(q) ||
    (r.description || '').toLowerCase().includes(q)
  );
  renderRepos(filtered);
});

// ── Edit Mode Sheet ────────────────────────────────────────────────────────
function openEditModeSheet(name, branch) {
  state.repoActionTarget = { name, branch };
  $('edit-mode-repo-name').textContent = name.split('/')[1] || name;
  overlayOpen('overlay-edit-mode');
}

$('edit-mode-quick').addEventListener('click', () => {
  overlayClose('overlay-edit-mode');
  const { name, branch } = state.repoActionTarget;
  state.editMode = 'quick';
  openRepo(name, branch);
});

$('edit-mode-stage').addEventListener('click', () => {
  overlayClose('overlay-edit-mode');
  const { name, branch } = state.repoActionTarget;
  state.editMode = 'stage';
  openRepo(name, branch);
});

$('overlay-edit-mode').addEventListener('click', e => {
  if (e.target === $('overlay-edit-mode')) overlayClose('overlay-edit-mode');
});

// ── File Screen ────────────────────────────────────────────────────────────
async function openRepo(name, branch) {
  // If switching to a different repo, clear staged files from the old one
  if (state.currentRepo !== name) {
    state.stagedFiles.clear();
  }
  state.currentRepo = name;
  state.currentBranch = branch || 'main';
  state.currentPath = '';
  state.selectMode = false;
  state.selected.clear();
  $('files-repo-name').textContent = name.split('/')[1] || name;
  $('branch-label').textContent = state.currentBranch;

  // Show Commit all button only in Stage Mode
  $('btn-commit-staged').style.display = state.editMode === 'stage' ? '' : 'none';
  $('staged-badge').style.display = 'none';

  showScreen('files');
  updateSelectBar();
  updateStagedBadge();
  await Promise.all([loadFiles(), loadBranches()]);
}

async function loadFiles() {
  const list = $('file-list');
  setLoading(list);
  updateBreadcrumb();
  try {
    state.files = await api('tree', {
      repo: state.currentRepo,
      path: state.currentPath,
      branch: state.currentBranch,
    });
    renderFiles();
  } catch (err) {
    const is404 = err.message.includes('404') || err.message.toLowerCase().includes('not found');
    const msg = is404 && state.currentPath === '' ? 'Repository is empty or branch not found.' : err.message;
    setError(list, msg, loadFiles);
  }
}

function renderFiles() {
  const list = $('file-list');

  // Build display list: exclude delete-staged, include staged-new not yet on GitHub
  const deletedPaths = new Set(
    [...state.stagedFiles.values()]
      .filter(sf => sf.action === 'delete')
      .map(sf => sf.path)
  );
  const displayFiles = state.files.filter(f => !deletedPaths.has(f.path));
  state.stagedFiles.forEach((sf, path) => {
    if ((sf.action === 'create' || sf.action === 'upload') &&
        !displayFiles.find(f => f.path === path)) {
      displayFiles.push({ path, name: sf.name, type: 'file', sha: null, size: null });
    }
  });

  if (!displayFiles.length) {
    list.innerHTML = `<div class="state-msg">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
        <path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/>
      </svg>
      <p>This folder is empty.</p>
    </div>`;
    return;
  }

  list.innerHTML = displayFiles.map(f => {
    const isDir = f.type === 'dir';
    const sel = state.selected.has(f.path);
    const staged = state.stagedFiles.has(f.path);
    return `
    <div class="file-item ${sel ? 'selected' : ''} ${staged ? 'file-staged' : ''}" data-path="${f.path}" data-type="${f.type}" data-sha="${f.sha || ''}" data-name="${f.name}">
      <div class="file-icon">${isDir ? SVG.folder : SVG.file}</div>
      <span class="file-name">${f.name}</span>
      ${staged ? `<span class="stage-dot" title="Staged"></span>` : ''}
      ${!isDir && f.size ? `<span class="file-size">${formatSize(f.size)}</span>` : ''}
      <div class="file-check">${SVG.check}</div>
    </div>`;
  }).join('');

  list.querySelectorAll('.file-item').forEach(el => {
    el.addEventListener('click', e => handleFileClick(el));
    el.addEventListener('contextmenu', e => { e.preventDefault(); enterSelectMode(el); });
    // Long press for select mode
    let pressTimer;
    el.addEventListener('touchstart', () => {
      pressTimer = setTimeout(() => enterSelectMode(el), 500);
    }, { passive: true });
    el.addEventListener('touchend', () => clearTimeout(pressTimer), { passive: true });
    el.addEventListener('touchmove', () => clearTimeout(pressTimer), { passive: true });
  });
}

function handleFileClick(el) {
  const { path, type } = el.dataset;
  if (state.selectMode) {
    toggleSelect(el, path);
    return;
  }
  if (type === 'dir') {
    state.currentPath = path;
    loadFiles();
  } else {
    openFileAction(el);
  }
}

function toggleSelect(el, path) {
  if (state.selected.has(path)) {
    state.selected.delete(path);
    el.classList.remove('selected');
  } else {
    state.selected.add(path);
    el.classList.add('selected');
  }
  updateSelectBar();
}

function enterSelectMode(el) {
  if (!state.selectMode) {
    state.selectMode = true;
    updateSelectBar();
    $('fab-add').style.display = 'none';
  }
  const path = el.dataset.path;
  if (!state.selected.has(path)) {
    state.selected.add(path);
    el.classList.add('selected');
    updateSelectBar();
  }
}

function exitSelectMode() {
  state.selectMode = false;
  state.selected.clear();
  $('fab-add').style.display = '';
  updateSelectBar();
  document.querySelectorAll('.file-item.selected').forEach(el => el.classList.remove('selected'));
}

function updateSelectBar() {
  const bar = $('select-bar');
  if (state.selectMode) {
    bar.classList.add('active');
    $('select-count').textContent = `${state.selected.size} selected`;
  } else {
    bar.classList.remove('active');
  }
}

$('btn-select-mode').addEventListener('click', () => {
  if (state.selectMode) exitSelectMode();
  else { state.selectMode = true; updateSelectBar(); $('fab-add').style.display = 'none'; }
});
$('btn-cancel-select').addEventListener('click', exitSelectMode);

$('btn-select-delete').addEventListener('click', async () => {
  const paths = [...state.selected];
  const filesInfo = paths.map(p => {
    const f = state.files.find(x => x.path === p);
    return f;
  }).filter(Boolean);
  confirmDelete(filesInfo);
});

$('btn-select-download').addEventListener('click', async () => {
  const paths = [...state.selected];
  const filesInfo = paths.map(p => state.files.find(x => x.path === p)).filter(f => f && f.type === 'file');
  if (!filesInfo.length) { toast('No files selected', 'error'); return; }
  await downloadMultiple(filesInfo);
  exitSelectMode();
});

// ── Breadcrumb ─────────────────────────────────────────────────────────────
function updateBreadcrumb() {
  const bc = $('breadcrumb');
  const parts = state.currentPath ? state.currentPath.split('/') : [];
  let html = `<span class="breadcrumb-item" data-path="">Root</span>`;
  parts.forEach((part, i) => {
    const path = parts.slice(0, i + 1).join('/');
    html += `<span class="breadcrumb-sep">›</span>
      <span class="breadcrumb-item" data-path="${path}">${part}</span>`;
  });
  bc.innerHTML = html;
  bc.querySelectorAll('.breadcrumb-item').forEach(el => {
    el.addEventListener('click', () => {
      if (el.dataset.path !== state.currentPath) {
        state.currentPath = el.dataset.path;
        loadFiles();
      }
    });
  });
}

// ── Back navigation ────────────────────────────────────────────────────────
$('btn-back-files').addEventListener('click', () => {
  if (state.selectMode) { exitSelectMode(); return; }
  if (state.currentPath) {
    const parts = state.currentPath.split('/');
    parts.pop();
    state.currentPath = parts.join('/');
    loadFiles();
  } else {
    // Guard: warn if there are staged but uncommitted files
    if (state.stagedFiles.size > 0) {
      guardStagedBack(() => {
        state.stagedFiles.clear();
        updateStagedBadge();
        showScreen('repos');
      });
    } else {
      showScreen('repos');
    }
  }
});

// ── Branch selector ────────────────────────────────────────────────────────
async function loadBranches() {
  try {
    state.branches = await api('branches', { repo: state.currentRepo });
    renderBranchDropdown();
  } catch {}
}

function renderBranchDropdown() {
  const dd = $('branch-dropdown');
  dd.innerHTML = state.branches.map(b => `
    <div class="dropdown-item ${b === state.currentBranch ? 'active' : ''}" data-branch="${b}">
      ${b} ${b === state.currentBranch ? '✓' : ''}
    </div>
  `).join('');
  dd.querySelectorAll('.dropdown-item').forEach(el => {
    el.addEventListener('click', () => {
      state.currentBranch = el.dataset.branch;
      $('branch-label').textContent = state.currentBranch;
      dd.classList.remove('open');
      loadFiles();
    });
  });
}

$('btn-branch').addEventListener('click', e => {
  e.stopPropagation();
  $('branch-dropdown').classList.toggle('open');
});
document.addEventListener('click', () => $('branch-dropdown').classList.remove('open'));

// ── File Action Sheet ──────────────────────────────────────────────────────
function openFileAction(el) {
  const { path, type, sha, name } = el.dataset;
  state.actionTarget = { path, type, sha, name };
  $('action-file-name').textContent = name;

  const isDir = type === 'dir';
  // Folders: hide Open/Edit/Download/Rename — show only Delete
  $('action-open').style.display = isDir ? 'none' : '';
  $('action-edit').style.display = (isDir || !isTextFile(name)) ? 'none' : '';
  $('action-download').style.display = isDir ? 'none' : '';
  $('action-rename').style.display = isDir ? 'none' : '';

  overlayOpen('overlay-file-action');
}

$('action-open').addEventListener('click', async () => {
  overlayClose('overlay-file-action');
  const { path, name } = state.actionTarget;
  try {
    const data = await api('file', { repo: state.currentRepo, path, branch: state.currentBranch });
    const blob = b64ToBlob(data.content);
    downloadBlob(blob, name);
  } catch (err) { toast(err.message, 'error'); }
});

$('action-edit').addEventListener('click', () => {
  overlayClose('overlay-file-action');
  openEditor(state.actionTarget);
});

$('action-download').addEventListener('click', async () => {
  overlayClose('overlay-file-action');
  await downloadSingle(state.actionTarget);
});

$('action-rename').addEventListener('click', () => {
  overlayClose('overlay-file-action');
  $('rename-input').value = state.actionTarget.name;
  overlayOpen('overlay-rename');
  setTimeout(() => $('rename-input').focus(), 300);
});

$('action-delete').addEventListener('click', () => {
  overlayClose('overlay-file-action');
  confirmDelete([state.actionTarget]);
});

// close sheet when clicking overlay bg
$('overlay-file-action').addEventListener('click', e => {
  if (e.target === $('overlay-file-action')) overlayClose('overlay-file-action');
});
$('overlay-fab').addEventListener('click', e => {
  if (e.target === $('overlay-fab')) overlayClose('overlay-fab');
});

// ── Download ───────────────────────────────────────────────────────────────
async function downloadSingle(file) {
  try {
    toast('Downloading…');
    const data = await api('file', { repo: state.currentRepo, path: file.path, branch: state.currentBranch });
    const blob = b64ToBlob(data.content);
    downloadBlob(blob, file.name);
  } catch (err) { toast(err.message, 'error'); }
}

async function downloadMultiple(files) {
  if (files.length === 1) { await downloadSingle(files[0]); return; }
  try {
    toast('Preparing download…');
    const data = await api('download', { repo: state.currentRepo, branch: state.currentBranch, files }, 'POST');
    const zip = new JSZip();
    data.files.forEach(f => zip.file(f.path, f.content, { base64: true }));
    const blob = await zip.generateAsync({ type: 'blob' });
    const repoShort = state.currentRepo.split('/')[1] || state.currentRepo;
    downloadBlob(blob, `${repoShort}-files.zip`);
    toast(`Downloaded ${files.length} files`, 'success');
  } catch (err) { toast(err.message, 'error'); }
}

// ── Delete ─────────────────────────────────────────────────────────────────
function confirmDelete(filesInfo) {
  const count = filesInfo.length;
  const hasFolder = filesInfo.some(f => f.type === 'dir');
  $('confirm-delete-title').textContent = count === 1
    ? `Delete "${filesInfo[0].name}"?`
    : `Delete ${count} items?`;
  $('confirm-delete-body').textContent = hasFolder
    ? 'This will delete the folder and all its contents. This cannot be undone.'
    : count === 1 ? 'This action cannot be undone.' : `This will permanently delete ${count} items.`;
  overlayOpen('overlay-confirm-delete');
  $('btn-delete-confirm').onclick = () => doDelete(filesInfo);
}

async function doDelete(filesInfo) {
  overlayClose('overlay-confirm-delete');

  // Stage Mode: queue deletions in memory — do NOT push to GitHub yet
  if (state.editMode === 'stage') {
    filesInfo.forEach(f => {
      state.stagedFiles.set(f.path, {
        path: f.path,
        name: f.name,
        sha: f.sha || null,
        type: f.type,
        action: 'delete', // mark as delete action
        content: null,
      });
    });
    updateStagedBadge();
    const count = filesInfo.length;
    toast(`${count} file${count > 1 ? 's' : ''} staged for deletion`, 'success');
    exitSelectMode();
    renderFiles(); // hide deleted files from list immediately
    return;
  }

  // Quick Edit: commit immediately
  toast('Deleting…');
  try {
    const count = filesInfo.length;
    await api('delete', {
      repo: state.currentRepo,
      branch: state.currentBranch,
      files: filesInfo.map(f => ({ path: f.path, sha: f.sha || null, type: f.type })),
      message: count === 1 ? `Delete ${filesInfo[0].name}` : `Delete ${count} items`,
    }, 'POST');
    toast('Deleted successfully', 'success');
    exitSelectMode();
    loadFiles();
  } catch (err) { toast(err.message, 'error'); }
}

$('btn-delete-cancel').addEventListener('click', () => overlayClose('overlay-confirm-delete'));
$('overlay-confirm-delete').addEventListener('click', e => {
  if (e.target === $('overlay-confirm-delete')) overlayClose('overlay-confirm-delete');
});

// ── Rename ─────────────────────────────────────────────────────────────────
$('btn-rename-cancel').addEventListener('click', () => overlayClose('overlay-rename'));
$('btn-rename-confirm').addEventListener('click', async () => {
  const newName = $('rename-input').value.trim();
  if (!newName) return;
  const { path, name } = state.actionTarget;
  const dir = path.includes('/') ? path.substring(0, path.lastIndexOf('/') + 1) : '';
  const newPath = dir + newName;
  overlayClose('overlay-rename');
  try {
    toast('Renaming…');
    await api('rename', {
      repo: state.currentRepo,
      branch: state.currentBranch,
      oldPath: path,
      newPath,
    }, 'POST');
    toast('Renamed', 'success');
    loadFiles();
  } catch (err) { toast(err.message, 'error'); }
});
$('rename-input').addEventListener('keydown', e => { if (e.key === 'Enter') $('btn-rename-confirm').click(); });

// ── New File ───────────────────────────────────────────────────────────────
$('btn-new-file-cancel').addEventListener('click', () => overlayClose('overlay-new-file'));
$('btn-new-file-confirm').addEventListener('click', async () => {
  const name = $('new-file-input').value.trim();
  if (!name) return;
  const path = state.currentPath ? `${state.currentPath}/${name}` : name;
  overlayClose('overlay-new-file');

  // Stage Mode: queue new file in memory — do NOT push to GitHub yet
  if (state.editMode === 'stage') {
    state.stagedFiles.set(path, {
      path,
      name,
      sha: null,
      type: 'file',
      action: 'create',
      content: btoa(''),
    });
    updateStagedBadge();
    toast(`Staged new file "${name}" — press Commit All to apply`, 'success');
    renderFiles();
    return;
  }

  // Quick Edit: commit immediately
  try {
    toast('Creating…');
    await api('create', {
      repo: state.currentRepo,
      branch: state.currentBranch,
      path,
      content: btoa(''),
      message: `Create ${name}`,
    }, 'POST');
    toast(`Created ${name}`, 'success');
    await loadFiles();
    // open editor for the new file
    const f = state.files.find(x => x.path === path);
    if (f && isTextFile(name)) openEditor({ path, sha: f.sha, name });
  } catch (err) { toast(err.message, 'error'); }
});
$('new-file-input').addEventListener('keydown', e => { if (e.key === 'Enter') $('btn-new-file-confirm').click(); });

// ── New Folder ─────────────────────────────────────────────────────────────
$('btn-new-folder-cancel').addEventListener('click', () => overlayClose('overlay-new-folder'));
$('btn-new-folder-confirm').addEventListener('click', async () => {
  const name = $('new-folder-input').value.trim();
  if (!name) return;
  const gitkeepPath = state.currentPath ? `${state.currentPath}/${name}/.gitkeep` : `${name}/.gitkeep`;
  overlayClose('overlay-new-folder');

  // Stage Mode: queue new folder (.gitkeep) in memory — do NOT push to GitHub yet
  if (state.editMode === 'stage') {
    state.stagedFiles.set(gitkeepPath, {
      path: gitkeepPath,
      name: `${name}/.gitkeep`,
      sha: null,
      type: 'file',
      action: 'create',
      content: btoa(''),
    });
    updateStagedBadge();
    toast(`Staged new folder "${name}" — press Commit All to apply`, 'success');
    renderFiles();
    return;
  }

  // Quick Edit: commit immediately
  try {
    toast('Creating folder…');
    await api('create', {
      repo: state.currentRepo,
      branch: state.currentBranch,
      path: gitkeepPath,
      content: btoa(''),
      message: `Create folder ${name}`,
    }, 'POST');
    toast(`Folder created`, 'success');
    loadFiles();
  } catch (err) { toast(err.message, 'error'); }
});
$('new-folder-input').addEventListener('keydown', e => { if (e.key === 'Enter') $('btn-new-folder-confirm').click(); });

// ── FAB Menu ───────────────────────────────────────────────────────────────
$('fab-add').addEventListener('click', () => {
  const path = state.currentPath || '/';
  $('fab-sheet-path').textContent = path;
  overlayOpen('overlay-fab');
});

$('fab-upload-files').addEventListener('click', () => {
  overlayClose('overlay-fab');
  openUploadScreen('files');
});
$('fab-upload-zip').addEventListener('click', () => {
  overlayClose('overlay-fab');
  openUploadScreen('zip');
});
$('fab-new-file').addEventListener('click', () => {
  overlayClose('overlay-fab');
  $('new-file-input').value = '';
  overlayOpen('overlay-new-file');
  setTimeout(() => $('new-file-input').focus(), 300);
});
$('fab-new-folder').addEventListener('click', () => {
  overlayClose('overlay-fab');
  $('new-folder-input').value = '';
  overlayOpen('overlay-new-folder');
  setTimeout(() => $('new-folder-input').focus(), 300);
});

// ── Upload Screen ──────────────────────────────────────────────────────────
function openUploadScreen(mode) {
  state.uploadMode = mode;
  state.uploadFiles = [];
  state.uploadZip = null;

  $('upload-screen-title').textContent = mode === 'zip' ? 'Upload ZIP' : 'Upload Files';
  $('upload-zone-text').textContent = mode === 'zip' ? 'Tap to select ZIP file' : 'Tap to select files';
  $('upload-zone-sub').textContent = mode === 'zip' ? 'or drag & drop .zip here' : 'or drag & drop here';
  $('upload-file-list').style.display = 'none';
  $('upload-file-list').innerHTML = '';
  $('upload-actions').style.display = 'none';
  $('upload-commit-wrap').style.display = 'none';
  $('upload-progress-wrap').style.display = 'none';
  $('upload-progress-bar').style.width = '0%';
  $('btn-upload-label').textContent = mode === 'zip' ? 'Upload & Extract' : 'Upload';
  $('upload-commit-msg').value = mode === 'zip' ? 'Upload ZIP contents' : 'Upload files';

  showScreen('upload');
}

$('btn-back-upload').addEventListener('click', () => {
  showScreen('files');
});

// Drop zone
const dropZone = $('upload-drop-zone');

dropZone.addEventListener('click', () => {
  if (state.uploadMode === 'zip') $('file-input-zip').click();
  else $('file-input-regular').click();
});

['dragenter','dragover'].forEach(ev => {
  dropZone.addEventListener(ev, e => { e.preventDefault(); dropZone.classList.add('drag-over'); });
});
['dragleave','drop'].forEach(ev => {
  dropZone.addEventListener(ev, e => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    if (ev === 'drop') handleDroppedFiles(e.dataTransfer.files);
  });
});

$('file-input-regular').addEventListener('change', e => handleDroppedFiles(e.target.files));
$('file-input-zip').addEventListener('change', e => handleDroppedFiles(e.target.files));

function handleDroppedFiles(fileList) {
  if (!fileList.length) return;
  if (state.uploadMode === 'zip') {
    const zip = fileList[0];
    if (!zip.name.endsWith('.zip')) { toast('Please select a ZIP file', 'error'); return; }
    state.uploadZip = zip;
    renderUploadList([zip]);
  } else {
    state.uploadFiles = Array.from(fileList);
    renderUploadList(state.uploadFiles);
  }
}

// File names can contain characters like < > & (common from exports/
// downloads on some systems); these must be escaped before going into
// innerHTML or a crafted file name could inject markup/scripts.
function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// Rendering one DOM row per file is fine for normal selections, but with
// 1000+ files (a large batch or a ZIP's contents shown flat) building that
// many nodes up front can noticeably stall the page. Above this count, show
// a summary instead of per-file rows — per-file status still isn't needed
// for the upload logic itself, only for user feedback.
const UPLOAD_LIST_ROW_CAP = 300;

function renderUploadList(files) {
  const ul = $('upload-file-list');

  if (files.length > UPLOAD_LIST_ROW_CAP) {
    const totalSize = files.reduce((sum, f) => sum + (f.size || 0), 0);
    ul.innerHTML = `
      <div class="file-row" id="file-row-0">
        <span class="file-row-name">${files.length} files selected</span>
        <span class="file-row-status" id="row-status-0">${formatSize(totalSize)}</span>
      </div>
    `;
  } else {
    ul.innerHTML = files.map((f, i) => `
      <div class="file-row" id="file-row-${i}">
        <span class="file-row-name">${escapeHtml(f.name)}</span>
        <span class="file-row-status" id="row-status-${i}">${formatSize(f.size)}</span>
      </div>
    `).join('');
  }
  ul.style.display = 'block';
  $('upload-commit-wrap').style.display = 'block';
  $('upload-actions').style.display = 'block';
}

$('btn-do-upload').addEventListener('click', async () => {
  const btn = $('btn-do-upload');
  btn.disabled = true;
  $('upload-progress-wrap').style.display = 'block';

  try {
    if (state.uploadMode === 'zip') {
      await doZipUpload();
    } else {
      await doFilesUpload();
    }
  } finally {
    btn.disabled = false;
  }
});

async function doFilesUpload() {
  const files = state.uploadFiles;
  const total = files.length;
  const isStage = state.editMode === 'stage';
  const commitMsg = $('upload-commit-msg').value || 'Upload files';

  // renderUploadList collapses large selections to a single summary row
  // (see UPLOAD_LIST_ROW_CAP) instead of one row per file, so update that
  // one row's status rather than reaching for per-file rows that don't
  // exist in the DOM.
  const summaryMode = total > UPLOAD_LIST_ROW_CAP;
  const statusEl = (idx) => summaryMode ? $('row-status-0') : $(`row-status-${idx}`);

  // Same constraint as ZIP uploads: Vercel functions hard-cap the request
  // body at 4.5MB (not configurable), so read in bounded chunks and commit
  // via uploadInBatches instead of loading every file into memory and
  // sending one giant POST.
  const READ_CHUNK_SIZE = 200;
  let i = 0;

  try {
    while (i < total) {
      const chunkEnd = Math.min(i + READ_CHUNK_SIZE, total);
      const chunkItems = []; // { path, name, content, rowIndex }

      for (; i < chunkEnd; i++) {
        const f = files[i];
        const el = statusEl(i);
        el.textContent = summaryMode ? `Reading ${i + 1}/${total}…` : 'Reading…';
        el.className = 'file-row-status uploading';
        const content = await fileToBase64(f);
        const targetPath = state.currentPath ? `${state.currentPath}/${f.name}` : f.name;
        chunkItems.push({ path: targetPath, name: f.name, content, rowIndex: i });
      }

      $('upload-progress-bar').style.width = `${(i / total * 50)}%`;

      if (isStage) {
        // Stage Mode: queue files in memory — do NOT push to GitHub yet
        chunkItems.forEach(fp => {
          state.stagedFiles.set(fp.path, {
            path: fp.path, name: fp.name, sha: null,
            type: 'file', action: 'upload', content: fp.content,
          });
          if (!summaryMode) {
            const el = statusEl(fp.rowIndex);
            el.textContent = 'Staged';
            el.className = 'file-row-status done';
          }
        });
        if (summaryMode) {
          const el = statusEl(0);
          el.textContent = `${i}/${total} staged`;
          el.className = 'file-row-status uploading';
        }
        $('upload-progress-bar').style.width = `${50 + (i / total * 50)}%`;
      } else {
        try {
          await uploadInBatches({
            repo: state.currentRepo,
            branch: state.currentBranch,
            items: chunkItems,
            message: commitMsg,
            onProgress: (done) => {
              const overall = (i - chunkItems.length) + done;
              $('upload-progress-bar').style.width = `${50 + (overall / total * 50)}%`;
              if (summaryMode) {
                const el = statusEl(0);
                el.textContent = `${overall}/${total} uploaded…`;
                el.className = 'file-row-status uploading';
              }
            },
          });
        } catch (err) {
          chunkItems.forEach(fp => {
            const el = statusEl(fp.rowIndex);
            el.textContent = 'Failed';
            el.className = 'file-row-status error';
          });
          throw err;
        }
        if (!summaryMode) {
          chunkItems.forEach(fp => {
            const el = statusEl(fp.rowIndex);
            el.textContent = '✓';
            el.className = 'file-row-status done';
          });
        }
      }
    }

    $('upload-progress-bar').style.width = '100%';
    if (isStage) {
      updateStagedBadge();
      toast(`Staged ${total} file${total > 1 ? 's' : ''} — press Commit All to apply`, 'success');
      setTimeout(() => { showScreen('files'); renderFiles(); }, 1200);
    } else {
      toast(`${total} file${total > 1 ? 's' : ''} uploaded`, 'success');
      setTimeout(() => { showScreen('files'); loadFiles(); }, 1200);
    }
  } catch (err) {
    // Mark any not-yet-attempted rows as failed too, so the UI doesn't
    // leave them stuck on a stale "Reading…"/queued state.
    if (!summaryMode) {
      for (let j = i; j < total; j++) {
        const el = $(`row-status-${j}`);
        if (el) { el.textContent = 'Failed'; el.className = 'file-row-status error'; }
      }
    }
    toast(err.message, 'error');
    $('btn-do-upload').disabled = false;
  }
}

async function doZipUpload() {
  const zipFile = state.uploadZip;
  const statusEl = $('row-status-0');

  try {
    statusEl.textContent = 'Reading ZIP…';
    statusEl.className = 'file-row-status uploading';
    $('upload-progress-bar').style.width = '5%';
    // Two independent bars instead of one bar split 0-50%/50-100%: reading
    // a ZIP entry into memory is fast, committing it to GitHub is slow
    // (network round trip, batching, possible retries), so a single bar
    // spanning both used to speed through the first half then crawl the
    // second — indistinguishable from a stall. Tracking read-count and
    // uploaded-count as their own 0-100% bars keeps each one honest.
    $('upload-progress-label-2').style.display = 'none';
    $('upload-progress-wrap-2').style.display = 'none';
    $('upload-progress-bar-2').style.width = '0%';

    // Read as ArrayBuffer for maximum JSZip compatibility
    const zipBuffer = await zipFile.arrayBuffer();
    const zip = await JSZip.loadAsync(zipBuffer).catch(err => {
      throw new Error('Cannot read ZIP file. Please make sure it is a standard ZIP (not RAR, 7z, or password-protected).');
    });

    // Build the file list first (cheap — no content read yet), applying
    // ZIP Slip protection so we know the real count up front for progress.
    //
    // Dedupe by target path: GitHub's Trees API rejects an entire batch
    // with "tree.path contains a duplicate entry" if any two entries in
    // the same call share a path. This can happen even from a normal ZIP
    // — e.g. two paths that differ only by case ("F1/a.js" vs "f1/A.js"),
    // since GitHub repos are effectively case-insensitive on most
    // filesystems, or an archive tool that wrote the same entry twice.
    // A single-top-level-folder ZIP rarely triggers this (all files share
    // one prefix, so accidental collisions are less likely); a ZIP with
    // several sibling folders and loose files raises the odds. We keep the
    // LAST occurrence of each path (later entries overwrite earlier ones,
    // matching how a real filesystem extract would behave) and surface how
    // many were dropped so it's visible rather than a silent GitHub 422.
    // Reject anything GitHub's Trees API calls a "malformed path
    // component": any individual segment between slashes that is empty,
    // or is exactly "." or "..", or a segment named ".git" (Git refuses
    // paths that would write inside a nested .git directory), or any
    // segment with leading/trailing whitespace or a trailing dot — Windows
    // strips these silently but Git treats them as distinct/invalid, and
    // ZIPs built on Windows routinely contain them without the creator
    // noticing. A macOS-authored ZIP's "__MACOSX/" metadata entries and
    // ".DS_Store" files are also skipped here — never something you want
    // committed, and their odd encoding is a common source of this error.
    function findMalformedSegment(targetPath) {
      const segments = targetPath.split('/');
      for (const seg of segments) {
        if (seg === '' || seg === '.' || seg === '..') return seg === '' ? '(empty segment)' : seg;
        if (seg === '.git') return seg;
        if (seg !== seg.trim()) return seg;
        if (seg.endsWith('.') ) return seg;
      }
      return null;
    }

    // Build the file list first (cheap — no content read yet), applying
    // ZIP Slip protection so we know the real count up front for progress.
    //
    // Dedupe by target path: GitHub's Trees API rejects an entire batch
    // with "tree.path contains a duplicate entry" if any two entries in
    // the same call share a path. This can happen even from a normal ZIP
    // — e.g. two paths that differ only by case ("F1/a.js" vs "f1/A.js"),
    // since GitHub repos are effectively case-insensitive on most
    // filesystems, or an archive tool that wrote the same entry twice.
    // A single-top-level-folder ZIP rarely triggers this (all files share
    // one prefix, so accidental collisions are less likely); a ZIP with
    // several sibling folders and loose files raises the odds. We keep the
    // LAST occurrence of each path (later entries overwrite earlier ones,
    // matching how a real filesystem extract would behave) and surface how
    // many were dropped so it's visible rather than a silent GitHub 422.
    const entries = Object.values(zip.files).filter(f => !f.dir);
    const byPath = new Map(); // targetPath (lowercased for the check) -> target
    let duplicateCount = 0;
    let skippedMalformed = [];
    for (const entry of entries) {
      const normalized = entry.name.replace(/\\/g, '/');
      if (normalized.includes('..') || normalized.startsWith('/')) continue;
      if (normalized === '.DS_Store' || normalized.startsWith('__MACOSX/') || normalized.includes('/.DS_Store')) continue;
      const targetPath = state.currentPath ? `${state.currentPath}/${normalized}` : normalized;
      const badSegment = findMalformedSegment(targetPath);
      if (badSegment !== null) {
        skippedMalformed.push({ path: targetPath, reason: badSegment });
        continue;
      }
      const dedupeKey = targetPath.toLowerCase();
      if (byPath.has(dedupeKey)) duplicateCount++;
      byPath.set(dedupeKey, { entry, name: normalized, path: targetPath });
    }
    const targets = Array.from(byPath.values());

    if (!targets.length) { toast('ZIP contains no files', 'error'); return; }
    if (duplicateCount > 0) {
      toast(`Skipped ${duplicateCount} duplicate path${duplicateCount > 1 ? 's' : ''} in ZIP (kept the last version of each)`, '', 4000);
    }
    if (skippedMalformed.length > 0) {
      const preview = skippedMalformed.slice(0, 3).map(s => s.path).join(', ');
      const more = skippedMalformed.length > 3 ? ` and ${skippedMalformed.length - 3} more` : '';
      toast(`Skipped ${skippedMalformed.length} file(s) with invalid paths: ${preview}${more}`, '', 8000);
      console.warn('[zip-upload] skipped malformed paths:', skippedMalformed);
    }

    const total = targets.length;
    const isStage = state.editMode === 'stage';
    const commitMsg = $('upload-commit-msg').value || 'Upload ZIP contents';

    // Extract in bounded chunks so we never hold every file's base64
    // content in memory at once — matters at 1000+ files. Each chunk is
    // then either staged locally or committed via uploadInBatches (which
    // applies its own byte/count ceiling — chunk size here just bounds
    // memory; the shared helper is what guarantees payload safety).
    const READ_CHUNK_SIZE = 200;
    let read = 0;
    let uploaded = 0;

    if (!isStage) {
      $('upload-progress-label-2').style.display = 'block';
      $('upload-progress-wrap-2').style.display = 'block';
    }

    while (read < targets.length) {
      const chunk = targets.slice(read, read + READ_CHUNK_SIZE);
      const chunkItems = [];
      for (const t of chunk) {
        const content = await t.entry.async('base64');
        chunkItems.push({ path: t.path, name: t.name, content });
        read++;
        $('upload-progress-bar').style.width = `${(read / total) * 100}%`;
      }

      if (isStage) {
        // Stage Mode: queue files in memory — do NOT push to GitHub yet.
        chunkItems.forEach(f => {
          state.stagedFiles.set(f.path, {
            path: f.path, name: f.name, sha: null,
            type: 'file', action: 'upload', content: f.content,
          });
        });
        statusEl.textContent = `${read}/${total} staged`;
        statusEl.className = 'file-row-status uploading';
      } else {
        statusEl.textContent = `Uploading ${uploaded}/${total}…`;
        statusEl.className = 'file-row-status uploading';
        await uploadInBatches({
          repo: state.currentRepo,
          branch: state.currentBranch,
          items: chunkItems,
          message: commitMsg,
          onProgress: (doneInChunk) => {
            $('upload-progress-bar-2').style.width = `${((uploaded + doneInChunk) / total) * 100}%`;
            statusEl.textContent = `Uploading ${uploaded + doneInChunk}/${total}…`;
          },
        });
        uploaded += chunkItems.length;
      }
    }

    $('upload-progress-bar').style.width = '100%';
    if (!isStage) $('upload-progress-bar-2').style.width = '100%';

    if (isStage) {
      statusEl.textContent = `${total} files staged`;
      statusEl.className = 'file-row-status done';
      updateStagedBadge();
      toast(`Staged ${total} files from ZIP — press Commit All to apply`, 'success');
      setTimeout(() => { showScreen('files'); renderFiles(); }, 1200);
    } else {
      statusEl.textContent = `✓ ${total} files`;
      statusEl.className = 'file-row-status done';
      toast(`Uploaded ${total} files from ZIP`, 'success');
      setTimeout(() => { showScreen('files'); loadFiles(); }, 1200);
    }
  } catch (err) {
    statusEl.textContent = 'Failed';
    statusEl.className = 'file-row-status error';
    // ZIP upload errors carry batch/file-range detail (see uploadInBatches)
    // that's worth reading in full, unlike short generic toasts — give it
    // more time on screen instead of the default 3s.
    toast(err.message, 'error', 8000);
    $('btn-do-upload').disabled = false;
  }
}

// ── Staging Area ────────────────────────────────────────────────────────────

// Update the "Commit all (N)" badge in Files topbar
function updateStagedBadge() {
  const count = state.stagedFiles.size;
  const badge = $('staged-badge');
  const btn = $('btn-commit-staged');
  if (state.editMode === 'stage' && count > 0) {
    badge.textContent = count;
    badge.style.display = 'inline-flex';
    btn.style.display = 'inline-flex';
    btn.style.opacity = '';
    btn.style.pointerEvents = '';
  } else if (state.editMode === 'stage') {
    badge.style.display = 'none';
    // Keep button visible in stage mode even at 0 (grayed out feel), just hide badge
    btn.style.display = 'inline-flex';
    btn.style.opacity = '0.4';
    btn.style.pointerEvents = 'none';
  } else {
    badge.style.display = 'none';
    btn.style.display = 'none';
  }
}

// Stage Mode: save file to memory queue (no GitHub push)
function stageCurrentFile() {
  const content = $('editor-textarea').value;
  const contentB64 = btoa(unescape(encodeURIComponent(content)));
  const file = state.editingFile;

  // Replace if already staged (re-saving = update staged version)
  state.stagedFiles.set(file.path, {
    path: file.path,
    sha: file.sha,
    name: file.name,
    content: contentB64,
    action: 'edit',
  });

  setEditorDirty(false);
  updateStagedBadge();
  toast(`"${file.name}" saved`, 'success');

  // Return to file list — user picks next file to edit
  showScreen('files');
  renderFiles(); // refresh orange dots
}

// Guard: warn before leaving repo with uncommitted staged files
function guardStagedBack(onDiscard) {
  $('staged-back-count').textContent = state.stagedFiles.size;
  state.pendingNavCallback = onDiscard;
  overlayOpen('overlay-staged-back');
}

// Open the "Commit staged" dialog
function openCommitStagedDialog() {
  const count = state.stagedFiles.size;
  if (count === 0) { toast('No staged files', 'error'); return; }
  $('staged-commit-count').textContent = count;
  $('staged-count-plural').style.display = count === 1 ? 'none' : '';

  // Action label mapping
  const actionLabel = { delete: 'Delete', create: 'New', upload: 'Upload', edit: 'Edit' };

  // Render file list preview inside the dialog (with action type)
  const ul = $('staged-commit-file-list');
  ul.innerHTML = [...state.stagedFiles.values()].map(f => {
    const label = actionLabel[f.action] || 'Edit';
    return `<li class="staged-file-list-item"><span style="opacity:.6;font-size:.8em;margin-right:.4em">${label}</span>${f.name}</li>`;
  }).join('');

  // Build a meaningful default commit message
  const allStaged = [...state.stagedFiles.values()];
  let defaultMsg;
  if (count === 1) {
    const f = allStaged[0];
    const verb = f.action === 'delete' ? 'Delete' : f.action === 'create' ? 'Create' : 'Update';
    defaultMsg = `${verb} ${f.name}`;
  } else {
    const hasDelete = allStaged.some(f => f.action === 'delete');
    const hasCreate = allStaged.some(f => f.action === 'create' || f.action === 'upload');
    const hasEdit   = allStaged.some(f => !f.action || f.action === 'edit');
    const parts = [];
    if (hasCreate) parts.push('add');
    if (hasEdit)   parts.push('update');
    if (hasDelete) parts.push('delete');
    defaultMsg = `${parts.join(', ')} ${count} files`;
  }
  $('staged-commit-msg').value = defaultMsg;
  overlayOpen('overlay-staged-commit');
  setTimeout(() => $('staged-commit-msg').focus(), 300);
}

// Perform the batch commit of all staged files
async function doCommitStaged() {
  const msg = $('staged-commit-msg').value.trim() ||
    `Update ${state.stagedFiles.size} files`;
  overlayClose('overlay-staged-commit');

  const allStaged = [...state.stagedFiles.values()];

  // Split by action type
  const toDelete = allStaged.filter(f => f.action === 'delete');
  const toUpsert = allStaged.filter(f => f.action !== 'delete'); // create, upload, edit (save)

  toast('Committing…');
  try {
    // 1) Commit all upsert (create / upload / edit), batched under the
    // Vercel 4.5MB body limit — a large staged set (e.g. from a big ZIP)
    // can easily exceed that in one shot, so this may produce several
    // commits rather than one.
    if (toUpsert.length > 0) {
      await uploadInBatches({
        repo: state.currentRepo,
        branch: state.currentBranch,
        items: toUpsert,
        message: msg,
      });
    }

    // 2) Commit all deletes in one batch
    if (toDelete.length > 0) {
      const deleteMsg = toUpsert.length > 0
        ? msg  // same commit message if mixed
        : msg;
      await api('delete', {
        repo: state.currentRepo,
        branch: state.currentBranch,
        files: toDelete.map(f => ({ path: f.path, sha: f.sha, type: f.type || 'file' })),
        message: deleteMsg,
      }, 'POST');
    }

    const count = state.stagedFiles.size;
    state.stagedFiles.clear();
    updateStagedBadge();
    toast(`Committed ${count} change${count > 1 ? 's' : ''}`, 'success');
    loadFiles();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// Wire up "Commit staged (N)" button in Files topbar
$('btn-commit-staged').addEventListener('click', openCommitStagedDialog);

// Staged-commit dialog buttons
$('btn-staged-commit-cancel').addEventListener('click', () => overlayClose('overlay-staged-commit'));
$('overlay-staged-commit').addEventListener('click', e => {
  if (e.target === $('overlay-staged-commit')) overlayClose('overlay-staged-commit');
});
$('btn-staged-commit-confirm').addEventListener('click', doCommitStaged);
$('staged-commit-msg').addEventListener('keydown', e => {
  if (e.key === 'Enter') $('btn-staged-commit-confirm').click();
});

// Staged-back-guard dialog buttons
$('btn-staged-back-discard').addEventListener('click', () => {
  overlayClose('overlay-staged-back');
  if (state.pendingNavCallback) { state.pendingNavCallback(); state.pendingNavCallback = null; }
});
$('btn-staged-back-commit').addEventListener('click', () => {
  overlayClose('overlay-staged-back');
  state.pendingNavCallback = null;
  openCommitStagedDialog();
});
$('overlay-staged-back').addEventListener('click', e => {
  if (e.target === $('overlay-staged-back')) overlayClose('overlay-staged-back');
});

// ── Editor ─────────────────────────────────────────────────────────────────

// Insert dirty-dot span into editor topbar (once, next to title)
(function injectDirtyDot() {
  const dot = document.createElement('span');
  dot.className = 'editor-dirty-dot';
  dot.id = 'editor-dirty-dot';
  dot.title = 'Unsaved changes';
  $('editor-filename').insertAdjacentElement('afterend', dot);
})();

function setEditorDirty(dirty) {
  state.editorDirty = dirty;
  const editorEl = $('screen-editor');
  if (dirty) editorEl.classList.add('editor-dirty');
  else editorEl.classList.remove('editor-dirty');
}

async function openEditor(file) {
  state.editingFile = file;
  state.editorOriginal = '';
  setEditorDirty(false);
  $('editor-filename').textContent = file.name;
  $('editor-textarea').value = 'Loading…';

  // Stage Mode: only "Save" button (stores in memory, back to files)
  // Quick Edit: only "Commit" button (pushes to GitHub immediately)
  if (state.editMode === 'stage') {
    $('btn-stage-file').style.display = '';
    $('btn-save-file').style.display = 'none';
  } else {
    $('btn-stage-file').style.display = 'none';
    $('btn-save-file').style.display = '';
    $('btn-save-file').textContent = 'Commit';
  }

  showScreen('editor');

  // If file is already staged, load the staged (unsaved) version
  if (state.editMode === 'stage' && state.stagedFiles.has(file.path)) {
    const staged = state.stagedFiles.get(file.path);
    // Decode base64 back to text
    try {
      const text = decodeURIComponent(escape(atob(staged.content)));
      state.editorOriginal = text;
      $('editor-textarea').value = text;
      setEditorDirty(false);
      return;
    } catch {}
  }

  try {
    const data = await api('file', { repo: state.currentRepo, path: file.path, branch: state.currentBranch });
    state.editingFile.sha = data.sha;
    state.editorOriginal = data.content;
    $('editor-textarea').value = data.content;
    setEditorDirty(false);
  } catch (err) {
    $('editor-textarea').value = '';
    toast(err.message, 'error');
  }
}

// Track changes in textarea
$('editor-textarea').addEventListener('input', () => {
  const changed = $('editor-textarea').value !== state.editorOriginal;
  setEditorDirty(changed);
});

// Guard: if dirty, show unsaved dialog; otherwise navigate directly
function guardEditorBack(onContinue) {
  if (!state.editorDirty) { onContinue(); return; }
  $('unsaved-file-name').textContent = state.editingFile ? state.editingFile.name : 'this file';
  state.pendingNavCallback = onContinue;
  overlayOpen('overlay-unsaved');
}

$('btn-back-editor').addEventListener('click', () => {
  if (state.editMode === 'stage') {
    // In Stage Mode: back = discard unsaved edits to this file (staged version untouched)
    setEditorDirty(false);
    showScreen('files');
  } else {
    guardEditorBack(() => {
      setEditorDirty(false);
      showScreen('files');
    });
  }
});

// Unsaved dialog — Discard (Quick Edit only)
$('btn-unsaved-discard').addEventListener('click', () => {
  overlayClose('overlay-unsaved');
  setEditorDirty(false);
  if (state.pendingNavCallback) { state.pendingNavCallback(); state.pendingNavCallback = null; }
});

// Unsaved dialog — Save & Continue (Quick Edit only)
$('btn-unsaved-save').addEventListener('click', async () => {
  overlayClose('overlay-unsaved');
  const defaultMsg = `Update ${state.editingFile.name}`;
  $('commit-msg-input').value = defaultMsg;
  overlayOpen('overlay-commit');
  setTimeout(() => $('commit-msg-input').focus(), 300);
});

// Stage Mode: "Save" — store in memory, return to file list
$('btn-stage-file').addEventListener('click', () => {
  stageCurrentFile();
});

// Quick Edit: "Commit" — push to GitHub immediately
$('btn-save-file').addEventListener('click', () => {
  const defaultMsg = `Update ${state.editingFile.name}`;
  $('commit-msg-input').value = defaultMsg;
  state.pendingNavCallback = null;
  overlayOpen('overlay-commit');
  setTimeout(() => $('commit-msg-input').focus(), 300);
});

$('btn-commit-cancel').addEventListener('click', () => {
  overlayClose('overlay-commit');
  state.pendingNavCallback = null;
});
$('overlay-commit').addEventListener('click', e => {
  if (e.target === $('overlay-commit')) {
    overlayClose('overlay-commit');
    state.pendingNavCallback = null;
  }
});

$('btn-commit-confirm').addEventListener('click', async () => {
  const msg = $('commit-msg-input').value || `Update ${state.editingFile.name}`;
  overlayClose('overlay-commit');
  const content = btoa(unescape(encodeURIComponent($('editor-textarea').value)));
  const pendingCb = state.pendingNavCallback;
  state.pendingNavCallback = null;
  try {
    toast('Saving…');
    await api('save', {
      repo: state.currentRepo,
      branch: state.currentBranch,
      path: state.editingFile.path,
      content,
      sha: state.editingFile.sha,
      message: msg,
    }, 'POST');
    toast('Saved', 'success');
    // Reload sha for next save
    const data = await api('file', { repo: state.currentRepo, path: state.editingFile.path, branch: state.currentBranch });
    state.editingFile.sha = data.sha;
    state.editorOriginal = $('editor-textarea').value;
    setEditorDirty(false);
    // If there was a pending navigation (Save & Continue from unsaved dialog), execute it
    if (pendingCb) pendingCb();
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('commit-msg-input').addEventListener('keydown', e => { if (e.key === 'Enter') $('btn-commit-confirm').click(); });

// ── Visibility Dialog ──────────────────────────────────────────────────────
$('btn-vis-cancel').addEventListener('click', () => overlayClose('overlay-visibility'));
$('overlay-visibility').addEventListener('click', e => {
  if (e.target === $('overlay-visibility')) overlayClose('overlay-visibility');
});

// ── Releases ─────────────────────────────────────────────────────────────
//
// Separate from the git-tree upload flow above on purpose: a release asset
// is a binary attachment on uploads.github.com, not a commit, so it has no
// batching/base_tree concerns — but it still goes through our own
// serverless function (POST /api/github, action uploadReleaseAsset) rather
// than straight from this browser to GitHub. The browser can't call
// uploads.github.com directly (no CORS allowance there — confirmed the
// hard way building a standalone tool earlier), and even if it could, a
// token usable from client-side JS on a page the public can load would be
// exposed to anyone who opens dev tools. Routing through our function
// keeps the token server-side, which is why this still inherits the same
// ~3.5MB-per-request ceiling as the ZIP upload flow (see api/github.js —
// it's a Vercel platform limit, not something this code can lift).
const RELEASE_ASSET_MAX_BYTES = 3.5 * 1024 * 1024;

$('btn-go-releases').addEventListener('click', () => {
  showScreen('releases');
  loadReleases();
});
$('btn-back-releases').addEventListener('click', () => showScreen('files'));
$('btn-back-release-new').addEventListener('click', () => showScreen('releases'));
$('btn-back-release-detail').addEventListener('click', () => { showScreen('releases'); loadReleases(); });

async function loadReleases() {
  const listEl = $('releases-list');
  listEl.innerHTML = '<div class="state-msg"><p>Loading…</p></div>';
  try {
    const data = await api('releases', { repo: state.currentRepo });
    state.releases = data;
    renderReleasesList();
  } catch (err) {
    listEl.innerHTML = '';
    toast(err.message, 'error');
  }
}

function renderReleasesList() {
  const listEl = $('releases-list');
  if (!state.releases.length) {
    listEl.innerHTML = '<div class="state-msg"><p>No releases yet.<br>Tap + to create one.</p></div>';
    return;
  }
  listEl.innerHTML = '';
  state.releases.forEach(r => {
    const item = document.createElement('div');
    item.className = 'repo-item';
    item.innerHTML = `
      <span class="release-tag">${escapeHtml(r.tagName)}</span>
      <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(r.name || r.tagName)}</span>
      ${r.draft ? '<span class="release-badge">Draft</span>' : ''}
      ${r.prerelease ? '<span class="release-badge">Pre-release</span>' : ''}
      <span style="color:var(--text-dim);font-size:12px;flex-shrink:0;">${r.assets.length} asset${r.assets.length === 1 ? '' : 's'}</span>
    `;
    item.addEventListener('click', () => openReleaseDetail(r));
    listEl.appendChild(item);
  });
}

$('btn-new-release').addEventListener('click', () => {
  $('release-new-tag').value = '';
  $('release-new-name').value = '';
  $('release-new-body').value = '';
  $('release-new-draft').checked = false;
  $('release-new-prerelease').checked = false;
  showScreen('release-new');
});

$('btn-create-release').addEventListener('click', async () => {
  const tagName = $('release-new-tag').value.trim();
  if (!tagName) { toast('Tag is required', 'error'); return; }
  const btn = $('btn-create-release');
  btn.disabled = true;
  try {
    await api('createRelease', {
      repo: state.currentRepo,
      tagName,
      name: $('release-new-name').value.trim(),
      body: $('release-new-body').value,
      draft: $('release-new-draft').checked,
      prerelease: $('release-new-prerelease').checked,
    }, 'POST');
    toast('Release created', 'success');
    showScreen('releases');
    loadReleases();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

function openReleaseDetail(release) {
  state.currentRelease = release;
  $('release-detail-title').textContent = release.tagName;
  $('release-detail-meta').innerHTML = `
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;">
      <span class="release-tag">${escapeHtml(release.tagName)}</span>
      ${release.draft ? '<span class="release-badge">Draft</span>' : ''}
      ${release.prerelease ? '<span class="release-badge">Pre-release</span>' : ''}
    </div>
    <div style="font-weight:600;font-size:16px;">${escapeHtml(release.name || release.tagName)}</div>
    ${release.body ? `<div style="color:var(--text-muted);font-size:13px;margin-top:6px;white-space:pre-wrap;">${escapeHtml(release.body)}</div>` : ''}
  `;
  $('release-asset-progress-wrap').style.display = 'none';
  $('release-asset-drop-zone').style.display = '';
  renderReleaseAssets();
  showScreen('release-detail');
}

function renderReleaseAssets() {
  const listEl = $('release-assets-list');
  const assets = state.currentRelease.assets;
  if (!assets.length) {
    listEl.innerHTML = '<div class="state-msg"><p>No files attached yet.</p></div>';
    return;
  }
  listEl.innerHTML = '';
  assets.forEach(a => {
    const row = document.createElement('div');
    row.className = 'asset-row';
    row.innerHTML = `
      <a href="${a.browserDownloadUrl}" target="_blank" rel="noopener" class="asset-row-name" style="color:var(--accent);text-decoration:none;">${escapeHtml(a.name)}</a>
      <span class="asset-row-size">${formatSize(a.size)}</span>
    `;
    const delBtn = document.createElement('button');
    delBtn.className = 'icon-btn';
    delBtn.setAttribute('aria-label', 'Delete asset');
    delBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:18px;height:18px"><path d="M3 6h18M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2m3 0v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6h14z"/></svg>`;
    delBtn.addEventListener('click', () => deleteReleaseAsset(a.id, row));
    row.appendChild(delBtn);
    listEl.appendChild(row);
  });
}

async function deleteReleaseAsset(assetId, rowEl) {
  if (!(await appConfirm('Delete this file from the release?'))) return;
  try {
    await api('deleteReleaseAsset', { repo: state.currentRepo, assetId }, 'POST');
    state.currentRelease.assets = state.currentRelease.assets.filter(a => a.id !== assetId);
    rowEl.remove();
    if (!state.currentRelease.assets.length) renderReleaseAssets();
    toast('Deleted', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

$('btn-delete-release').addEventListener('click', async () => {
  const ok = await appConfirm(
    `Delete release "${state.currentRelease.tagName}" and all its assets? This cannot be undone.`,
    'Delete release?'
  );
  if (!ok) return;
  try {
    await api('deleteRelease', { repo: state.currentRepo, releaseId: state.currentRelease.id }, 'POST');
    toast('Release deleted', 'success');
    showScreen('releases');
    loadReleases();
  } catch (err) {
    toast(err.message, 'error');
  }
});

// Upload a release asset. Capped client-side at RELEASE_ASSET_MAX_BYTES so
// an oversized file fails fast with a clear message instead of spending
// time reading+encoding it only to hit the server's 413 afterwards (see
// the api() helper's 413 handling above for what happens if a file sneaks
// past this check, e.g. due to base64 inflation landing just over the
// server's actual limit).
$('release-asset-drop-zone').addEventListener('click', () => $('release-asset-input').click());
$('release-asset-input').addEventListener('change', e => {
  if (e.target.files.length) uploadReleaseAssetFile(e.target.files[0]);
  e.target.value = '';
});
$('release-asset-drop-zone').addEventListener('dragover', e => { e.preventDefault(); $('release-asset-drop-zone').classList.add('drag-over'); });
$('release-asset-drop-zone').addEventListener('dragleave', () => $('release-asset-drop-zone').classList.remove('drag-over'));
$('release-asset-drop-zone').addEventListener('drop', e => {
  e.preventDefault();
  $('release-asset-drop-zone').classList.remove('drag-over');
  if (e.dataTransfer.files.length) uploadReleaseAssetFile(e.dataTransfer.files[0]);
});

async function uploadReleaseAssetFile(file) {
  if (file.size > RELEASE_ASSET_MAX_BYTES) {
    toast(`"${file.name}" is ${formatSize(file.size)} — over the ~3.5MB limit this web uploader can handle. Use Termux (gh release upload) for larger files.`, 'error', 8000);
    return;
  }

  const dropZone = $('release-asset-drop-zone');
  const progressWrap = $('release-asset-progress-wrap');
  const progressBar = $('release-asset-progress-bar');
  const progressLabel = $('release-asset-progress-label');
  dropZone.style.display = 'none';
  progressWrap.style.display = 'block';
  progressLabel.textContent = `Reading ${file.name}…`;
  progressBar.style.width = '10%';

  try {
    const content = await fileToBase64(file);
    progressLabel.textContent = `Uploading ${file.name}…`;
    progressBar.style.width = '50%';

    const asset = await api('uploadReleaseAsset', {
      repo: state.currentRepo,
      releaseId: state.currentRelease.id,
      filename: file.name,
      content,
      contentType: file.type || 'application/octet-stream',
    }, 'POST');

    progressBar.style.width = '100%';
    state.currentRelease.assets.push(asset);
    renderReleaseAssets();
    toast('Uploaded', 'success');
  } catch (err) {
    toast(err.message, 'error', 6000);
  } finally {
    progressWrap.style.display = 'none';
    dropZone.style.display = '';
    progressBar.style.width = '0%';
  }
}

// Reads a File as base64 (without the data: URL prefix) for the JSON
// upload path — same encoding uploadFiles()/doZipUpload() use above, kept
// consistent so api/github.js only ever has to decode one content shape.
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(new Error('Could not read file'));
    reader.readAsDataURL(file);
  });
}

// ── Init ───────────────────────────────────────────────────────────────────
loadRepos();
