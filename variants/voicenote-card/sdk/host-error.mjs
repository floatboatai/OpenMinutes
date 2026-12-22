// ABOUTME: Host SDK 的公开错误契约，可由 Node 与浏览器传输适配器共同使用。
export class WorkbenchHostError extends Error {
    code;
    requestId;
    execution;
    status;
    constructor(error, status) {
        super(error.message ?? error.code ?? 'WORKBENCH_HOST_ERROR');
        this.name = 'WorkbenchHostError';
        this.code = error.code ?? 'WORKBENCH_HOST_ERROR';
        this.requestId = error.requestId;
        this.execution = error.execution ?? 'not-executed';
        this.status = status;
    }
}
