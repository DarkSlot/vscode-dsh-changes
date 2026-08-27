import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";

const name = "dsh-pending-file-changes";
const inject = ["webServer", "tools"];
const MAX_TEXT_BYTES = 1024 * 1024;
const STATE_FILE = "dsh-pending-file-changes.json";
const ENDPOINT_FILE = "dsh-pending-file-changes-endpoint.json";
const SESSION_DIR = "sessions";
const FALLBACK_SESSION_DIR = "dsh-pending-file-changes";
const DIFF_CONTEXT_LINES = 3;

function home() {
  return process.env.DSH_HOME || join(homedir(), ".dsh");
}

function statePath() { return join(home(), STATE_FILE); }
function endpointPath() { return join(home(), ENDPOINT_FILE); }
function sessionsPath() { return join(home(), SESSION_DIR); }
function fallbackSessionPath(sessionId) { return join(home(), FALLBACK_SESSION_DIR, `${encodeSegment(sessionId)}.json`); }

// Keep this encoding identical to the JSONL session persistence backend. The
// pending-change file is a sidecar owned by this plugin; session.jsonl.zstd is
// deliberately left untouched.
function encodeSegment(raw) {
  if (raw === ".") return "~002E";
  if (raw === "..") return "~002E~002E";
  let out = "";
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    const character = String.fromCharCode(code);
    if (character !== "~" && /^[A-Za-z0-9._-]$/.test(character)) out += character;
    else out += `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
  }
  return out || "~0000";
}

function projectKey(cwd) {
  let readable = "";
  let separatorRun = false;
  for (let index = 0; index < cwd.length; index += 1) {
    const code = cwd.charCodeAt(index);
    const character = String.fromCharCode(code);
    if (character === "/" || character === "\\" || character === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
    } else if (character !== "~" && /^[A-Za-z0-9._-]$/.test(character)) {
      readable += character;
      separatorRun = false;
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
      separatorRun = false;
    }
  }
  const slug = readable.replace(/^-+/, "") || "root";
  return `--${slug.slice(0, 251)}--`;
}

function canonicalSessionPath(sessionId, cwd) {
  if (typeof cwd !== "string" || cwd.length === 0) return null;
  return join(sessionsPath(), projectKey(cwd), encodeSegment(sessionId), STATE_FILE);
}

function hashText(text) {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function linesOf(text) {
  return text === "" ? [] : text.split("\n");
}

function textOf(lines) {
  return lines.join("\n");
}

// Myers line diff keeps the host plugin self-contained; it avoids depending
// on whatever npm packages happen to be present in a copied DSH profile.
function lineDiff(oldLines, newLines) {
  const n = oldLines.length;
  const m = newLines.length;
  const max = n + m;
  const vector = new Map([[1, 0]]);
  const trace = [];
  for (let distance = 0; distance <= max; distance += 1) {
    trace.push(new Map(vector));
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      let oldIndex;
      if (diagonal === -distance || (diagonal !== distance && (vector.get(diagonal - 1) ?? -Infinity) < (vector.get(diagonal + 1) ?? -Infinity))) {
        oldIndex = vector.get(diagonal + 1) ?? 0;
      } else {
        oldIndex = (vector.get(diagonal - 1) ?? 0) + 1;
      }
      let newIndex = oldIndex - diagonal;
      while (oldIndex < n && newIndex < m && oldLines[oldIndex] === newLines[newIndex]) {
        oldIndex += 1;
        newIndex += 1;
      }
      vector.set(diagonal, oldIndex);
      if (oldIndex >= n && newIndex >= m) {
        const operations = [];
        oldIndex = n;
        newIndex = m;
        for (let d = trace.length - 1; d > 0; d -= 1) {
          const prior = trace[d];
          const k = oldIndex - newIndex;
          const previousK = k === -d || (k !== d && (prior.get(k - 1) ?? -Infinity) < (prior.get(k + 1) ?? -Infinity)) ? k + 1 : k - 1;
          const previousOld = prior.get(previousK) ?? 0;
          const previousNew = previousOld - previousK;
          while (oldIndex > previousOld && newIndex > previousNew) {
            operations.push({ type: "equal", oldIndex: oldIndex - 1, newIndex: newIndex - 1 });
            oldIndex -= 1;
            newIndex -= 1;
          }
          if (oldIndex === previousOld) {
            operations.push({ type: "insert", newIndex: newIndex - 1 });
            newIndex -= 1;
          } else {
            operations.push({ type: "delete", oldIndex: oldIndex - 1 });
            oldIndex -= 1;
          }
        }
        while (oldIndex > 0 && newIndex > 0) {
          operations.push({ type: "equal", oldIndex: oldIndex - 1, newIndex: newIndex - 1 });
          oldIndex -= 1;
          newIndex -= 1;
        }
        while (oldIndex > 0) {
          operations.push({ type: "delete", oldIndex: oldIndex - 1 });
          oldIndex -= 1;
        }
        while (newIndex > 0) {
          operations.push({ type: "insert", newIndex: newIndex - 1 });
          newIndex -= 1;
        }
        return operations.reverse();
      }
    }
  }
  return [];
}

function computeHunks(baseText, headText) {
  const baseLines = linesOf(baseText);
  const headLines = linesOf(headText);
  const operations = lineDiff(baseLines, headLines);
  const entries = [];
  let baseCursor = 0;
  let headCursor = 0;
  for (const operation of operations) {
    entries.push({ ...operation, baseCursor, headCursor });
    if (operation.type !== "insert") baseCursor += 1;
    if (operation.type !== "delete") headCursor += 1;
  }
  const changed = entries.map((entry, index) => entry.type === "equal" ? -1 : index).filter(index => index >= 0);
  if (changed.length === 0) return [];
  const groups = [];
  for (const index of changed) {
    const start = Math.max(0, index - DIFF_CONTEXT_LINES);
    const end = Math.min(entries.length - 1, index + DIFF_CONTEXT_LINES);
    const previous = groups.at(-1);
    if (previous && start <= previous.end + 1) previous.end = Math.max(previous.end, end);
    else groups.push({ start, end });
  }
  return groups.map(({ start, end }) => {
    const oldLines = [];
    const newLines = [];
    const changedEntries = entries.slice(start, end + 1).filter(entry => entry.type !== "equal");
    for (const entry of entries.slice(start, end + 1)) {
      if (entry.type !== "insert") oldLines.push(baseLines[entry.oldIndex]);
      if (entry.type !== "delete") newLines.push(headLines[entry.newIndex]);
    }
    const oldText = textOf(oldLines);
    const newText = textOf(newLines);
    const baseStart = entries[start].baseCursor;
    const headStart = entries[start].headCursor;
    const headChangeStart = Math.min(...changedEntries.map(entry => entry.headCursor));
    const headChangedEntries = changedEntries.filter(entry => entry.type !== "delete");
    const headChangeEnd = headChangedEntries.length === 0
      ? headChangeStart
      : Math.max(...headChangedEntries.map(entry => entry.headCursor + 1));
    const hasDeletions = changedEntries.some(entry => entry.type === "delete");
    const hasInsertions = changedEntries.some(entry => entry.type === "insert");
    const id = createHash("sha256").update(`${baseStart}:${oldLines.length}:${headStart}:${newLines.length}:${hashText(oldText)}:${hashText(newText)}`).digest("hex").slice(0, 24);
    return {
      id,
      baseStart,
      baseCount: oldLines.length,
      headStart,
      headCount: newLines.length,
      headChangeStart,
      headChangeEnd,
      hasDeletions,
      hasInsertions,
      oldText,
      newText,
    };
  });
}

function findHunk(row, hunkId) {
  return computeHunks(row.base.exists ? row.base.text : "", row.head.exists ? row.head.text : "").find(hunk => hunk.id === hunkId);
}

function replaceHunk(text, start, count, expectedText, replacementText) {
  const lines = linesOf(text);
  const actual = textOf(lines.slice(start, start + count));
  if (actual !== expectedText) {
    const error = new Error("pending hunk no longer matches the captured file");
    error.code = "CONFLICT";
    throw error;
  }
  return textOf([...lines.slice(0, start), ...linesOf(replacementText), ...lines.slice(start + count)]);
}

function keyFor(sessionId, filePath) {
  return createHash("sha256").update(`${sessionId}\0${filePath}`).digest("hex").slice(0, 32);
}

function safeJson(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

async function readJson(path) {
  try {
    return safeJson(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return {};
  }
}

async function atomicJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}

function isLoopback(req) {
  const address = req.socket && req.socket.remoteAddress;
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function sendJson(res, status, body) {
  const bytes = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(bytes.length),
  });
  res.end(bytes);
}

function sendText(res, status, text) {
  const bytes = Buffer.from(text, "utf8");
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(bytes.length),
  });
  res.end(bytes);
}

async function requestBody(req) {
  return await new Promise((resolveBody, reject) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      text += chunk;
      if (Buffer.byteLength(text, "utf8") > 16 * 1024) reject(new Error("request body too large"));
    });
    req.on("end", () => {
      if (!text) return resolveBody({});
      try { resolveBody(safeJson(JSON.parse(text))); } catch { reject(new Error("invalid JSON")); }
    });
    req.on("error", reject);
  });
}

function rowSummary(row) {
  return {
    id: row.id,
    sessionId: row.sessionId,
    path: row.path,
    revision: row.revision,
    state: row.state,
    baseExists: row.base.exists,
    headExists: row.head.exists,
    baseHash: row.base.hash,
    headHash: row.head.hash,
    baseBytes: row.base.exists ? Buffer.byteLength(row.base.text, "utf8") : 0,
    headBytes: row.head.exists ? Buffer.byteLength(row.head.text, "utf8") : 0,
  };
}

function rowContent(row, side) {
  const value = side === "base" ? row.base : row.head;
  return value.exists ? value.text : "";
}

function rowHunks(row) {
  return computeHunks(row.base.exists ? row.base.text : "", row.head.exists ? row.head.text : "");
}

async function readDiskHash(filePath) {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size > MAX_TEXT_BYTES) return { exists: false, hash: null };
    const text = await readFile(filePath, "utf8");
    if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES || text.includes("\r")) {
      return { exists: true, hash: null };
    }
    return { exists: true, hash: hashText(text) };
  } catch (error) {
    if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return { exists: false, hash: null };
    throw error;
  }
}

async function restoreDisk(row) {
  const actual = await readDiskHash(row.path);
  const expected = row.head.exists ? { exists: true, hash: row.head.hash } : { exists: false, hash: null };
  if (actual.exists !== expected.exists || actual.hash !== expected.hash) {
    const error = new Error("file changed on disk since DSH captured the pending change");
    error.code = "CONFLICT";
    throw error;
  }
  if (!row.base.exists) {
    if (actual.exists) await unlink(row.path);
    return;
  }
  const temporary = `${row.path}.${process.pid}.${Math.random().toString(16).slice(2)}.dsh-restore`;
  await writeFile(temporary, row.base.text, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, row.path);
}

async function writeDiskHead(row, nextText, nextExists) {
  const actual = await readDiskHash(row.path);
  const expected = row.head.exists ? { exists: true, hash: row.head.hash } : { exists: false, hash: null };
  if (actual.exists !== expected.exists || actual.hash !== expected.hash) {
    const error = new Error("file changed on disk since DSH captured the pending change");
    error.code = "CONFLICT";
    throw error;
  }
  if (!nextExists) {
    if (actual.exists) await unlink(row.path);
    return;
  }
  const temporary = `${row.path}.${process.pid}.${Math.random().toString(16).slice(2)}.dsh-hunk`;
  await writeFile(temporary, nextText, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, row.path);
}

function mutationFromResult(exec, result) {
  if (result?.isError || (exec.name !== "write" && exec.name !== "edit")) return null;
  const value = result.value;
  if (!value || typeof value !== "object") return null;
  const pathValue = typeof value.path === "string" ? value.path : "";
  if (!isAbsolute(pathValue)) return null;
  const filePath = resolve(pathValue);
  const after = typeof value.after === "string" ? value.after : null;
  if (after === null || Buffer.byteLength(after, "utf8") > MAX_TEXT_BYTES || after.includes("\r")) return null;
  if (!exec.agent?.session?.id) return null;
  if (exec.name === "write" && value.operation === "update" && typeof value.before !== "string") return null;
  const beforeExists = exec.name === "write" ? value.operation !== "create" : true;
  const before = beforeExists && typeof value.before === "string" ? value.before : "";
  if (beforeExists && Buffer.byteLength(before, "utf8") > MAX_TEXT_BYTES || before.includes("\r")) return null;
  return {
    sessionId: String(exec.agent.session.id),
    cwd: typeof exec.agent.session.header?.cwd === "string"
      ? exec.agent.session.header.cwd
      : (typeof exec.agent.session.cwd === "string" ? exec.agent.session.cwd : undefined),
    path: filePath,
    before: { exists: beforeExists, text: before, hash: beforeExists ? hashText(before) : null },
    after: { exists: true, text: after, hash: hashText(after) },
  };
}

function makeRoutes(store) {
  async function list(req, res) {
    if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
    sendJson(res, 200, { changes: [...store.values()].map(rowSummary) });
  }
  async function content(req, res, side) {
    if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
    const url = new URL(req.url, "http://127.0.0.1");
    const row = store.get(url.searchParams.get("id") || "");
    if (!row) return sendJson(res, 404, { error: "pending change not found" });
    sendText(res, 200, rowContent(row, side));
  }
  async function hunks(req, res) {
    if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
    const url = new URL(req.url, "http://127.0.0.1");
    const row = store.get(url.searchParams.get("id") || "");
    if (!row) return sendJson(res, 404, { error: "pending change not found" });
    sendJson(res, 200, { id: row.id, revision: row.revision, hunks: rowHunks(row) });
  }
  async function action(req, res, kind) {
    if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
    let body;
    try { body = await requestBody(req); } catch (error) { return sendJson(res, 400, { error: error.message }); }
    const row = store.get(typeof body.id === "string" ? body.id : "");
    if (!row) return sendJson(res, 404, { error: "pending change not found" });
    if (body.revision !== row.revision) return sendJson(res, 409, { error: "pending change is stale", code: "STALE" });
    try {
      if (kind === "revert") await restoreDisk(row);
      store.delete(row.id);
      await store.persist();
      sendJson(res, 200, { ok: true, id: row.id });
    } catch (error) {
      const status = error.code === "CONFLICT" ? 409 : 500;
      sendJson(res, status, { error: String(error.message || error), code: error.code || "ERROR" });
    }
  }
  async function hunkAction(req, res, kind) {
    if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
    let body;
    try { body = await requestBody(req); } catch (error) { return sendJson(res, 400, { error: error.message }); }
    const row = store.get(typeof body.id === "string" ? body.id : "");
    if (!row) return sendJson(res, 404, { error: "pending change not found" });
    if (body.revision !== row.revision) return sendJson(res, 409, { error: "pending change is stale", code: "STALE" });
    if (row.state === "conflict") return sendJson(res, 409, { error: "pending change is in conflict", code: "CONFLICT" });
    const hunk = findHunk(row, typeof body.hunkId === "string" ? body.hunkId : "");
    if (!hunk) return sendJson(res, 409, { error: "pending hunk is stale", code: "STALE" });
    try {
      if (kind === "confirm") {
        const baseText = row.base.exists ? row.base.text : "";
        const nextBase = replaceHunk(baseText, hunk.baseStart, hunk.baseCount, hunk.oldText, hunk.newText);
        row.base = { exists: true, text: nextBase, hash: hashText(nextBase) };
      } else {
        const headText = row.head.exists ? row.head.text : "";
        const nextHead = replaceHunk(headText, hunk.headStart, hunk.headCount, hunk.newText, hunk.oldText);
        const nextExists = row.head.exists && (row.base.exists || nextHead.length > 0);
        await writeDiskHead(row, nextHead, nextExists);
        row.head = { exists: nextExists, text: nextExists ? nextHead : "", hash: nextExists ? hashText(nextHead) : null };
      }
      row.revision += 1;
      if (rowHunks(row).length === 0) {
        store.delete(row.id);
        await store.persist();
        return sendJson(res, 200, { ok: true, id: row.id, resolved: true });
      }
      row.state = "ready";
      await store.persist();
      sendJson(res, 200, { ok: true, id: row.id, revision: row.revision, resolved: false });
    } catch (error) {
      const status = error.code === "CONFLICT" ? 409 : 500;
      sendJson(res, status, { error: String(error.message || error), code: error.code || "ERROR" });
    }
  }
  return {
    list,
    hunks,
    base: (req, res) => content(req, res, "base"),
    head: (req, res) => content(req, res, "head"),
    confirm: (req, res) => action(req, res, "confirm"),
    revert: (req, res) => action(req, res, "revert"),
    hunkConfirm: (req, res) => hunkAction(req, res, "confirm"),
    hunkRevert: (req, res) => hunkAction(req, res, "revert"),
  };
}

function validRow(id, value) {
  return value && value.id === id && typeof value.path === "string" && typeof value.sessionId === "string"
    && value.base && value.head;
}

async function existingDirectory(path) {
  try { return (await stat(path)).isDirectory(); } catch { return false; }
}

async function readSidecar(path, store, sessionPaths) {
  const value = await readJson(path);
  for (const [id, row] of Object.entries(value)) {
    if (!validRow(id, row)) continue;
    if (store.has(id)) continue;
    store.set(id, row);
    sessionPaths.set(row.sessionId, path);
  }
}

async function discoverSessionSidecars(store, sessionPaths) {
  const root = sessionsPath();
  if (await existingDirectory(root)) {
    let projects = [];
    try { projects = await readdir(root, { withFileTypes: true }); } catch { projects = []; }
    for (const project of projects) {
      if (!project.isDirectory()) continue;
      const projectPath = join(root, project.name);
      let sessions = [];
      try { sessions = await readdir(projectPath, { withFileTypes: true }); } catch { sessions = []; }
      for (const session of sessions) {
        if (!session.isDirectory()) continue;
        const sidecar = join(projectPath, session.name, STATE_FILE);
        // Keep an encoded-id lookup too. This lets a legacy global row be
        // migrated into an already-existing canonical session directory even
        // when the old row predates the cwd field.
        sessionPaths.set(session.name, sidecar);
        try { await readSidecar(sidecar, store, sessionPaths); } catch { /* missing sidecar is normal */ }
      }
    }
  }
  const fallbackRoot = join(home(), FALLBACK_SESSION_DIR);
  if (await existingDirectory(fallbackRoot)) {
    let files = [];
    try { files = await readdir(fallbackRoot, { withFileTypes: true }); } catch { files = []; }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;
      const sidecar = join(fallbackRoot, file.name);
      try { await readSidecar(sidecar, store, sessionPaths); } catch { /* malformed sidecar is ignored */ }
    }
  }
}

async function apply(ctx) {
  const store = new Map();
  const sessionPaths = new Map();
  await discoverSessionSidecars(store, sessionPaths);
  const legacy = await readJson(statePath());
  for (const [id, value] of Object.entries(legacy)) {
    if (!validRow(id, value) || store.has(id)) continue;
    store.set(id, value);
  }
  let persistTail = Promise.resolve();
  store.persist = () => {
    persistTail = persistTail.then(async () => {
      const grouped = new Map();
      for (const row of store.values()) {
        const path = sessionPaths.get(row.sessionId)
          || sessionPaths.get(encodeSegment(row.sessionId))
          || canonicalSessionPath(row.sessionId, row.cwd)
          || fallbackSessionPath(row.sessionId);
        sessionPaths.set(row.sessionId, path);
        if (!grouped.has(path)) grouped.set(path, {});
        grouped.get(path)[row.id] = row;
      }
      const paths = new Set([...sessionPaths.values(), ...grouped.keys()]);
      for (const path of paths) {
        const rows = grouped.get(path);
        if (rows && Object.keys(rows).length > 0) await atomicJson(path, rows);
        else await unlink(path).catch((error) => { if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error; });
      }
      await unlink(statePath()).catch((error) => { if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error; });
    });
    return persistTail;
  };
  if (Object.keys(legacy).some((id) => validRow(id, legacy[id]))) {
    await store.persist();
  }
  const routes = makeRoutes(store);
  const localOnly = (handler) => async (req, res) => {
    if (!isLoopback(req)) return sendJson(res, 403, { error: "loopback only" });
    try { return await handler(req, res); } catch (error) {
      return sendJson(res, 500, { error: String(error.message || error), code: error.code || "ERROR" });
    }
  };
  const disposers = [
    ctx.webServer.register({ kind: "exact", path: "/api/dsh-pending-file-changes/list", handler: localOnly(routes.list) }),
    ctx.webServer.register({ kind: "exact", path: "/api/dsh-pending-file-changes/hunks", handler: localOnly(routes.hunks) }),
    ctx.webServer.register({ kind: "exact", path: "/api/dsh-pending-file-changes/base", handler: localOnly(routes.base) }),
    ctx.webServer.register({ kind: "exact", path: "/api/dsh-pending-file-changes/head", handler: localOnly(routes.head) }),
    ctx.webServer.register({ kind: "exact", path: "/api/dsh-pending-file-changes/confirm", handler: localOnly(routes.confirm) }),
    ctx.webServer.register({ kind: "exact", path: "/api/dsh-pending-file-changes/revert", handler: localOnly(routes.revert) }),
    ctx.webServer.register({ kind: "exact", path: "/api/dsh-pending-file-changes/hunk/confirm", handler: localOnly(routes.hunkConfirm) }),
    ctx.webServer.register({ kind: "exact", path: "/api/dsh-pending-file-changes/hunk/revert", handler: localOnly(routes.hunkRevert) }),
  ];
  try {
    await mkdir(home(), { recursive: true });
    await atomicJson(endpointPath(), { baseUrl: `http://127.0.0.1:${ctx.webServer.port}`, updatedAt: Date.now() });
  } catch (error) {
    ctx.logger?.warn?.(`dsh-pending-file-changes: endpoint discovery file unavailable: ${String(error.message || error)}`);
  }
  let persistQueue = Promise.resolve();
  const enqueuePersist = () => {
    persistQueue = persistQueue.then(() => store.persist()).catch((error) => {
      ctx.logger?.error?.(`dsh-pending-file-changes: persist failed: ${String(error.message || error)}`);
    });
  };
  const disposeResult = ctx.on("tools/result", (exec, result) => {
    const mutation = mutationFromResult(exec, result);
    if (!mutation) return;
    const id = keyFor(mutation.sessionId, mutation.path);
    const current = store.get(id);
    if (current && (current.state === "conflict" || current.head.hash !== mutation.before.hash)) {
      current.state = "conflict";
      enqueuePersist();
      return;
    }
    const row = current || {
      id,
      sessionId: mutation.sessionId,
      ...(mutation.cwd !== undefined ? { cwd: mutation.cwd } : {}),
      path: mutation.path,
      revision: 0,
      state: "ready",
      base: mutation.before,
      head: mutation.after,
    };
    if (mutation.cwd !== undefined) row.cwd = mutation.cwd;
    if (current) {
      row.head = mutation.after;
      row.state = "ready";
      row.revision += 1;
    }
    store.set(id, row);
    enqueuePersist();
  });
  disposers.push(disposeResult);
  return () => { for (const dispose of disposers) dispose?.(); };
}

export { apply, inject, name };
