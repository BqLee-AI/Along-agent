export interface CdpKeyDescriptor {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  modifiers: number;
  text?: string;
}

export interface PageScanOptions {
  mode?: string;
  maxElements?: number;
  maxElementsCap?: number;
  textOffset?: number;
  textLimit?: number;
  storeKey?: string;
  includeRiskMeta?: boolean;
}

export interface PageScanElement {
  id: number;
  tag?: string;
  role: string;
  type?: string;
  name: string;
  inForm?: boolean;
  isSubmit?: boolean;
  options?: string[];
}

export interface PageScanResult {
  url?: string;
  title: string;
  text: string;
  textTotal: number;
  elements: PageScanElement[];
  omittedElements: number;
  privateView: boolean;
  screenshotBlocked: boolean;
  iframeCount: number;
}

export interface PageRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PageOverlayMountResult {
  ok: boolean;
  redactedCount: number;
  somCount: number;
  unreliableRect: boolean;
}

export interface PageExtractResult {
  extract_kind: 'tables' | 'links' | 'lists';
  title: string;
  tables?: Array<{ headers?: string[]; rows: string[][] }>;
  links?: Array<{ text: string; href: string }>;
  lists?: string[][];
  truncated: boolean;
  total: number;
}

export declare const ALLOWED_CDP_KEYS: Set<string>;

export declare function resolveCdpKeyDescriptor(key: string): CdpKeyDescriptor | null;

export declare function buildEvaluateExpression(
  fn: (...args: never[]) => unknown,
  args?: unknown[],
): string;

export declare function pageScanDocument(
  version: string,
  options?: PageScanOptions,
): PageScanResult;

export declare function pageApplyScreenshotOverlay(
  version: string,
  extraRects?: PageRect[],
  markItems?: Array<{ id: number; mark: number }>,
  storeKey?: string,
): PageOverlayMountResult;

export declare function pageFinishScreenshotOverlay(version: string, storeKey?: string): boolean;

export declare function pageCleanupScreenshotOverlay(storeKey?: string): boolean;

export declare function pageOperateElement(
  version: string,
  id: number,
  type: string,
  value: string | null,
  storeKey?: string,
): boolean | { x: number; y: number } | undefined;

export declare function pageCheckWaitCondition(
  version: string | null,
  needleText: string | null,
  refId: number | null,
  storeKey?: string,
): boolean;

export declare function pageExtractData(
  kind: 'tables' | 'links' | 'lists',
  limit: number | null,
): PageExtractResult;
