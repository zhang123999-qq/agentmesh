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
| `src/lib/sdk-provider.tsx` | `visibilitychange` / `online` / Capacitor `appStateChange` 回前台时立即健康检查与重连（不等退避），靠 SDK 的 `lastSeenEpoch` 补发断线期间的消息；可见时 25s 一次应用层 `ping`；JWT 到期前 5 分钟或 `-32001` 时静默 `agent.refresh` 续期 |
| `src/lib/session.ts` | 会话持久化：JWT + `refreshToken`（同级 localStorage，**永不存 secret**）；过期不清空而是进入待续期状态，refresh 也失效才丢弃 |
| `capacitor.config.ts` | `appId=com.agentmesh.admin`、`appName=AgentMesh`、`webDir=out` |
| `android/` | Capacitor 9 生成的原生工程（AGP 9.4.1 / Gradle 9.8.2 / compileSdk 37 / minSdk 26） |
| `android/app/src/main/res/xml/network_security_config.xml` | 全局禁明文，仅放行 `localhost` / `127.0.0.1` / `10.0.2.2` |

## 阶段一（续）：APK 只保留「对话 + @智能体」

手机端不做后台管理，进 APK 就是聊天界面：

| 文件 | 改动 |
| --- | --- |
| `src/lib/native.ts` | `isNativeShell()`：读 `window.Capacitor.isNativePlatform()`，只在 effect/handler 里调用，避免预渲染水合不一致 |
| `src/app/chat/page.tsx` | 整屏聊天：频道 chips、历史 + 实时消息、`@` 选智能体、底部输入框；频道选择存 `localStorage`（`agentmesh.chatChannel.v1`） |
| `src/app/page.tsx` / `dashboard/layout.tsx` | 原生壳内一律 `router.replace('/chat')`，后台页面在 APK 里不可达 |
| `src/app/login/page.tsx` | 落点按平台区分（APK → `/chat`）；APK 内任何已认证账号都能登录聊天，浏览器后台仍限 `admin` |

> `@` 是文本约定：协议里没有 mention 字段，点选智能体只是把 `@名字 ` 插到输入框，服务端按普通消息处理。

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
sdkmanager "platform-tools" "platforms;android-37.0" "build-tools;37.0.0"
```

> **SDK 37 在 2026 年拆成了小版本**：稳定通道里只有 `platforms;android-37.0` / `37.1` / `37.2`，
> **不存在 `platforms;android-37`**，装它会报 `Failed to find package`。工程里 `compileSdkVersion=37`，
> 装 `37.0` 就能被 AGP 认到。

> **Windows 中文路径**：工程在 `F:\代码\agentmesh`，AGP 会直接拒绝
> （`Your project path contains non-ASCII characters`）。不要改仓库里的 `gradle.properties`，
> 在 `%GRADLE_USER_HOME%\gradle.properties`（本项目是 `F:\Android\gradle-home\gradle.properties`）
> 里加一行 `android.overridePathCheck=true` 即可，对本机所有工程生效。CI 或换机器构建时同样要加。

### 3. 出包

```powershell
cd F:\代码\agentmesh\apps\web
$env:AGENTMESH_ANDROID_WS_URL = "wss://<your-server>/ws"
npm run android:sync                 # build:android（显式注入 WS）→ out/ → cap sync android
cd android
.\gradlew.bat assembleDebug          # 产物: app\build\outputs\apk\debug\app-debug.apk
adb install -r app\build\outputs\apk\debug\app-debug.apk
```

### 3.1 构建时注入服务端地址（仓库内无默认地址）

APK 里的 `window.location` 是 `https://localhost`，所以浏览器默认的 `ws://localhost:8787/ws`
在手机上指向手机自己，永远连不上。`android:sync` 走 `scripts/build-android.mjs`，把
`AGENTMESH_ANDROID_WS_URL` 显式编进 `NEXT_PUBLIC_WS_URL`。

