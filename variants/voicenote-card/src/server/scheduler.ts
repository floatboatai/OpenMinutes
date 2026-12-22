// ABOUTME: 双通道优先级任务调度器（普通串行通道 + 插队快车道），支持队首置顶与 Wi-Fi 同步离线保护。

import type { PrioritizeAction } from '../contracts/app';

export interface QueueMeta {
  queuePosition: number | null;
  queueTotal: number;
  isPrioritized: boolean;
}

export interface PipelineScheduler {
  enqueue(id: number, options?: { defer?: boolean }): void;
  prioritize(id: number): Exclude<PrioritizeAction, 'already_done'>;
  remove(id: number): void;
  setWifiOfflineGuard(active: boolean): void;
  resume(): void;
  getQueueMeta(id: number): QueueMeta;
  getSnapshot(): {
    activeNormalId: number | null;
    activeExpressId: number | null;
    priorityQueue: number[];
    normalQueue: number[];
    wifiOfflineGuard: boolean;
  };
}

/**
 * 双通道优先级调度器：
 * - 普通后台同步/上传走单并发串行通道（normal），避免打满上游接口；
 * - 用户手动点击「插队」时，若插队快车道（express）空闲则 0 等待立即并行启动（最大并发 2，不浪费已在转写的进度）；
 * - 若两条通道均在运行，则置顶到优先队列队首（priorityQueue[0]），任一通道空闲后第一时间接手；
 * - 卡片 Wi-Fi 热点同步期间自动启用离线保护，待恢复外网后按优先队列顺序启动。
 */
export function createPipelineScheduler(handlers: {
  runTask: (id: number) => Promise<void>;
  onStartSync?: (id: number, prioritized: boolean) => void;
}): PipelineScheduler {
  const normalQueue: number[] = [];
  const priorityQueue: number[] = [];
  let activeNormalId: number | null = null;
  let activeExpressId: number | null = null;
  const prioritizedActiveIds = new Set<number>();
  let processingNormal = false;
  let processingExpress = false;
  let wifiOfflineGuard = false;

  function removeFromArray(arr: number[], id: number): void {
    const idx = arr.indexOf(id);
    if (idx >= 0) arr.splice(idx, 1);
  }

  function dequeueNext(includeNormal: boolean): { id: number; prioritized: boolean } | null {
    if (priorityQueue.length > 0) {
      const id = priorityQueue.shift();
      if (id !== undefined) return { id, prioritized: true };
    }
    if (includeNormal && normalQueue.length > 0) {
      const id = normalQueue.shift();
      if (id !== undefined) return { id, prioritized: false };
    }
    return null;
  }

  async function drainNormal(): Promise<void> {
    if (processingNormal || wifiOfflineGuard) return;
    processingNormal = true;
    try {
      while (!wifiOfflineGuard) {
        const next = dequeueNext(true);
        if (!next) break;
        if (next.id === activeExpressId) continue;
        activeNormalId = next.id;
        if (next.prioritized) {
          prioritizedActiveIds.add(next.id);
        }
        handlers.onStartSync?.(next.id, next.prioritized);
        try {
          await handlers.runTask(next.id);
        } finally {
          activeNormalId = null;
          prioritizedActiveIds.delete(next.id);
        }
      }
    } finally {
      processingNormal = false;
      if (!wifiOfflineGuard && (priorityQueue.length > 0 || normalQueue.length > 0)) {
        void drainNormal();
      }
    }
  }

  async function drainExpress(): Promise<void> {
    if (processingExpress || wifiOfflineGuard) return;
    processingExpress = true;
    try {
      while (!wifiOfflineGuard) {
        const next = dequeueNext(false);
        if (!next) break;
        if (next.id === activeNormalId) continue;
        activeExpressId = next.id;
        prioritizedActiveIds.add(next.id);
        handlers.onStartSync?.(next.id, true);
        try {
          await handlers.runTask(next.id);
        } finally {
          activeExpressId = null;
          prioritizedActiveIds.delete(next.id);
        }
      }
    } finally {
      processingExpress = false;
      if (!wifiOfflineGuard && priorityQueue.length > 0) {
        void drainExpress();
      }
    }
  }

  function resume(): void {
    if (wifiOfflineGuard) return;
    if (!processingNormal && (priorityQueue.length > 0 || normalQueue.length > 0)) {
      void drainNormal();
    }
    if (!processingExpress && priorityQueue.length > 0) {
      void drainExpress();
    }
  }

  return {
    enqueue(id: number, options?: { defer?: boolean }): void {
      if (id === activeNormalId || id === activeExpressId) return;
      if (priorityQueue.includes(id) || normalQueue.includes(id)) {
        if (!options?.defer) resume();
        return;
      }
      normalQueue.push(id);
      if (!options?.defer && !wifiOfflineGuard) {
        void drainNormal();
      }
    },

    prioritize(id: number): Exclude<PrioritizeAction, 'already_done'> {
      if (id === activeNormalId || id === activeExpressId) {
        prioritizedActiveIds.add(id);
        return 'already_running';
      }
      removeFromArray(normalQueue, id);
      removeFromArray(priorityQueue, id);
      priorityQueue.unshift(id);

      if (wifiOfflineGuard) {
        return 'deferred_wifi';
      }
      if (!processingNormal) {
        void drainNormal();
      } else if (!processingExpress) {
        void drainExpress();
      }
      if (activeNormalId === id || activeExpressId === id) {
        return 'started_immediately';
      }
      return 'queued_front';
    },

    remove(id: number): void {
      removeFromArray(normalQueue, id);
      removeFromArray(priorityQueue, id);
    },

    setWifiOfflineGuard(active: boolean): void {
      wifiOfflineGuard = active;
      if (!active) {
        resume();
      }
    },

    resume,

    getQueueMeta(id: number): QueueMeta {
      const waitingQueue = [...priorityQueue, ...normalQueue];
      const idx = waitingQueue.indexOf(id);
      return {
        queuePosition: idx >= 0 ? idx + 1 : null,
        queueTotal: waitingQueue.length,
        isPrioritized: priorityQueue.includes(id) || prioritizedActiveIds.has(id),
      };
    },

    getSnapshot() {
      return {
        activeNormalId,
        activeExpressId,
        priorityQueue: [...priorityQueue],
        normalQueue: [...normalQueue],
        wifiOfflineGuard,
      };
    },
  };
}
