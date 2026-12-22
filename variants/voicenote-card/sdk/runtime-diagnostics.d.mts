declare const messages: {
    readonly WORKBENCH_CSP_BLOCKED: "浏览器策略阻止资源，请检查 browser 声明或资源来源。";
    readonly WORKBENCH_RESOURCE_NOT_FOUND: "静态资源不存在，请检查资源 URL 和 build.staticAssets。";
    readonly WORKBENCH_RESOURCE_LOAD_FAILED: "浏览器资源加载失败，请检查文件、MIME 和跨源资源策略。";
    readonly WORKBENCH_RESOURCE_MIME_INVALID: "资源 MIME 类型不受支持或与浏览器预期不符。";
    readonly WORKBENCH_ISOLATION_UNAVAILABLE: "当前页面未获得跨源隔离，请检查运行环境与 iframe 委派。";
};
export type WorkbenchBrowserDiagnosticCode = keyof typeof messages;
export interface WorkbenchBrowserDiagnostic {
    code: WorkbenchBrowserDiagnosticCode;
    message: string;
    path?: string;
    retryable: boolean;
    severity: 'warning';
    stage: 'runtime';
}
export declare function createWorkbenchBrowserDiagnostics(publish: (entry: WorkbenchBrowserDiagnostic) => void): {
    list: () => WorkbenchBrowserDiagnostic[];
    report(code: unknown, resource: unknown, base: string, directive?: unknown): boolean;
};
export {};
