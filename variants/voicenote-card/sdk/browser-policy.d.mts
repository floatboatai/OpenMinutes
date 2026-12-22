export interface WorkbenchBrowserPolicy {
    connectOrigins?: string[];
    blobWorkers?: boolean;
    crossOriginIsolated?: boolean;
}
export declare function readWorkbenchBrowserPolicy(value: unknown): Required<WorkbenchBrowserPolicy>;
export declare function workbenchBrowserHeaders(policy: Required<WorkbenchBrowserPolicy>): Record<string, string>;
export declare const WORKBENCH_MIME_TYPES: Record<string, string>;
