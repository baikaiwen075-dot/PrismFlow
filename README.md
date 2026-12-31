# PrismFlow

**适用于 Windows 和 Android 的多协议代理与分流客户端。** PrismFlow 使用 sing-box 内核，借鉴 v2rayN 的批量导入、测速和节点管理流程，并提供桌面侧栏与移动端底部导航。

*English overview · PrismFlow is a sing-box-powered proxy and routing client for Windows and Android. It combines v2rayN-inspired node management and network testing with a shared responsive UI.*

## Features · 功能

| 功能 | 支持范围 |
| --- | --- |
| 节点协议 | VLESS、VMess、Trojan、Shadowsocks、Hysteria2、TUIC、WireGuard、SOCKS、HTTP |
| 订阅导入 | Base64 链接列表、纯文本链接列表、SIP008 JSON、Clash/Mihomo YAML、sing-box JSON |
| 节点管理与测速 | 批量筛选、排序、去重、TCPing、真实连接延迟（HTTP 响应头耗时）、实际下载测速 |
| 路由与监控 | 可视化路由规则、规则／全局／直连模式、Clash API 实时流量与连接、日志 |
| Windows | 系统代理、TUN、系统托盘、通过应用下载 sing-box |
| Android | VpnService、按应用代理、快速设置磁贴、可断开连接的前台通知 |

## Architecture · 架构

```mermaid
flowchart LR
  Core["packages/core · 解析与配置生成"] --> UI["packages/ui · React 界面"]
  UI --> Bridge["PrismBridge"]
  Bridge --> Desktop["apps/desktop · Electron"]
  Bridge --> Android["apps/android · Capacitor + Kotlin"]
  Bridge --> Browser["浏览器预览 · 模拟桥接"]
  Desktop --> Exe["sing-box 进程"]
  Android --> VPN[":vpn 进程 · VpnService + libbox"]
```

- `packages/core` 提供协议解析、订阅导入、路由配置和桥接类型。
- `packages/ui` 提供共用界面，依次选择 Electron、Capacitor 或浏览器桥接。
- `apps/desktop` 管理内核进程、系统代理、托盘与 Windows 打包。
- `apps/android` 管理 Android WebView、VPN 授权、TUN、磁贴和原生测速。
- `.github/workflows` 运行工作区检查并为版本标签生成 Windows 与 Android 发布包。

## Development · 本地开发

工作区需要 Node.js 20+，CI 使用 Node.js 22。

```sh
npm ci
npm run dev:ui
```

打开 Vite 输出的地址即可预览界面。浏览器预览使用模拟代理状态。开发检查可运行 `npm run typecheck`、`npm test` 和 `npm run build`。

### Windows · Electron

```sh
npm run build
npm run dev:desktop
```

在应用的设置页下载 sing-box。内核存放在用户应用数据目录。使用 TUN 时按应用提示授予管理员权限。运行 `npm run package:win --workspace @prismflow/desktop` 可生成 NSIS 安装包和便携 ZIP。

### Android · Capacitor + Gradle

Android 设备需运行 Android 8.0（API 26）或更高版本。构建需安装 Android SDK 35、Build Tools 35、Gradle 8.11.1 和 JDK 21，并设置 `ANDROID_HOME`。首次生成 libbox 还需 Go 1.26、OpenJDK 17 和 NDK 28.0.13004108。

1. 在仓库根目录运行 `npm run build:core` 和 `npm run build:ui`。
2. 使用 OpenJDK 17 运行 `bash apps/android/scripts/fetch-libbox.sh`，或在 Windows 执行 `./apps/android/scripts/fetch-libbox.ps1`。脚本使用 `gomobile` 和 `gobind` v0.1.13，从 [sing-box v1.14.12](https://github.com/SagerNet/sing-box/releases/tag/v1.14.12) 源码构建 `apps/android/android/app/libs/libbox.aar`，仅包含 `arm64-v8a` 和 `armeabi-v7a`。脚本会复用已有的 AAR，升级前请先移走旧版文件。
3. 切换到 JDK 21。在 `apps/android` 中运行 `npm install` 和 `npm run sync`，将 Vite 构建产物同步进 Android WebView。
4. 在 `apps/android/android` 中运行 `gradle :app:testDebugUnitTest :app:assembleDebug`，校验绑定并构建调试版。可使用 `adb install -r app/build/outputs/apk/debug/app-universal-debug.apk` 安装并首次在应用内授权 VPN。随后可将 PrismFlow 添加到系统快速设置。

`LibboxAdapter` 在各进程中调用一次 `Libbox.setup(SetupOptions)`，通过 `Libbox.newCommandServer(CommandServerHandler, PlatformInterface)` 创建 [CommandServer](https://github.com/SagerNet/sing-box/blob/v1.14.12/experimental/libbox/command_server.go)。VPN 和探针均使用 `startOrReloadService(String, OverrideOptions)` 启动服务，无需开启命令监听端口。关闭时依次调用 `closeService()`、`close()`。平台通过 `openTun(TunOptions)` 提供 TUN 文件描述符，通过 `LocalDNSTransport` 在物理网络上解析本地 DNS。[上游绑定源码](https://github.com/SagerNet/sing-box/tree/v1.14.12/experimental/libbox)

### Releases · 发布

推送 `v*` 标签或在该标签上手动运行 Release 工作流时，工作流会先核对版本，再构建 Windows 安装包与便携包、Android 正式签名 APK，并发布这些文件和 `SHA256SUMS.txt`。标签构建缺少 Android 签名配置时会停止发布。手动构建分支时可生成仅供测试的调试 APK。

## Privacy & License · 隐私与开源

应用自带的节点和订阅数量均为零。你导入的订阅、节点及凭据保存在设备的应用私有存储中。订阅更新与速度测试会向你配置的地址发起请求。仓库通过 `.gitignore` 排除本地配置、签名文件、内核二进制与构建产物。

PrismFlow 采用 **GPL-3.0-or-later**，使用 [SagerNet/sing-box](https://github.com/SagerNet/sing-box) 的内核和 Android libbox 绑定。上游源码及许可见 [sing-box v1.14.12](https://github.com/SagerNet/sing-box/tree/v1.14.12) 和 [GNU GPL v3](https://www.gnu.org/licenses/gpl-3.0.html)。
