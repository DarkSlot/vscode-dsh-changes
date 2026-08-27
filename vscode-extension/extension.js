const vscode = require('vscode');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const BASE_SCHEME = 'dsh-base';
const HEAD_SCHEME = 'dsh-head';
const ENDPOINT_FILE = 'dsh-pending-file-changes-endpoint.json';

function endpoint() {
  const configured = vscode.workspace.getConfiguration('dshChanges').get('endpoint');
  if (typeof configured === 'string' && configured.trim()) return configured.trim().replace(/\/$/, '');
  return `http://127.0.0.1:${process.env.DSH_WEB_PORT || '1331'}`;
}

async function discoverEndpoint() {
  const settings = vscode.workspace.getConfiguration('dshChanges');
  const inspected = settings.inspect('endpoint');
  const explicit = inspected && [
    inspected.workspaceFolderValue,
    inspected.workspaceValue,
    inspected.globalValue,
    inspected.workspaceFolderLanguageValue,
    inspected.workspaceLanguageValue,
    inspected.globalLanguageValue,
  ].find(value => typeof value === 'string' && value.trim());
  if (explicit) return endpoint();
  const homes = [];
  if (process.env.DSH_HOME) homes.push(process.env.DSH_HOME);
  for (const folder of vscode.workspace.workspaceFolders || []) {
    homes.push(path.join(folder.uri.fsPath, '.dsh'));
  }
  homes.push(path.join(os.homedir(), '.dsh'));
  for (const home of [...new Set(homes)]) {
    try {
      const value = JSON.parse(await fs.readFile(path.join(home, ENDPOINT_FILE), 'utf8'));
      if (typeof value.baseUrl === 'string' && value.baseUrl.trim()) return value.baseUrl.replace(/\/$/, '');
    } catch {}
  }
  return endpoint();
}

async function request(baseUrl, route, options = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    ...options,
    headers: { accept: 'application/json', ...(options.headers || {}) },
  });
  const type = response.headers.get('content-type') || '';
  const body = type.includes('json') ? await response.json() : await response.text();
  if (!response.ok) {
    const message = body && typeof body === 'object' ? body.error : body;
    throw new Error(message || `DSH request failed (${response.status})`);
  }
  return body;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function hunkReviewHtml(row, payload, errorMessage = '') {
  const hunks = Array.isArray(payload?.hunks) ? payload.hunks : [];
  const cards = hunks.map((hunk, index) => `
    <section class="hunk">
      <header>Block ${index + 1} · base line ${Number(hunk.baseStart) + 1} · head line ${Number(hunk.headStart) + 1}</header>
      <div class="columns">
        <div><div class="label old-label">Before</div><pre class="old">${escapeHtml(hunk.oldText || '(empty)')}</pre></div>
        <div><div class="label new-label">After</div><pre class="new">${escapeHtml(hunk.newText || '(empty)')}</pre></div>
      </div>
      <div class="actions">
        <button data-action="confirm" data-hunk-id="${escapeHtml(hunk.id)}">Confirm this block</button>
        <button class="revert" data-action="revert" data-hunk-id="${escapeHtml(hunk.id)}">Revert this block</button>
      </div>
    </section>`).join('');
  const body = errorMessage
    ? `<p class="error">${escapeHtml(errorMessage)}</p>`
    : hunks.length === 0
      ? '<p>All blocks are resolved.</p>'
      : cards;
  return `<!doctype html>
<html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<style>
body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:16px;line-height:1.4}
h1{font-size:1.2em;margin:0 0 4px}.meta{color:var(--vscode-descriptionForeground);font-size:.9em;margin-bottom:16px;word-break:break-all}
.hunk{border:1px solid var(--vscode-panel-border);margin:12px 0;padding:10px;border-radius:4px}
header{font-weight:600;margin-bottom:8px}.columns{display:grid;grid-template-columns:1fr 1fr;gap:8px}.label{font-size:.85em;font-weight:600;margin-bottom:3px}
pre{white-space:pre-wrap;overflow:auto;padding:8px;margin:0;min-height:2em;font-family:var(--vscode-editor-font-family);font-size:var(--vscode-editor-font-size)}
.old{background:color-mix(in srgb,var(--vscode-diffEditor-removedLineBackground) 70%,transparent)}.new{background:color-mix(in srgb,var(--vscode-diffEditor-insertedLineBackground) 70%,transparent)}
.actions{display:flex;gap:8px;margin-top:10px}.revert{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}
button{border:0;padding:5px 10px;cursor:pointer;background:var(--vscode-button-background);color:var(--vscode-button-foreground)}button:hover{background:var(--vscode-button-hoverBackground)}
.error{color:var(--vscode-errorForeground)}
</style></head><body>
<h1>DSH Hunk Review</h1><div class="meta">${escapeHtml(row.path)} · revision ${escapeHtml(payload?.revision ?? row.revision)}</div>
${body}
<script>
const vscode=acquireVsCodeApi();
document.addEventListener('click',event=>{const button=event.target.closest('button[data-action]');if(button){button.disabled=true;vscode.postMessage({type:'hunk-action',action:button.dataset.action,hunkId:button.dataset.hunkId});}});
</script></body></html>`;
}

