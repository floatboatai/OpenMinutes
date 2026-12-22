import type { HostClient } from './host-contracts.mjs';
type AsrClient = HostClient['asr'];
export declare function createResumableAsrClient(transport: AsrClient): AsrClient;
export {};
