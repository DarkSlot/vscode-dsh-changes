# dsh-pending-file-changes

The host-side MVP for the DSH VS Code Changes extension.

It keeps one mutable pending change per `(session, file)`: the first successful
`tool-fs` write/edit stores the before and current text, while later writes only
replace the current text. The local API is intentionally small and loopback-only.
The VS Code extension owns presentation; this plugin does not add a browser view.

Pending rows are persisted as a per-session sidecar named
`dsh-pending-file-changes.json` inside the session directory, next to (but
separate from) `session.jsonl.zstd`. If a session has not created its canonical
directory yet, the plugin temporarily uses `.dsh/dsh-pending-file-changes/<session-id>.json`.
The old `.dsh/dsh-pending-file-changes.json` file is read once and migrated.
Resolved sessions delete their sidecar when the last row is confirmed or
reverted. The plugin never appends custom data to `session.jsonl.zstd`: that
file is an append-only sequence of DSH-owned Zstandard frames and must remain
readable by the session persistence backend.