function encodeId(id) {
  return encodeURIComponent(id);
}

function sessionDisplayName(summary) {
  const title = summary?.projections?.values?.title;
  if (typeof title === 'string' && title.trim()) return title.trim();
  const cwd = typeof summary?.cwd === 'string' ? summary.cwd.replace(/[\\/]+$/, '') : '';
  if (cwd) {
    const parts = cwd.split(/[\\/]/).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return typeof summary?.sessionId === 'string' ? summary.sessionId : 'Unknown session';
}

class SnapshotDocumentProvider {
  constructor(scheme, side, getBaseUrl, getRow) {
    this.scheme = scheme;
    this.side = side;
    this.getBaseUrl = getBaseUrl;
    this.getRow = getRow;
    this.emitter = new vscode.EventEmitter();
    this.onDidChange = this.emitter.event;
    this.codeLensEmitter = new vscode.EventEmitter();
    this.onDidChangeCodeLenses = this.codeLensEmitter.event;
    this.uris = new Map();
  }

  uriFor(row) {
    const uri = vscode.Uri.parse(`${this.scheme}:${encodeURIComponent(row.id)}?path=${encodeURIComponent(row.path)}`);
    this.uris.set(row.id, uri);
    return uri;
  }

  async provideTextDocumentContent(uri) {
    const id = decodeURIComponent(uri.path.replace(/^\//, ''));
    const row = this.getRow(id);
    if (!row) return '';
    return await request(this.getBaseUrl(), `/api/dsh-pending-file-changes/${this.side}?id=${encodeId(row.id)}`);
  }

  async provideCodeLenses(document) {
    if (this.scheme !== HEAD_SCHEME) return [];
    const id = decodeURIComponent(document.uri.path.replace(/^\//, ''));
    const row = this.getRow(id);
    if (!row) return [];
    try {
      const payload = await request(this.getBaseUrl(), `/api/dsh-pending-file-changes/hunks?id=${encodeId(row.id)}`);
      return (Array.isArray(payload.hunks) ? payload.hunks : []).flatMap(hunk => {
        const hunkIndex = payload.hunks.indexOf(hunk);
        const changeEnd = Math.max(
          Number(hunk.headChangeEnd ?? hunk.headChangeStart ?? hunk.headStart) || 0,
          0,
        );
        // Anchor after the whole changed head block. In inline Diff Editor
        // mode this places both actions below red/green rows, regardless of
        // whether the hunk is an insertion, replacement, or deletion.
        const line = Math.min(changeEnd, Math.max(document.lineCount - 1, 0));
        const range = new vscode.Range(line, 0, line, 0);
        const lenses = [];
        if (hunkIndex > 0) {
          lenses.push(new vscode.CodeLens(range, {
            command: 'dshChanges.previousHunk',
            title: '$(chevron-up) Previous',
            arguments: [row.id, hunkIndex, payload.revision, 'previous'],
          }));
        }
        if (hunkIndex + 1 < payload.hunks.length) {
          lenses.push(new vscode.CodeLens(range, {
            command: 'dshChanges.nextHunk',
            title: '$(chevron-down) Next',
            arguments: [row.id, hunkIndex, payload.revision, 'next'],
          }));
        }
        lenses.push(
          new vscode.CodeLens(range, { command: 'dshChanges.confirmHunk', title: '$(check) Confirm', arguments: [row.id, hunk.id, payload.revision] }),
          new vscode.CodeLens(range, { command: 'dshChanges.revertHunk', title: '$(discard) Revert', arguments: [row.id, hunk.id, payload.revision] }),
        );
        return lenses;
      });
    } catch {
      return [];
    }
  }

  refresh(ids) {
    for (const id of ids) {
      const row = this.getRow(id);
      const uri = row ? this.uriFor(row) : this.uris.get(id) || vscode.Uri.parse(`${this.scheme}:${encodeURIComponent(id)}`);
      this.emitter.fire(uri);
      if (!row) this.uris.delete(id);
    }
    this.codeLensEmitter.fire();
  }
}

function resourceFromArg(arg, rows) {
  if (typeof arg === 'string') return rows.get(arg);
  if (arg && typeof arg.id === 'string') return rows.get(arg.id) || arg;
  const uri = arg?.resourceUri || (arg?.scheme === 'file' ? arg : undefined);
  const fsPath = uri?.fsPath || (typeof arg?.fsPath === 'string' ? arg.fsPath : undefined);
  if (fsPath) {
    const target = path.resolve(fsPath).toLowerCase();
    return [...rows.values()].find(row => path.resolve(row.path).toLowerCase() === target);
  }
  if (vscode.window.activeTextEditor) {
    const target = path.resolve(vscode.window.activeTextEditor.document.uri.fsPath).toLowerCase();
    const active = [...rows.values()].find(row => path.resolve(row.path).toLowerCase() === target);
    if (active) return active;
  }
  // Some VS Code menu invocations omit the resource argument when an action
  // is rendered as an inline SCM button. Avoid guessing with multiple files;
  // with exactly one pending row the fallback is unambiguous.
  if (rows.size === 1) return rows.values().next().value;
  return undefined;
}

async function activate(context) {
  const rows = new Map();
  const sessionNames = new Map();
  let sessionNamesFetchedAt = 0;
  const baseUrl = { value: await discoverEndpoint() };
  const sourceControl = vscode.scm.createSourceControl('dshChanges', 'DSH Changes');
  sourceControl.acceptInputCommand = undefined;
  const sessionGroups = new Map();
  const baseProvider = new SnapshotDocumentProvider(BASE_SCHEME, 'base', () => baseUrl.value, id => rows.get(id));
  const headProvider = new SnapshotDocumentProvider(HEAD_SCHEME, 'head', () => baseUrl.value, id => rows.get(id));
  sourceControl.quickDiffProvider = {
    provideOriginalResource(resource) {
      if (!resource || resource.scheme !== 'file') return undefined;
      const row = [...rows.values()].find(candidate => path.resolve(candidate.path) === path.resolve(resource.fsPath));
      return row ? baseProvider.uriFor(row) : undefined;
    },
  };
  context.subscriptions.push(
    sourceControl,
    baseProvider.emitter,
    headProvider.emitter,
    headProvider.codeLensEmitter,
    vscode.workspace.registerTextDocumentContentProvider(BASE_SCHEME, baseProvider),
    vscode.workspace.registerTextDocumentContentProvider(HEAD_SCHEME, headProvider),
    vscode.languages.registerCodeLensProvider({ scheme: HEAD_SCHEME }, headProvider),
  );

  function setStates(changes) {
    rows.clear();
    const grouped = new Map();
    for (const row of Array.isArray(changes) ? changes : []) {
      if (!row || typeof row.id !== 'string' || typeof row.path !== 'string' || typeof row.sessionId !== 'string') continue;
      rows.set(row.id, row);
      const uri = vscode.Uri.file(row.path);
      const state = {
        resourceUri: uri,
        contextValue: 'dshPending',
        decorations: {
          tooltip: row.state === 'conflict' ? 'DSH change conflict: file changed on disk' : 'DSH pending change',
          strikeThrough: row.state === 'conflict',
        },
        command: { command: 'dshChanges.openDiff', title: 'Open DSH diff', arguments: [row.id] },
      };
      if (!grouped.has(row.sessionId)) grouped.set(row.sessionId, []);
      grouped.get(row.sessionId).push(state);
    }
    const labels = new Map();
    for (const [sessionId] of grouped) {
      const label = sessionNames.get(sessionId) || sessionId;
      labels.set(label, (labels.get(label) || 0) + 1);
    }
    const activeIds = new Set(grouped.keys());
    for (const [sessionId, states] of grouped) {
      let group = sessionGroups.get(sessionId);
      if (!group) {
        group = sourceControl.createResourceGroup(`session-${encodeId(sessionId)}`, sessionNames.get(sessionId) || sessionId);
        sessionGroups.set(sessionId, group);
      }
      const baseLabel = sessionNames.get(sessionId) || sessionId;
      group.label = labels.get(baseLabel) > 1 ? `${baseLabel} · ${sessionId.slice(-8)}` : baseLabel;
      group.resourceStates = states;
    }
    for (const [sessionId, group] of sessionGroups) {
      if (!activeIds.has(sessionId)) {
        group.dispose();
        sessionGroups.delete(sessionId);
      }
    }
  }

  async function refreshSessionNames() {
    if (Date.now() - sessionNamesFetchedAt < 5000) return;
    const rpcId = `dsh-vscode-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const response = await request(baseUrl.value, '/api/session.list', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: 'session.list', payload: {} }),
    });
    const items = response?.result?.ok ? response.result.value?.items : [];
    if (!Array.isArray(items)) return;
    sessionNames.clear();
    for (const summary of items) {
      if (typeof summary?.sessionId === 'string') sessionNames.set(summary.sessionId, sessionDisplayName(summary));
    }
    sessionNamesFetchedAt = Date.now();
  }

  async function refresh() {
    try {
      baseUrl.value = await discoverEndpoint();
      const [result] = await Promise.all([
        request(baseUrl.value, '/api/dsh-pending-file-changes/list'),
        refreshSessionNames().catch(() => {}),
      ]);
      const oldIds = [...rows.keys()];
      setStates(result.changes);
      baseProvider.refresh([...oldIds, ...rows.keys()]);
      headProvider.refresh([...oldIds, ...rows.keys()]);
      sourceControl.count = rows.size;
      sourceControl.statusBarCommands = [];
    } catch (error) {
      sourceControl.count = 0;
      sourceControl.statusBarCommands = [{ command: 'dshChanges.refresh', title: `DSH unavailable: ${error.message}` }];
    }
  }

  async function openDiff(arg) {
    const row = resourceFromArg(arg, rows);
    if (!row) return vscode.window.showWarningMessage('No DSH pending change was selected.');
    const baseUri = baseProvider.uriFor(row);
    const headUri = headProvider.uriFor(row);
    await vscode.commands.executeCommand('vscode.diff', baseUri, headUri, `DSH: ${path.basename(row.path)}`, { preview: false });
    try {
      const payload = await request(baseUrl.value, `/api/dsh-pending-file-changes/hunks?id=${encodeId(row.id)}`);
      const first = Array.isArray(payload?.hunks) ? payload.hunks[0] : undefined;
      if (first) await revealHunk(row, first, headUri);
    } catch {
      // The diff is already open; failure to reveal the first hunk should not
      // turn a successful file-open action into an error notification.
    }
  }

  async function openFromDshUri(uri) {
    const params = new URLSearchParams(uri.query);
    const requestedPath = params.get('path');
    const sessionId = params.get('sessionId');
    if (!requestedPath) return vscode.window.showWarningMessage('DSH Changes link is missing a file path.');
    await refresh();
    const resolvedPath = path.resolve(requestedPath).toLowerCase();
    const row = [...rows.values()].find(candidate =>
      path.resolve(candidate.path).toLowerCase() === resolvedPath
      && (!sessionId || candidate.sessionId === sessionId));
    if (!row) {
      return vscode.window.showWarningMessage(`No pending DSH change found for ${path.basename(requestedPath)}.`);
    }
    await openDiff(row);
  }

  async function openHunkReview(arg) {
    const row = resourceFromArg(arg, rows);
    if (!row) return vscode.window.showWarningMessage('No DSH pending change was selected.');
    const panel = vscode.window.createWebviewPanel(
      'dshHunkReview',
      `DSH Hunks: ${path.basename(row.path)}`,
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    const render = async (errorMessage = '') => {
      const current = rows.get(row.id) || row;
      try {
        const payload = await request(baseUrl.value, `/api/dsh-pending-file-changes/hunks?id=${encodeId(current.id)}`);
        panel.webview.html = hunkReviewHtml(current, payload, errorMessage);
      } catch (error) {
        panel.webview.html = hunkReviewHtml(current, null, error.message);
      }
    };
    context.subscriptions.push(panel.webview.onDidReceiveMessage(async message => {
      if (!message || message.type !== 'hunk-action' || !['confirm', 'revert'].includes(message.action)) return;
      const current = rows.get(row.id);
      if (!current) return render('This change has already been resolved.');
      try {
        await request(baseUrl.value, `/api/dsh-pending-file-changes/hunk/${message.action}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: current.id, revision: current.revision, hunkId: message.hunkId }),
        });
        await refresh();
        if (rows.has(row.id)) await render();
        else panel.webview.html = hunkReviewHtml(current, { revision: current.revision, hunks: [] });
      } catch (error) {
        await refresh();
        await render(error.message);
      }
    }));
    await render();
  }

  async function mutate(arg, action) {
    const row = resourceFromArg(arg, rows);
    if (!row) return vscode.window.showWarningMessage('No DSH pending change was selected.');
    const dirty = vscode.workspace.textDocuments.some(document => document.isDirty && path.resolve(document.uri.fsPath) === path.resolve(row.path));
    if (dirty) return vscode.window.showWarningMessage('Please save or discard the file in VS Code before confirming or reverting it.');
    try {
      await request(baseUrl.value, `/api/dsh-pending-file-changes/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: row.id, revision: row.revision }),
      });
      await refresh();
      vscode.window.showInformationMessage(action === 'confirm' ? 'DSH change confirmed.' : 'DSH change reverted.');
    } catch (error) {
      await refresh();
      vscode.window.showErrorMessage(`DSH ${action} failed: ${error.message}`);
    }
  }

  async function mutateHunk(rowId, hunkId, revision, action) {
    const row = rows.get(rowId);
    if (!row) return vscode.window.showWarningMessage('This DSH change has already been resolved.');
    try {
      await request(baseUrl.value, `/api/dsh-pending-file-changes/hunk/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: row.id, revision, hunkId }),
      });
      await refresh();
      vscode.window.showInformationMessage(action === 'confirm' ? 'DSH block confirmed.' : 'DSH block reverted.');
    } catch (error) {
      await refresh();
      vscode.window.showErrorMessage(`DSH block ${action} failed: ${error.message}`);
    }
  }

  async function revealHunk(row, target, headUri = headProvider.uriFor(row)) {
    let editor = vscode.window.visibleTextEditors.find(candidate => candidate.document.uri.toString() === headUri.toString());
    if (!editor) {
      await new Promise(resolve => setTimeout(resolve, 50));
      editor = vscode.window.visibleTextEditors.find(candidate => candidate.document.uri.toString() === headUri.toString());
    }
    if (!editor) return;
    const line = Math.min(
      Math.max(Number(target.headChangeStart ?? target.headStart) || 0, 0),
      Math.max(editor.document.lineCount - 1, 0),
    );
    editor.revealRange(new vscode.Range(line, 0, line, 0), vscode.TextEditorRevealType.InCenter);
  }

  async function jumpHunk(rowId, hunkIndex, direction) {
    const row = rows.get(rowId);
    if (!row) return vscode.window.showWarningMessage('This DSH change has already been resolved.');
    try {
      const payload = await request(baseUrl.value, `/api/dsh-pending-file-changes/hunks?id=${encodeId(row.id)}`);
      const hunks = Array.isArray(payload?.hunks) ? payload.hunks : [];
      const current = Number.isInteger(hunkIndex) ? hunkIndex : 0;
      const targetIndex = direction === 'previous' ? current - 1 : current + 1;
      const target = hunks[targetIndex];
      if (!target) return;
      const headUri = headProvider.uriFor(row);
      let editor = vscode.window.visibleTextEditors.find(candidate => candidate.document.uri.toString() === headUri.toString());
      if (!editor) {
        await vscode.commands.executeCommand('vscode.diff', baseProvider.uriFor(row), headUri, `DSH: ${path.basename(row.path)}`, { preview: false });
      }
      await revealHunk(row, target, headUri);
    } catch (error) {
      vscode.window.showErrorMessage(`DSH hunk navigation failed: ${error.message}`);
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('dshChanges.refresh', refresh),
    vscode.commands.registerCommand('dshChanges.openDiff', openDiff),
    vscode.commands.registerCommand('dshChanges.openHunkReview', openHunkReview),
    vscode.commands.registerCommand('dshChanges.confirmFile', arg => mutate(arg, 'confirm')),
    vscode.commands.registerCommand('dshChanges.revertFile', arg => mutate(arg, 'revert')),
    vscode.commands.registerCommand('dshChanges.confirmHunk', (rowId, hunkId, revision) => mutateHunk(rowId, hunkId, revision, 'confirm')),
    vscode.commands.registerCommand('dshChanges.revertHunk', (rowId, hunkId, revision) => mutateHunk(rowId, hunkId, revision, 'revert')),
    vscode.commands.registerCommand('dshChanges.previousHunk', (rowId, hunkIndex) => jumpHunk(rowId, hunkIndex, 'previous')),
    vscode.commands.registerCommand('dshChanges.nextHunk', (rowId, hunkIndex) => jumpHunk(rowId, hunkIndex, 'next')),
    vscode.window.registerUriHandler({
      handleUri: uri => {
        if (uri.path === '/open') void openFromDshUri(uri);
      },
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('dshChanges.endpoint')) void refresh();
    }),
  );
  await refresh();
  const timer = setInterval(() => void refresh(), Math.max(500, vscode.workspace.getConfiguration('dshChanges').get('pollIntervalMs', 1500)));
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
}

function deactivate() {}

module.exports = { activate, deactivate };
