# Session Shred（会话彻底删除）

一个 DeepSeek Harness（DSH）本地插件 bundle（`@local/session-shred`）。

## 功能

- 每个会话行的悬停操作区新增一个「删除」按钮（垃圾桶图标，样式对齐 DSH 原生行内按钮）。
- 点击弹出不可逆确认对话框；确认后**立即、不可逆**地销毁该会话的全部数据：
  - Workspace 注册表中的会话行（含归档 / 置顶标记）
  - 活跃会话与 Agent（运行中则先停止）
  - 会话日志目录（全部 generation + 锁文件）：`~/.dsh/sessions/<normalized-cwd>/<sessionId>/`
  - 会话投影缓存 checkpoint：`~/.dsh/storages/session_projcache/sessions/<sessionId>.json`
  - 可选：整个会话工作目录（含全部产物），默认勾选
- **不向 memory 写入任何记录**，日志里也不留「已删除」痕迹。
- 需要用户授权 / 一轮任务完成时，弹出 Windows 系统通知；**点击通知把 DSH 窗口切到前台**（Host 侧 Win32 强制置前）。同一轮任务只弹一条完成通知（Host 按会话去重 + Client 按 seq 去重）。

## 目录结构

```
shred-plugin/
├── index.js            # Host half：Web 路由、授权/完成监听、删除执行、Win32 置前
├── client.js           # Client half：行内按钮、确认弹窗、系统通知轮询
├── cordis.patch.yml    # bundle 插件注册
├── package.json        # bundle 清单（dsh.bundle.patch / dsh.client）
├── icon.svg            # 插件图标
├── locale/
│   ├── en.json
│   └── zh.json
├── docs/DETAIL.md      # 详细说明
└── README.md
```

## 安装 / 迁移到新电脑

本插件通过 DSH 的 `plugin_manager install_bundle` 以 **link 方式**安装（profile 里的 `dependencies` 指向本目录的绝对路径）。换电脑后路径会变，所以**不能直接拷贝 profile**，要重新装一次：

1. 新电脑装好 DSH，克隆本仓库到任意目录，例如：

   ```powershell
   git clone <你的仓库地址> "$env:USERPROFILE\session-shred"
   ```

2. 在新电脑的 DSH 会话里对我说：

   > 安装插件 bundle：`C:\Users\<你>\session-shred`

   我会调用 `plugin_manager install_bundle`，target 传这个**绝对路径**。

3. **重启 DSH**（Host `index.js` 的改动必须重启才生效；Client 改动刷新页面即可）。

4. 在设置 → 插件里确认「会话彻底删除」已启用；把鼠标移到任意会话行上，应看到垃圾桶「删除」按钮。

## 从旧电脑迁移（完整步骤）

1. 旧电脑：`git push` 把本仓库推到 GitHub。
2. 新电脑：`git clone` 到任意目录。
3. 新电脑：按上面「安装 / 迁移到新电脑」重新 `install_bundle` + 重启。
4. （可选）旧电脑确认无误后，在设置里卸载旧插件、删除旧目录。

## 说明

- 仅适用于 Windows（Win32 强制置前 + Windows 系统通知）；其余平台删除功能可用，通知置前会降级。
- 会话附件是内容寻址共享存储，不随会话删除（删除日志已销毁其可重建记录）。
- 通知经 1.5s 轮询 Host 路由获取，延迟约 1–2 秒。
