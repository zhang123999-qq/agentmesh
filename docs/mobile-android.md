# Android 壳（静态导出 + Capacitor）

管理后台已经可以打成 Android APK。方案是 **Next.js 静态导出（`out/`）+ Capacitor 9**：`apps/web` 的全部页面都是客户端组件，导出后不需要任何 Node 运行时，WebView 直接加载本地静态资源。

> 服务端**不在** APK 里。APK 只是客户端壳，仍然连你自己的 AgentMesh 服务端（`wss://`）。

## 已完成的改造（阶段一）

| 文件 | 改动 |
| --- | --- |
| `apps/web/next.config.mjs` | `output: 'export'`、`trailingSlash: true`、`images.unoptimized`；移除 `headers()` |
| `docker/Caddyfile` | 接手原来由 Next 下发的三个安全响应头（`nosniff` / `X-Frame-Options` / `Referrer-Policy`） |
| `src/app/dashboard/tasks/detail/page.tsx` | 由 `/tasks/[id]` 迁移为 `/tasks/detail?id=...`（静态导出不能预渲染未知动态段），并用 `<Suspense>` 包住 `useSearchParams()` |
| `src/lib/ws-url.ts` | 运行时 WebSocket 地址解析：localStorage 覆盖 > 构建时 `NEXT_PUBLIC_WS_URL` > `ws://localhost:8787/ws` |
| `src/app/login/page.tsx` | 新增可折叠的「服务器地址」输入，打包版可现场切换环境（留空恢复内置地址） |
| `src/lib/sdk-provider.tsx` | `visibilitychange` / `online` 时立即重连（不等退避），靠 SDK 的 `lastSeenEpoch` 补发断线期间的消息 |
| `capacitor.config.ts` | `appId=com.agentmesh.admin`、`appName=AgentMesh`、`webDir=out` |
| `android/` | Capacitor 9 生成的原生工程（AGP 9.4.1 / Gradle 9.8.2 / compileSdk 37 / minSdk 26） |
| `android/app/src/main/res/xml/network_security_config.xml` | 全局禁明文，仅放行 `localhost` / `127.0.0.1` / `10.0.2.2` |

## 阶段二：本机构建环境

本机当前只有 JDK 25，没有 Android SDK。**注意工具链版本**：Capacitor 9 生成的是 AGP 9.4.1 + compileSdk **37**，不是 35——装错平台版本 Gradle 会直接报 `failed to find target with hash string 'android-37'`。

### 1. JDK 21（推荐，AGP 9 也接受 17+）

```powershell
winget install EclipseAdoptium.Temurin.21.JDK
$env:JAVA_HOME = "C:\Program Files\Eclipse Adoptium\jdk-21.0.5.11-hotspot"   # 按实际目录
$env:Path = "$env:JAVA_HOME\bin;$env:Path"
java -version
```

### 2. 最小化 Android SDK

下载 *Command line tools only (Windows)*，解压到 `C:\Android\cmdline-tools\latest`（必须存在 `latest\bin\sdkmanager.bat`），然后：

```powershell
$env:ANDROID_HOME = "C:\Android"
$env:Path = "$env:ANDROID_HOME\cmdline-tools\latest\bin;$env:ANDROID_HOME\platform-tools;$env:Path"

sdkmanager --licenses
sdkmanager "platform-tools" "platforms;android-37" "build-tools;37.0.0"
```

### 3. 出包

```powershell
cd F:\代码\agentmesh\apps\web
npm run android:sync                 # next build → out/ → cap sync android
cd android
.\gradlew.bat assembleDebug          # 产物: app\build\outputs\apk\debug\app-debug.apk
adb install -r app\build\outputs\apk\debug\app-debug.apk
```

`local.properties`（`sdk.dir=C:\\Android`）可写可不写——设了 `ANDROID_HOME` 就够了，且该文件已被忽略。

> **为什么不用本地 `@capacitor/cli`**：它的传递依赖 `tar@7` 有未修复的高危公告
> （GHSA 系列 symlink 逃逸），会让仓库的 `npm audit --audit-level=high` 门禁变红；`tar@8`
> 又不在它的版本范围内，`overrides` 在当前 npm 版本下对该边不生效。所以 CLI 通过
> `npx --yes @capacitor/cli@9.0.0` 调用（`apps/web/package.json` 的 `android:*` 脚本已封装），
> 不进依赖树。代价：`android:sync` 首次运行需要联网；`android/` 工程已提交，日常出包只需
> Gradle，不依赖 CLI。

### 4. 联调（真机连本机服务端）

WebView 里的 `localhost` 是**手机自己**。两种做法：

```powershell
# A. 反向端口转发（推荐，能用默认 ws://localhost:8787/ws）
adb reverse tcp:8787 tcp:8787

# B. 走局域网 IP：登录页「服务器地址」填 ws://192.168.x.x:8787/ws
```

生产必须是 `wss://`（Caddy 的 `tls internal` 自签证书在 WebView 里会直接白屏，真机请用可信证书域名）。

### 5. 正式签名

```powershell
cd F:\代码\agentmesh\apps\web\android
keytool -genkeypair -v -keystore agentmesh-release.keystore -alias agentmesh `
        -keyalg RSA -keysize 2048 -validity 10000
```

在 `android/keystore.properties`（已加入 `.gitignore`）写：

```properties
storeFile=../agentmesh-release.keystore
storePassword=***
keyAlias=agentmesh
keyPassword=***
```

`app/build.gradle` 里读取该文件配置 `signingConfigs.release`，然后 `.\gradlew.bat assembleRelease`。**keystore 丢失 = 无法再更新已上架的应用**，请离线备份两份。

## 已知边界

- **断网不会白屏**：壳层与静态资源在本地，能打开登录页；但数据全靠 `wss://`，断网时列表为空。真正的离线缓存（IndexedDB）没有做。
- **只有 admin 能登录**：APK 里装的是平台管理权限，别随手发给非管理员。
- **没有推送**：后台被系统挂起后收不到新任务通知，需要 FCM + 服务端推送才能补。
- **WebView 主题**：`next/font` 的 Inter 在构建时已自托管，离线可用；如果需要中文思源字体需另行打包。
- **没有在 CI 里构建 APK**：`android/` 的 Gradle 构建需要 Android SDK，GitHub 托管 runner 有，但当前没有加 job（避免拖慢每次提交）。需要的话可以单加一个只跑 release 的手动 workflow。
- **targetSdk 37 / minSdk 26**：Android 8.0 以下装不上；上架前按商店当年要求复核 targetSdk。

## 验收清单（出包后照着走）

1. 冷启动 → 登录页 3 秒内出现（不再依赖网络）。
2. 「服务器地址」填 `ws://10.0.2.2:8787/ws`（模拟器）或 `adb reverse` 后默认地址 → 登录成功。
3. 任务列表 → 详情页（`/dashboard/tasks/detail?id=...`）能打开，执行日志能实时刷新。
4. 切到后台 2 分钟再回来：`status` 应自动回到 connected，期间产生的消息补齐（看 `seq` 连续）。
5. 飞行模式开关一次：先 disconnected，恢复后自动重连，不需手动刷新。
6. 填一个 `http://` 地址 → 登录时给出明确报错，而不是静默失败。