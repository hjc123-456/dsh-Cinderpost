# Session shred

在每个会话行添加"彻底删除"操作，并在授权等待与任务完成时弹出 Windows 系统通知。

## 彻底删除

点击会话行悬停出现的垃圾桶按钮后弹出确认对话框。确认后立即且不可逆地销毁：

- Workspace registry 中该会话的登记行（含归档/置顶标记）
- 活跃会话与 Agent（若正在运行则先停止）
- 存储的会话日志目录（全部格式 generation + 锁文件）：`~/.dsh/sessions/<normalized-cwd>/<sessionId>/`
- 会话投影缓存 checkpoint：`~/.dsh/storages/session_projcache/sessions/<sessionId>.json`
- 可选：整个会话工作目录（含其中全部产物），默认勾选

该操作不向 memory 写入任何记录，也不会在会话日志中留下"已删除"痕迹。

## 系统通知

需要用户授权的操作（approval prompt）与一轮任务完成（running → idle）时，各弹出一条 Windows 系统通知。点击通知会把 DSH 桌面窗口切到前台（Host 侧 Win32 强制置前，renderer 的 focus 无法提升 Electron 窗口）。同一轮任务只弹一条完成通知：Host 侧按会话去重、Client 侧按 seq 去重，避免轮询时序造成重复弹窗。

## 限制

- 会话附件存储为内容寻址共享存储，不随会话删除（删除日志已销毁其可重建记录）。
- 通知通过 1.5s 轮询 Host 路由获取，延迟约 1–2 秒。
