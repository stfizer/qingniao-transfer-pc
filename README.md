# 青鸟快传 · 电脑端（QingniaoTransfer PC）

同一 Wi-Fi 下手机与电脑极速互传文件 —— Windows 电脑端，基于 Electron。

- 手机端仓库：[qingniao-transfer-android](https://github.com/stfizer/qingniao-transfer-android)
- 两端使用同一套协议与图标：青绿色圆角方块 + 白色纸飞机

## 功能特性

- **同一局域网直连**：只接受私有 / 回环地址（`10.x`、`172.16–31.x`、`192.168.x`、`127.x`、`169.254.x`），不经过外网服务器。
- **双向主动连接**：任意一端可在「附近设备」里选择对方发起连接，被连接端弹出「连接请求」，接受后建立直连；45 秒未处理自动失效。
- **自动发现 + 手动连接**：UDP 广播自动发现同网设备；搜不到时可输入对方界面显示的 IP 手动连接。
- **多选待传输列表**：一次多选多个文件进入待传输列表，支持单个删除、勾选删除、全选 / 取消全选、清空列表。
- **发送前确认**：点「开始传输」先弹出确认框（对方名称、文件数量、总大小及前 5 个文件名），确认后才真正发送。
- **无速度上限**：应用层不设限速，速度取决于 Wi-Fi 带宽；实测本机回环约 528 MB/s。
- **实时进度**：百分比、实时速度、已传输 / 总量、用时、当前文件；支持取消传输，取消或断线自动清理未写完的半成品。
- **同名不覆盖**：接收端自动重命名为 `文件名 (1).后缀`、`文件名 (2).后缀`……
- **首次运行选择保存位置**：默认系统「下载」文件夹下的「青鸟快传」，也可自选任意文件夹。
- **无边框自绘标题栏**：最小化 / 最大化 / 关闭按钮，最小化后仍可继续传输。

## 传输协议

| 项目 | 说明 |
| --- | --- |
| 设备发现 | UDP 广播，端口 `45789` |
| 文件传输 | 原生 TCP 长连接，端口 `45790` |
| 握手 | `hello` → `accept` / `reject` / `busy` / `error`，`APP_ID=qingniao`、协议版本 `1` |
| 帧格式 | 一行 JSON 控制帧（`\n` 结尾，含 `type`、`bytes`）+ 可选二进制负载；单块 256 KB，最大帧 4 MB |
| 会话帧 | `ping` / `pong` / `bye`、`batch_start`、`file_start`、`file_chunk`、`file_end`、`file_cancel`、`batch_cancel`、`batch_end`、`file_ack` |
| 心跳与超时 | 心跳 8 秒；25 秒无数据判定断线（含 0.6 秒宽限期）；连接请求 45 秒超时；ACK 30 秒超时 |
| 可靠性 | 每帧带序号与偏移，逐文件 ACK 后才算成功；控制帧与数据帧同一 TCP 连接严格保序；写队列带背压 |

## 开发与运行

环境：Windows 10/11 x64，Node.js 18+（推荐 20/22）。

```bash
npm install
npm start
```

## 打包（便携版 exe）

```bash
npm run dist
```

产物输出到 `dist/QingniaoTransfer-1.0.0-portable.exe`（便携版，双击即用，无需安装）。

> 说明：`package.json` 的 `build.electronDist` 指向 `node_modules/electron/dist`，使用已安装的 Electron 离线打包，避免构建时再去 GitHub 下载 Electron。首次打包前请确保已执行过 `npm install`。

## 目录结构

```
pc/
├─ package.json              # 依赖与 electron-builder 打包配置
├─ build/                    # 打包用图标（icon.ico / icon.png）
└─ src/
   ├─ main/
   │  ├─ main.js             # 主进程：窗口、IPC、保存位置、文件收发调度
   │  ├─ preload.js          # contextBridge 安全桥
   │  ├─ config.js           # 端口、超时等常量
   │  ├─ handshake.js        # 握手帧读写
   │  └─ core/
   │     ├─ protocol.js      # 协议常量与工具
   │     ├─ discovery.js     # UDP 广播发现
   │     ├─ frame-socket.js  # JSON 头 + 二进制负载分帧
   │     ├─ transfer.js      # 传输会话状态机（发送/接收/看门狗）
   │     └─ storage.js       # 接收文件保存（同名不覆盖）
   └─ renderer/
      ├─ index.html          # 界面结构
      ├─ styles.css          # 青绿色主题样式
      ├─ app.js              # 界面交互逻辑
      └─ assets/icon.png     # 应用图标
```

## 常见问题

- **Windows 提示「已保护你的电脑」(SmartScreen)**：未购买商业代码签名证书，点「更多信息 → 仍要运行」即可。
- **Windows 防火墙弹窗**：勾选「专用网络」并允许访问；否则手机无法主动连上电脑。误点取消可到「Windows 安全中心 → 防火墙和网络保护 → 允许应用通过防火墙」放行。
- **搜不到对方**：确认两端打开软件、连接同一 Wi-Fi（非访客网络）、路由器未开启 AP 隔离、关闭 VPN / 代理；仍不行用「手动连接」输入对方 IP。

## 许可

MIT
