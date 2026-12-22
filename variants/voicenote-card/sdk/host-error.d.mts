export interface HostFailure {
    code: string;
    message?: string;
    requestId?: string;
    execution?: 'not-executed' | 'executed' | 'unknown';
}
export declare class WorkbenchHostError extends Error {
    readonly code: string;
    readonly requestId?: string;
    readonly execution: 'not-executed' | 'executed' | 'unknown';
    readonly status?: number;
    constructor(error: HostFailure, status?: number);
}