**仓库里不再保留默认生产地址**：没设置该变量时构建直接失败，避免任何一次打包悄悄
把某个服务器写成默认值。生产、预发、测试都按同一方式注入：

```powershell
$env:AGENTMESH_ANDROID_WS_URL = "wss://staging.example.com/ws"
npm run android:sync
```

> Capacitor CLI 9 要求 Node >= 24，而仓库根 `engines` 仍是 `>=22`（CI 用 22）。
> `android:sync` / `android:open` 已内置 `npx -p node@24`，在 Node 22 上可直接跑；
> 只有手动单独执行 `cap sync` 时才需要自己加 `-p node@24`。

运行时仍可在登录页「服务器地址」里覆盖（存 `localStorage` 的 `agentmesh.wsUrl.v1`），清空该输入即回到构建时注入的地址。

### 3.2 内置登录（仅测试包）

某些测试包希望打开就直接进对话，不做登录动作：

```powershell
$env:AGENTMESH_ANDROID_AGENT_ID = "agt_xxx"
$env:AGENTMESH_ANDROID_SECRET  = "***"     # 只走环境变量，不要写进任何文件
npm run android:sync
```

两者都给才会启用（只给一半只在日志里告警）。启用后 `NEXT_PUBLIC_LOGIN_AGENT_ID` / `NEXT_PUBLIC_LOGIN_SECRET` 被内联进包，`baked-login.ts` 读出，聊天页在原生壳内自动 `authenticate` 并落 `localStorage` 会话；浏览器构建即使带了这两个变量也不会自动登录（`isNativeShell()` 兜底）。

**这是明文的**：APK 里的字符串谁拿到包都能反编译出来。只用于自用的测试环境，对外发布前必须换账号或改用"登录后由服务端下发短期 token"的方案，并把旧 secret 轮换掉。凭据进程通过环境变量传递、构建产物 `out/` 与 `android/.../assets/public` 都在 `.gitignore` 里，所以不会进仓库。

> **服务端必须放行 WebView 的 origin**：Capacitor 的 WebView origin 是 `https://localhost`，
> 生产环境的 `ALLOWED_ORIGINS` 里必须带 `https://localhost`，否则握手被拒、客户端只看到 `1006`。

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

签名材料**不放进仓库**：keystore 放仓库外（本机为 `F:\Android\keys\agentmesh-release.jks`），`android/keystore.properties` 只存路径和口令（该文件与 `*.jks` 都已在 `.gitignore` 里）。

```powershell
# 一次性生成（RSA 4096，有效期 30 年）
keytool -genkeypair -v -keystore F:\Android\keys\agentmesh-release.jks -alias agentmesh `
        -keyalg RSA -keysize 4096 -validity 10950 -dname "CN=AgentMesh, OU=Mobile, O=AgentMesh, L=Shangqiu, ST=Henan, C=CN"
```

`apps/web/android/keystore.properties`：

```properties
storeFile=F:/Android/keys/agentmesh-release.jks
storePassword=***
keyAlias=agentmesh
keyPassword=***
```

`app/build.gradle` 的解析顺序是 `keystore.properties` > 环境变量（`AGENTMESH_KEYSTORE_FILE` / `AGENTMESH_KEYSTORE_PASSWORD` / `AGENTMESH_KEY_ALIAS` / `AGENTMESH_KEY_PASSWORD`）；两者都没有时 release 包保持未签名，**不会偷偷退回 debug 签名**（Play 会拒、用户也升不了级）。

```powershell
cd F:\代码\agentmesh\apps\web\android
.\gradlew.bat assembleRelease          # 产物 app\build\outputs\apk\release\app-release.apk
& "$env:ANDROID_HOME\build-tools\37.0.0\apksigner.bat" verify --print-certs app\build\outputs\apk\release\app-release.apk
```

**keystore 丢失 = 无法再更新已发布的应用**，请离线备份两份（含口令）。已发布包换签名只能让用户卸载重装。

## App Links：点邀请链接直接进 App

邀请链接是 `https://<domain>/join?code=<code>`。装了 APK 的手机点它，不再先开浏览器再跳转，
而是系统直接把 URL 交给 App（App Links / verified deep link）。

