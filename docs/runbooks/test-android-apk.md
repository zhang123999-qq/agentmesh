# 新版 APK 怎么测（可复制命令 + 判读标准）

> 目标：拿到一个新打出来的 `app-release.apk`，在不靠"应该能跑"的前提下，用 15 分钟把
> 「装得上 / 链接认得 / 深链落对页 / 兑换通 / 聊天通 / 停用即踢」全部验一遍。
> 本文所有命令都在 Windows + PowerShell 7 下实测过，`$adb` 指 `F:\Android\sdk\platform-tools\adb.exe`。

## 0. 三条前置（不满足后面全是假失败）

1. **签名必须和 `assetlinks.json` 一致**。换了 keystore 就得先改线上
   `/.well-known/assetlinks.json`，否则 App Links 永远验证不过。
2. **必须先卸载旧包**再装新包（签名不同时 `install -r` 会报 `INSTALL_FAILED_UPDATE_INCOMPATIBLE`）：
   ```powershell
   & $adb -s emulator-5554 uninstall com.agentmesh.admin
   & $adb -s emulator-5554 install -r F:\代码\agentmesh\apps\web\android\app\build\outputs\apk\release\app-release.apk
   ```
3. **冷启动第一把一定慢**（模拟器首次要起 WebView 进程）。模拟器上实测 `Displayed … +26s`，
   停在蓝色 X 启动图 20 秒以上是正常的；不要在这个阶段判"白屏 bug"，先看第 5 节的日志判据。

## 1. 先确认包本身是什么

```powershell
& "$env:ANDROID_HOME\build-tools\37.0.0\aapt2.exe" dump badging app-release.apk |
  Select-String "package:|launchable-activity|sdkVersion|targetSdkVersion"
& "$env:ANDROID_HOME\build-tools\37.0.0\apksigner.bat" verify --print-certs app-release.apk
```

判读：

- `versionCode` 必须比线上大（当前发布的是 1.1 / 2）。
- 证书 SHA-256 必须等于 `assets/public/.well-known/assetlinks.json` 里的值。
- 想确认是不是"烘了账号的测试包"：`Select-String` 搜 `agt_[0-9a-f]{8}-`，纯净包应当零命中。

## 2. App Links 验证：看日志，不要看 `pm get-app-links`

```powershell
& $adb -s emulator-5554 shell pm get-app-links com.agentmesh.admin
```

**这个命令有延迟**，刚装完常显示 `none`，而系统其实已经验过。以 logcat 为准：

```powershell
& $adb -s emulator-5554 logcat -d | Select-String "AppLinksAsyncVerifierV2|AppLinksHostsVerifierV2"
```

期望看到（今天实测原文）：

```
AppLinksAsyncVerifierV2: Verification result: checking for a statement with source
  https://agentmesh.hujlekjdsa.eu.org, relation delegate_permission/common.handle_all_urls,
  and target com.agentmesh.admin --> true.
AppLinksHostsVerifierV2: Verification com.agentmesh.admin complete.
  Successful hosts: agentmesh.hujlekjdsa.eu.org. Failed hosts: . Error hosts: .
```

等 30–60 秒后再查 `pm get-app-links`，就会变成：

```
Domain verification state:
  agentmesh.hujlekjdsa.eu.org: verified
```

要强制重验（改了 assetlinks 之后）：

```powershell
& $adb -s emulator-5554 shell pm verify-app-links --re-verify com.agentmesh.admin
```

## 3. 深链落页：必须用**不带包名**的隐式 Intent

带 `-n com.agentmesh.admin/.MainActivity` 只是"用参数启动这个 App"，绕过了 App Links 判定，
测不出真实效果。真判据是隐式 Intent 能不能被系统解析到这个 App：

```powershell
& $adb -s emulator-5554 shell am force-stop com.agentmesh.admin
& $adb -s emulator-5554 shell am start -W -a android.intent.action.VIEW `
    -d "https://agentmesh.hujlekjdsa.eu.org/join?code=SMOKETEST123"
