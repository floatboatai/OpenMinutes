// ABOUTME: 声记 · 录音卡工作台服务端入口：挂载路由、接管残留下载、恢复中断任务并启动后台自动同步。

import { createWorkbenchServer } from '../../sdk/runtime.mjs';
import { recoverInterruptedRecordings } from './db';
import { enqueueRecording, recoverIncomingFiles, startAutoSyncScheduler } from './pipeline';
import { registerRoutes } from './routes';

const app = await createWorkbenchServer(import.meta.url);
registerRoutes(app);

await recoverIncomingFiles(app);

const interruptedIds = recoverInterruptedRecordings(app.database);
for (const id of interruptedIds) {
  enqueueRecording(app, id);
}

startAutoSyncScheduler(app);
await app.listen();
