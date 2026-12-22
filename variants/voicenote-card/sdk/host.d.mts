import type { HostClient, HostConnection } from './host-contracts.mjs';
export type * from './host-contracts.mjs';
export { WorkbenchHostError } from './host-error.mjs';
type TrackTask = <T>(operation: () => Promise<T>, kind?: string) => Promise<T>;
export declare function createHostClient(connection: HostConnection | null | (() => HostConnection | null | undefined), track?: TrackTask): HostClient;
