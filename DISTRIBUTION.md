# DSH Changes 分享包

## VS Code 侧

安装 `vscode-extension\\dsh-vscode-changes-0.1.2.vsix`：

```powershell
code --install-extension .\vscode-extension\dsh-vscode-changes-0.1.2.vsix
```

也可以在 VS Code 的扩展视图中选择 `...` → **Install from VSIX...**。

## DSH 侧

将 `dsh-pending-file-changes` 目录复制到：

```text
<DSH_HOME>/profiles/web/node_modules/dsh-pending-file-changes
```

并在 `<DSH_HOME>/profiles/web/cordis.patch.yml` 加入：

```yaml
- insert:
    - id: pending-file-changes
      name: 'dsh-pending-file-changes'
```

重启 DSH web 后生效。确认本机
`http://127.0.0.1:1331` 可访问；VS Code 扩展默认使用这个地址，也可以在
`dshChanges.endpoint` 中覆盖。

VS Code 扩展只负责展示和操作；DSH companion 插件负责捕获修改、保存会话
sidecar，以及执行确认/回退。分享包不包含任何个人会话、源文件或 `.dsh`
目录数据。