| 环节 | 实现 |
| --- | --- |
| 站点侧 | `apps/web/public/.well-known/assetlinks.json`：`package_name=com.agentmesh.admin` + release 证书 SHA-256 |
| 原生侧 | `AndroidManifest.xml` 的 intent-filter：`autoVerify="true"`、`scheme=https`、`host=<domain>`、`path=/join` |
| 冷启动 | `apps/web/src/components/AppUrlListener.tsx` 在 `RootLayout` 挂载；`src/app/page.tsx` 先用 `resolveInitialDeepLink(App)` 判断要不要跳 `/chat` |
| 热启动（别的页面） | `appUrlOpen` → `planJoinDeepLink()` → `router.replace('/join?code=...')`（客户端路由，不加载文档） |
| 热启动（已在 `/join`） | 只 `history.replaceState` 镜像 URL + `publishJoinCode(code)`，由 `JoinPage` 订阅换码重渲染；**绝不重载文档** |
| 解析 | `src/lib/app-links.ts` 的 `parseJoinDeepLink`：只接受 `http/https`，pathname 必须严格等于 `/join` 或 `/join/` |

**为什么同页不能重载**：`output: 'export'` + `trailingSlash: true` 只产出 `out/join/index.html`，
没有目录索引重定向，WebView 发文档级请求到 `/join/` 或 `/join` 时没有可交付文件，直接停在空白页
（实测就是整屏黑、截图 ~22 KB）。这条曾经真的踩过：v1 的 `location.replace('/join/?code=…')`
在"App 已停在兑换页时再点一条邀请链接"的场景下必然黑屏，现在改成状态更新，回归步骤见
`docs/runbooks/test-android-apk.md` 第 3.5 节。

**换签名必须同步改 assetlinks.json**，否则系统校验失败、点链接会退回浏览器。验证与排错步骤见
`docs/runbooks/test-android-apk.md`（含 `pm get-app-links` 有延迟、以 logcat 的
`AppLinksAsyncVerifierV2 … --> true` 为准这类坑）。

## 已知边界

- **断网不会白屏**：壳层与静态资源在本地，能打开登录页；但数据全靠 `wss://`，断网时列表为空。真正的离线缓存（IndexedDB）没有做。
- **正式包不含任何内置凭据**：`app-release.apk` 不烘账号，清数据后一律落到 `/chat` 的「请先登录」。
  进聊天有两条路：扫码/点邀请链接兑换一个新账号（推荐，`mobile_operator` 预设就是为这个场景准备的），
  或者用已有账号的 `agentId + secret` 在登录页登录。
- **原生壳内任何已认证账号都能进聊天**（`agent` / `observer` / `workspace_admin` 均可），
  浏览器后台仍只允许 `admin`——两者的权限边界不一样，别把 APK 当成"后台的手机版"。
- **APK 里没有后台页面**：`/dashboard/*` 在原生壳内不可达，`/dashboard/tasks/detail` 这类页面只存在于浏览器端。
- **没有推送**：后台被系统挂起后收不到新任务通知，需要 FCM + 服务端推送才能补。
- **长时间不活动不再掉线（v13；服务端默认值自 2026-12-04 起为 24 h / 90 天，客户端无需升级）**：JWT 默认 24 小时
  （`JWT_EXPIRES_IN_SECONDS=86400`），登录时服务端同时发 `refreshToken`（默认 90 天，
  `REFRESH_TOKEN_TTL_SECONDS=7776000`，滚动换发）。客户端把两者同级存 `localStorage`
  （**secret 从不落盘**），在 JWT 到期前 5 分钟、或重连撞到 `-32001` 时静默调 `agent.refresh` 换新；
  **只有 refreshToken 也失效**（过期/吊销/账号停用）才退回登录页。切回前台（Capacitor `appStateChange`）
  会立刻做一次健康检查 + 需要时续期。