```

今天实测输出（说明 App Links 真的生效了，冷启 0.97s）：

```
Status: ok
LaunchState: COLD
Activity: com.agentmesh.admin/.MainActivity
TotalTime: 969
```

落页判据：**不能跳到 `/chat`**，必须直接渲染「加入 AgentMesh」兑换表单（`AppUrlListener` +
`resolveInitialDeepLink` 的作用）。如果落到了聊天页/登录页，说明深链没被 `parseJoinDeepLink`
接受，或 `isDeepLinkClaimed()` 被提前消费。

## 4. 端到端兑换：先测失败路径，再测成功路径

**失败路径**（不需要任何凭据，随时可测）：随便填个名字点「兑换并登录」，应当先出现
`兑换中…`，2–4 秒后红字 `invite is not valid`。

这一步同时验证了三件事：静态资源完整、WS 真的连到了线上、错误能渲染出来。**这一步过了，
说明 APK 到服务端的链路是通的**。

**成功路径**（需要一枚真实邀请码，一次性、点完即废）：

```powershell
# 在服务端机器上，用 admin 凭据生成
node apps/cli/dist/bin.js invite create --channel <channel-id> --name "小张的手机" `
  --url wss://agentmesh.hujlekjdsa.eu.org/ws --config admin.json
# 输出里的链接直接丢给手机点，或在模拟器里
& $adb -s emulator-5554 shell am start -a android.intent.action.VIEW -d "<邀请链接>"
```

成功判据：表单消失 → 自动带着新账号的 token 进入 `/chat` → 顶部显示 `CONNECTED` →
能发出消息。**注意：邀请码是一次性的，第一次点错名字也会被消耗**，所以正式验收前先用失败
路径把链路跑通，最后一步才用真码。

## 5. 卡住了怎么定位

```powershell
# JS 侧（release 包默认关掉 console 转发，看不到是正常的；debug 包才有）
& $adb -s emulator-5554 logcat -d | Select-String "Console:|Capacitor|chromium.*ERROR"
# 进程/首帧
& $adb -s emulator-5554 logcat -d | Select-String "Displayed com.agentmesh.admin|Starting BridgeActivity|FATAL"
```

判读表：

| 现象 | 大概率原因 | 下一步 |
| --- | --- | --- |
| 蓝 X 启动图 > 25s（模拟器） | WebView 首次初始化 | 再等；第二次启动应 < 2s |
| 启动图消失后黑屏 5–10s | 静态资源在解压/首帧渲染 | 再等；持续 > 20s 才是问题 |
| 一直白屏、日志里 `net::ERR_FILE_NOT_FOUND` | `out/` 没重新导出或 `android:sync` 漏跑 | 重跑 `npm run android:sync` 再打包 |
| 兑换一直转圈不报错 | WS 连不上（域名/证书/ALLOWED_ORIGINS） | 用 `wscat -c wss://...` 从电脑先验 |
| 点链接进浏览器而不是 App | 签名不匹配或 assetlinks 未生效 | 回到第 2 节看 `--> true` |

## 6. 真机上的额外注意

- 真机首次点链接时系统要联网拉 `assetlinks.json`；如果站点前面挂了 Cloudflare 的
  人机校验（5 秒盾），验证会失败且只在系统日志里露一行 `Error hosts: …`。
- 线上 `assetlinks.json` 目前**没有返回 `Cache-Control`**（只有 `nosniff`），换签名重打包后
  手机上可能读到旧缓存。换签名时务必同时改文件名外的内容并强制重验，或让用户清 App 数据。
- 分发给别人测试前，先确认邀请码对应的角色不是 `workspace_admin`（后台已去掉这个选项）。

## 7. 一次完整的验收顺序（照抄即可）

1. 卸载旧包 → 装新包 → `pm get-app-links` 记初始状态。
2. 等 30s，logcat 找 `--> true`，再查一次 `pm get-app-links` 应为 `verified`。
3. 隐式 Intent 开门 → 必须落兑换页（不是 `/chat`）。
4. 假码兑换 → 出现 `invite is not valid`（链路通）。
5. 真码兑换 → 自动登录进聊天 → 发一条消息 → 服务端能收到。
6. 后台 2 分钟再回前台 → 自动重连、消息补齐（`seq` 连续）。
7. 在后台把这个 agent 停用 → App 应当立刻断开并提示，而不是继续假装在线。