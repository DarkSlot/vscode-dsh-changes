# DSH Changes for VS Code

## Install from a VSIX

The distributable file is `dsh-vscode-changes-0.1.2.vsix`. In VS Code, open
Extensions, select the `...` menu, choose **Install from VSIX...**, and select
that file. Alternatively run:

```powershell
code --install-extension E:\DeepseekHarness\vscode-dsh-changes\vscode-extension\dsh-vscode-changes-0.1.2.vsix
```

The recipient also needs the DSH host companion plugin
`dsh-pending-file-changes` enabled in DSH. Its source is in the repository
root's `dsh-pending-file-changes` folder; the VSIX only contains the VS Code
side and does not include local DSH sessions or `.dsh` data.

This MVP connects VS Code to the local `dsh-pending-file-changes` host plugin.
It contributes a `DSH Changes` source-control provider, read-only `dsh-base:`
and `dsh-head:` virtual documents, file-level Confirm/Revert commands, and
DSH-connected hunk actions. Each hunk in the native Diff Editor receives
CodeLens Confirm/Revert actions; the hunk review panel remains available as a
fallback. The file-level Confirm and Revert actions are also shown as inline
buttons when hovering a pending file in the SCM view.

Run the extension from VS Code's Extension Development Host. The DSH host must
be running with the companion plugin enabled; the desktop companion sync will
copy `dsh-pending-file-changes` into the web profile after restart. If automatic
endpoint discovery does not apply, set `dshChanges.endpoint` to the DSH web URL;
the built-in fallback is `http://127.0.0.1:1331`.

For a quick local run, launch VS Code with this folder as the extension
development path, then open the target workspace:

```powershell
code --extensionDevelopmentPath=E:\DeepseekHarness\vscode-dsh-changes\vscode-extension E:\path\to\workspace
```

One row represents the original text and the latest text for one file in one
DSH session. File-level Confirm removes the row and its stored snapshots;
file-level Revert restores the original text (or removes a newly-created file),
after checking that the on-disk file still matches the captured latest text.
The hunk review panel additionally allows each block to be confirmed or
reverted through DSH's API, with the same conflict checks.

Pending files are grouped into separate SCM sections by DSH session. The
extension uses the durable session title when available, then the workspace
folder name, and finally the session ID as a fallback. If two sessions have
the same title, a short session-ID suffix is added to keep the groups
distinguishable.

Each hunk's CodeLens also provides **Previous** and **Next** navigation. These
buttons reveal the adjacent hunk in the same Diff Editor without changing the
file contents; the first hunk has no Previous button and the last has no Next
button.

When a file diff is opened, the editor automatically reveals the first hunk;
periodic refreshes do not change the user's current scroll position.

To show the diff inline in one editor, enable VS Code's setting
`diffEditor.renderSideBySide: false`; the extension opens the standard VS Code
Diff Editor with a read-only DSH head snapshot, so native block edits cannot
silently bypass DSH.
