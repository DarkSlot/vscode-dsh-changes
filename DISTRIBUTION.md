# DSH Changes 分享包

## VS Code 侧

安装 `vscode-extension\\dsh-vscode-changes-0.1.1.vsix`：

```powershell
code --install-extension .\vscode-extension\dsh-vscode-changes-0.1.1.vsix
```

也可以在 VS Code 的扩展视图中选择 `...` → **Install from VSIX...**。

## DSH 侧

本仓库开发时，host 插件源码已包含在本目录的
`dsh-pending-file-changes` 中；DSH Desktop 的 companion 同步链会直接从这里
读取并同步到 web profile，无需再维护 assets/plugins 下的副本。

分享给使用原版 DSH Desktop 的用户时，才需要将
`dsh-pending-file-changes` 目录复制到 DSH Desktop 的：

```text
<dsh-desktop>\assets\plugins\dsh-pending-file-changes
```

然后按 DSH 的 companion plugin 流程同步并重启 DSH web。确认本机
`http://127.0.0.1:1331` 可访问；VS Code 扩展默认使用这个地址，也可以在
`dshChanges.endpoint` 中覆盖。

VS Code 扩展只负责展示和操作；DSH companion 插件负责捕获修改、保存会话
sidecar，以及执行确认/回退。分享包不包含任何个人会话、源文件或 `.dsh`
目录数据。
