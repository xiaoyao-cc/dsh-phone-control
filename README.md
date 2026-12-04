# dsh-phone-control

把 DeepSeek Harness 搬到手机上：一个 16 KB 的 Android 壳 + 一个本地反向代理，手机上直接聊，拍照/选图直接进输入框。

> 不用改 DSH 官方代码，不重启 Electron，不碰任何配置。反代在中间做三件事：接管会话、注入样式、把手机拍的照片塞进 composer。

## 它长什么样

| 会话 | 会话列表 | 发图 |
|---|---|---|
| ![会话](docs/screenshots/home.png) | ![列表](docs/screenshots/sidebar.png) | ![发图](docs/screenshots/attach.png) |

## 架构

```
手机 App（WebView，无地址栏）
        │  http://<LAN_IP>:8080
        ▼
dsh-mobile-server.mjs         ← 反代：自签会话 cookie + 注入 CSS/JS
        │  http://127.0.0.1:58530
        ▼
桌面版 DSH 的 Host（Electron 正在用的那个）
```

关键点：

- 桌面版 DSH 启动时会生成一个 `launch token`，**只存在进程内存里，不落盘**，外部拿不到。
- 所以反代换了一条路：从 `~/.dsh/.credentials.yaml` 取 `client-connection/browser-session` 的签名密钥，自己签一个 `authority=127.0.0.1:58530` 的 cookie，再把 `Host` / `Origin` 统一改写成回环地址，后端的 loopback 围栏自然放行。
- 好处：不用重启 Electron，用的还是持久密钥，桌面版重启后 cookie 依然有效。
- 手机和电脑是**同一个 host 的两个窗口**，同一条会话不会出现"两边抢"的问题。

## App 做了什么

就是个全屏 WebView，界面改造全部在反代注入层完成（改样式不用重装 App）：

| 改造 | 做法 |
|---|---|
| 顶栏 | 原生 header 整条隐藏，自建 `☰ + 会话标题`（仿 DeepSeek 官方手机版） |
| 会话列表 | 顶栏 ☰ 调原生侧边栏开关；侧边栏展开时顶栏自动收起 |
| 消息区 | 满宽 |
| 输入框 | 缩到 80%（`[class*="_composerSeat"]` 左右各 10%） |
| 左侧 `+` | 换成 📷，点击直接开系统照片选择器（拍照 / 图集），选中即变附件 |
| 整页滚动 | 锁定，只有消息区滚 |

App 原生侧只提供两样东西：系统文件选择器的 `ClipData` 解析（照片选择器用 `ClipData` 返回，只读 `data.getData()` 会拿到 `null`，表现为"点了添加没反应"）和 `window.DSHMobile` 的 JS 桥（语音/Toast）。

## 快速开始

1. 电脑上跑反代（需要 Node 18+）：

   ```powershell
   node proxy/dsh-mobile-server.mjs
   ```

   它会自动发现桌面版 DSH 的端口，打印手机访问地址。

2. 手机装 `docs/DSH-Mobile.apk`，或直接用浏览器打开同一地址。

3. 手机和电脑连同一个 WiFi。

启动脚本：`scripts/start.bat`（Windows，双击即用）。

## 自己构建

### 反代

无依赖，直接跑：

```bash
node proxy/dsh-mobile-server.mjs
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `DSH_MOBILE_PORT` | 8080 | 对外端口 |
| `DSH_MOBILE_MODE` | attach | `attach` 接管桌面 host；`spawn` 自起一个独立实例 |
| `DSH_DESKTOP_PORT` | 自动发现 | attach 模式下的桌面端口 |
| `DSH_MOBILE_HOST` | 自动探测 | 对外 IP |
| `DSH_MOBILE_LOG` | 1 | 设 0 关闭逐请求日志 |

### APK

不需要 Gradle，用 SDK 自带的 `aapt2` + `d8` + `apksigner` 手工打包：

```powershell
.\scripts\build-apk.ps1 -SdkRoot "C:\path\to\Android\Sdk"
```

前置：JDK 17+、`platforms;android-35`、`build-tools;35.0.0`。

## 已知限制

- **直接调相机被 ROM 拦**：Android 14+ / ColorOS 对第三方 App 启动相机 Activity 有 `checkStartAnyActivityPermission` 校验，且 OPPO 相机不接受未授权的 `MediaStore` URI。当前退到系统照片选择器（左上角就有「拍照」入口），功能等价，多一步。要真正一步直达需要手写 `FileProvider` 或内嵌 CameraX。
- **语音**：本机 ColorOS 没有 `RECOGNIZE_SPEECH` handler，`🎤` 会退化成聚焦输入框，用键盘自带的语音键。
- **8080 等于已登录**：谁在局域网里能访问这个端口，谁就能全权驱动这台电脑。别在公共网络开。
- 桌面版 DSH **必须开着**，它是唯一后端。

## 协议说明

本项目通过官方 Web 接口与本机 DSH 通信，不修改其代码；只在你自己的机器、自己的账号范围内使用。请勿把它暴露到公网。

## License

MIT
