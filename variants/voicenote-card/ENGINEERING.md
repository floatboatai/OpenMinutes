# 工程文档：声记 · 录音卡工作台

## 架构与模块职责

- `src/contracts/app.ts`：前后端共享 DTO、录音状态枚举与运行时输入校验函数。
- `src/server/db.ts`：SQLite 数据访问层（`devices`、`recordings`、`settings`），实现设备签名（`dedupe_key`）与内容哈希（`content_sha256`）双层去重查询，及服务重启后的中断任务恢复。
- `src/server/ble-bridge.ts`：BLE 硬件桥接层。通过 `~/.floatboat/recorder-ble-venv` 隔离环境调用 `bleak` + `memotalk-sdk`，支持一键通过 Floatboat 内置 `uv` 自动配置环境；封装扫描附近卡片、带 `0x9B` 按键确认握手的配对（自动兼容现行 1.0.9 固件）及单连接增量拉取（通过 NDJSON 实时上报下载进度，跳过已入库文件）。
- `src/server/scheduler.ts`：双通道优先级任务调度器（普通串行通道 + 用户插队快车道，最大并发 2，含 Wi-Fi 热点同步离线保护与实时排位计算）。
- `src/server/pipeline.ts`：后台流水线与自动同步调度器。音频转写直接调用 Host `app.host.audio.probe` 与 `app.host.audio.transcribeFile`（零本机 ffmpeg 依赖，默认启用发言人识别），随后将带 `[MM:SS]` 时间戳的分段转写交给 Host `app.host.llm.generateObject`（含 `generateText` 回退）生成标题、核心摘要、关键要点、待办、标签，并自动识别「与他人打招呼」场景提取逐人表格结构（含对象、对方公司及身份、可定位时间点、打招呼内容与备注）；支持 `prioritizeRecording` 立即插队并行执行或置顶队首。
- `src/server/routes.ts`：HTTP API 路由（`/api/bootstrap`、`/api/recordings/*` 含 `POST /api/recordings/:id/prioritize` 插队接口、`/api/ble/*`、`/api/settings`）与支持 HTTP `Range` 的音频流接口。
- `src/server/index.ts`：服务端装配、中断任务恢复与后台自动同步生命周期管理。
- `src/ui/`：极简双栏 React UI（`App.tsx`、`PairingModal.tsx`、`RecordingDetailView.tsx`、`SettingsDrawer.tsx`、`api.ts`、`format.ts`、`style.css`）。

`StudioSync.tsx` 显示设备和传输详情，`frames.css` 定义分镜 09–15 的单卡布局。面板选择、回听入口、队列/双栏切换属于本地组件状态，回听沿用同一个 audio 元素。展示层不添加数据库字段或识别请求。

## 持久化与外部副作用

V3 视觉更新只涉及 UI 与演示数据。Stage 样式在原始结构样式之后加载。`RecordingWave.tsx` 使用当前录音的时间分段与本地音频峰值，按体积和时长限制额外解码，失败回落到时间轨。列表折叠、阅读定位与选中高亮均是视图状态。沿用原有 API、同步调度、导出、数据库、音频资源、配对和持久化约定。

- SQLite 正式库由 Host 管理，迁移脚本位于 `migrations/0001_initial.sql` ~ `migrations/0004_greeting_summary.sql`（含 `is_greeting_scene` 与 `greeting_entries_json` 字段）。
- 拉取或导入的原始音频存储于 Host `audio` 目录资源（按 `yyyy-MM/` 分目录），删除录音时先移入 `_trash/` 再删库记录。
- 外部副作用包括：BLE 设备连接/读取与音频拉取、Host 音频转写与 LLM 总结计费调用、按用户点击触发的隔离 Python BLE 环境准备。

## 验证方法

1. `check_workbench_project` 完成严格 TypeScript 检查与受管构建。
2. `workbench_runtime open` 启动正式服务，检查 `status`/`logs`。
3. 浏览器打开 `browserUrl`，实测首屏加载、本地音频上传去重、模拟/真实蓝牙配对引导交互、详情页播放与编辑、刷新持久化，并在 1280px / 768px / 360px 视口与浅/深主题下审阅截图。
4. 同步维护并通过 `workbench.preview.json` 封面演示数据校验。

## 1.2.2 录音库一致性

- `recordings.source` 的 `synthetic` 值仅用于独立的合成录音。设备清单忽略此来源；首次启动不插入任何演示数据。个人库有记录时优先展示个人录音，仅有合成内容时默认展示「示例录音」。`?library=demo` 与 `?library=personal` 分别指定来源。示例沿用音频资源和分段回听，设备字段留空，不用导入接口触发二次识别。封面与示例文案保持一致，生成的语音与用户数据不放入源码。
- `App.tsx` 在前台恢复、用户刷新及可见空闲时重新读取列表，校验请求顺序、选中项与更新时间。列表查询不返回完整转写。音轨与波形使用相同版本地址，音频路由交由文件流管理句柄、禁止缓存旧音频。
- 验证来源切换、前后台刷新、查询与重试、时间点回听、Range 请求、原始文件匹配；不在测试中触发真实硬件同步或重跑转写。

## 1.2.3 同步重连

- `ble-reconnect.ts` 与 `ble-bridge.ts` 在同一次进程中查找并传递 BLEDevice，不再依赖字符串地址触发隐式扫描。先核对系统已连接的原地址，再分两次扫描（5、8 秒）。原地址或精确的广播序列号可重连；同名同服务的唯一候选需人工确认，其他情况不猜测。下载、鉴权、热点切换不自动重试。
- `pipeline.ts` 仅在内存中保存两分钟的单次候选与原配对、同步方式。`/api/ble/sync` 接收确认 ID 而非客户端指定地址，后台不确认。连接后复核卡内序列号和可用硬件地址；硬件保护卡须取得肯定鉴权结果。沿用原有已下载事件与成功结果更新设备地址，不重新绑定，不改去重键与数据库结构。
- `node --test tests/*.test.ts` 覆盖离线蓝牙发现、重试、验证、误连阻断及已知文件去重；使用模拟外设，禁止以真实录音传输作为自动化测试。
