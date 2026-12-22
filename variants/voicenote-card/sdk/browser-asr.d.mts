import type { WorkbenchPage } from './browser.mjs';
import type { HostClient } from './host-contracts.mjs';
export declare function createWorkbenchAsrClient(page: Pick<WorkbenchPage, 'fetch'>, options?: {
    basePath?: string;
}): HostClient['asr'];