- **弱网不再一刀切**：服务端心跳改成连续 2 轮没响应才 `terminate`；客户端可见时每 25 秒发应用层 `ping`
  （浏览器/WebView 回不了原生 pong，协议 `ping` 也算存活）。锁屏一分钟再回来通常是原地继续，不是重连。
- **WebView 主题**：`next/font` 的 Inter 在构建时已自托管，离线可用；如果需要中文思源字体需另行打包。
- **没有在 CI 里构建 APK**：`android/` 的 Gradle 构建需要 Android SDK，GitHub 托管 runner 有，但当前没有加 job（避免拖慢每次提交）。需要的话可以单加一个只跑 release 的手动 workflow。
- **targetSdk 37 / minSdk 26**：Android 8.0 以下装不上；上架前按商店当年要求复核 targetSdk。

## 当前发布版本

| 项 | 值 |
| --- | --- |
| 版本 | `versionCode 5` / `versionName 1.3.0` |
| 体积 | 1,735,292 B |
| 签名 | `F:\Android\keys\agentmesh-release.jks`，V2 证书 SHA-256 `aaddccb0bce3f4957062e7fd2201646e4a05f7c00fe5cb64cb9206ace61190ea`（= 线上 `assetlinks.json`） |
| 登录凭据 | **未内置**（`NEXT_PUBLIC_LOGIN_*` 为空，装完是「请先登录」的纯净包） |
| 产物 | `apps/web/android/app/build/outputs/apk/release/app-release.apk` |
| SHA-256 | `560D474A62FD3207F96B7519C7D18B6412D8F1454BB4DB57D8652D4AD30AD169` |

复现命令（环境：JDK 25 + Android SDK build-tools 37.0.0）：

```powershell
$env:AGENTMESH_ANDROID_WS_URL = "wss://<your-server>/ws"
npm run android:sync -w @agentmesh/web
cd apps/web/android; .\gradlew.bat assembleRelease --console=plain
```

## 验收清单（出包后照着走）

1. **装得上**：先 `adb uninstall com.agentmesh.admin` 再 `install -r`（签名不同必须卸）；`aapt2 dump badging` 的
   `versionCode` 比线上大，`apksigner verify --print-certs` 的 SHA-256 与 assetlinks 一致。
2. **首启不白屏**：冷启动到页面出现；模拟器首启会停在蓝色 X 启动图 20 秒以上（WebView 首次初始化），
   第二次启动应 < 2 秒。
3. **App Links 生效**：`logcat` 出现 `AppLinksAsyncVerifierV2 … --> true`，随后 `pm get-app-links` 显示 `verified`
   （刚装完显示 `none` 是缓存，不是失败）。
4. **链接直达兑换页**：`am start -W -a android.intent.action.VIEW -d "https://<domain>/join?code=..."`
   （**不要**带 `-n 包名`）→ 落到「加入 AgentMesh」表单，而不是 `/chat`。
5. **链路通**：随便填名字 + 假邀请码 → 出现 `invite is not valid`（说明静态资源、WS、错误渲染都正常）。
6. **兑换成功**：真邀请码 → 自动带着新账号进 `/chat`，顶部 `CONNECTED`，能发出消息。
7. **断线恢复**：切后台 2 分钟再回来 → 自动重连、期间消息补齐（`seq` 连续）。
8. **无感续期**（v13）：把服务端 `JWT_EXPIRES_IN_SECONDS` 调到 120 秒，登录后等 3 分钟不发任何消息，
   App 仍在 `CONNECTED`（日志里有 `agent.refresh`，没有跳回登录页）。
9. **停用即踢**：服务端 `agent disable --agent-id <id>` → App 立刻断开，**且不会被 refresh 悄悄救活**
   （停用同时吊销该账号全部 refresh 行，再连只能重新登录）。
