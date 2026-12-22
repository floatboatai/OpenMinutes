export { createWorkbenchAsrClient } from './browser-asr.mjs';
export interface WorkbenchThemeDeclaration {
    brand?: string;
    toolbar?: string;
    accent?: string;
}
export interface WorkbenchPage {
    fetch(input: string | URL, init?: RequestInit): Promise<Response>;
    announceTheme(theme: WorkbenchThemeDeclaration): void;
    /** 页面主动卸载时释放主题观察；重复连接共享同一实例。 */
    dispose(): void;
}
export declare function announceWorkbenchTheme(theme: WorkbenchThemeDeclaration): void;
export declare function connectWorkbenchPage(_legacyOptions?: unknown): Promise<WorkbenchPage>;
