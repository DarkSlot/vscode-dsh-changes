# DSH Changes for VS Code

在 VS Code 中查看 DSH 对文件的待确认修改，并按文件或代码块确认、回退。

## 从源码安装

需要已运行的 DSH web，以及 VS Code 1.90 或更高版本。

1. 安装 DSH host 插件到目标 profile。将本仓库的
   `dsh-pending-file-changes` 整个目录复制到：

   ```text
   <DSH_HOME>/profiles/web/node_modules/dsh-pending-file-changes
   ```

   然后在 `<DSH_HOME>/profiles/web/cordis.patch.yml` 加入：

   ```yaml
   - insert:
       - id: pending-file-changes
         name: 'dsh-pending-file-changes'
   ```

   使用非 `web` profile 时，将上述两个 `web` 替换为实际 profile 名称。

2. 重启 DSH web。

3. 打包并安装 VS Code 扩展：

   ```powershell
   cd .\vscode-extension
   npx --yes @vscode/vsce package
   code --install-extension .\dsh-vscode-changes-0.1.2.vsix
   ```

4. 打开 VS Code 的 **Source Control**。扩展默认连接
   `http://127.0.0.1:1331`；如有需要，在设置中修改 `dshChanges.endpoint`。

## 开发运行

```powershell
code --extensionDevelopmentPath=E:\DeepseekHarness\vscode-dsh-changes\vscode-extension E:\path\to\workspace
```

`vscode-extension` 是 VS Code 扩展，`dsh-pending-file-changes` 是 DSH host
插件。确认和回退始终通过本机 DSH API 执行。
