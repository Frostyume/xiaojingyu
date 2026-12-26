# 分发打包、更新清单与代码签名

本文说明如何用仓库内置脚本生成 Tauri 2 更新清单（`latest.json`）与校验文件（`SHA256SUMS.txt`），如何启用可选的更新签名，以及 Windows SmartScreen 提示的真实处理方式。

---

## 一、生成 `latest.json` 与 `SHA256SUMS.txt`

仓库提供了零外部依赖的脚本 `tools/gen-release-manifest.mjs`。构建好 Windows NSIS 安装包后，可以本地运行：

```powershell
node tools/gen-release-manifest.mjs `
  --installer ".\XiaoJingYu_2.0.0_x64-setup.exe" `
  --version "2.0.0" `
  --repo "Frostyume/xiaojingyu" `
  --out-dir ".\dist-release"
```

可选参数：
- `--sig <path>`：传入 Tauri 生成的 `.sig` 签名文件路径，写入 `latest.json` 的 `signature` 字段（未传时留空字符串 `""`）。
- `--asset-name <name>`：指定 Release 下载 URL 中的纯 ASCII 文件名（默认取 `--installer` 的文件名）。
- `--notes <text>`：写入 `latest.json` 的简短更新说明。
- `--pub-date <iso>`：指定发布时间（默认当前 UTC ISO 时间）。

输出文件：
- `latest.json`：兼容 Tauri 2 Updater 格式，包含 `version`、`notes`、`pub_date` 与 `platforms["windows-x86_64"]`（`url`、`sha256`、`signature`）。
- `SHA256SUMS.txt`：标准 `<sha256>  <filename>` 格式，方便用户在下载后核对完整性。

### 用户侧校验方式（PowerShell）

```powershell
Get-FileHash .\XiaoJingYu_2.0.0_x64-setup.exe -Algorithm SHA256
```

将输出的哈希与 Release 中的 `SHA256SUMS.txt` 逐字符对比一致即可。

---

## 二、手动打包工作流（`release-package.yml`）

`.github/workflows/release-package.yml` 仅通过 `workflow_dispatch` 手动触发，不影响现有的 `ci.yml` 和 `desktop-build.yml`。

它会在 `windows-latest` 上：
1. 编译 NSIS 安装包（仅在检测到密钥时开启签名产物）。
2. 按需调用 Windows `signtool` 做 Authenticode 签名（未配置证书时自动跳过，不会导致构建失败）。
3. 调用 `node tools/gen-release-manifest.mjs` 生成 `latest.json` 和 `SHA256SUMS.txt`。
4. 将安装包、可选 `.sig`、`latest.json`、`SHA256SUMS.txt` 打包上传为 workflow artifact。

---

## 三、Tauri 2 自动更新签名密钥配置

Tauri 自动更新校验的是**更新包签名**（与 Windows 系统信任的 Authenticode 证书是两套机制）。如果你想启用自动更新：

1. 在本地使用 Tauri CLI 生成一对签名密钥（私钥**绝对不要**提交进仓库）：
   ```powershell
   tauri signer generate -w .\.keys\xiaojingyu.key
   ```
2. 把私钥内容与密码（若设置了密码）存入 GitHub 仓库 Secrets：
   - `TAURI_SIGNING_PRIVATE_KEY`
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`
3. 参考 `apps/desktop-tauri/tauri.updater.conf.example.json`，把**公钥**（`pubkey`）和 `endpoints`（指向 `https://github.com/Frostyume/xiaojingyu/releases/latest/download/latest.json`）按需合入你的打包配置。

> 没配置 `TAURI_SIGNING_PRIVATE_KEY` 时，`release-package.yml` 会自动降级为无签名打包，`latest.json` 中的 `signature` 字段为空字符串。

---

## 四、关于 Windows SmartScreen 拦截（实话说明）

Tauri 的更新签名**只能**保证客户端校验证书由你本人签发，**不能**消除 Windows 首次打开 `.exe` 时弹出的「Windows 已保护你的电脑（SmartScreen）」提醒。

要真正消除 Windows SmartScreen 拦截，只有两条合规路径：

1. **配置 Windows Authenticode 代码签名证书**（如商业 EV/OV 证书，或 Azure Trusted Signing）：将 `.pfx` Base64 与密码配置到 GitHub Secrets 的 `WINDOWS_CERT_PFX_BASE64` 和 `WINDOWS_CERT_PASSWORD`，`release-package.yml` 会在临时目录解包签名并在 `finally` 中立即销毁证书文件。
2. **提交微软商店（Microsoft Store）**：通过商店分发与审核后，安装过程由微软商店链路托管，不再触发独立 `.exe` 的未知发布者拦截。

在尚未购买证书或上架商店前，建议同时提供源码运行方式与 `SHA256SUMS.txt` 供用户核验。
