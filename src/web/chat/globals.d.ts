// Ambient types for vendor bundles loaded as classic scripts. The path patterns
// are rooted with "*" because "/assets/..." imports bypass ambient modules.
interface DomPurifyConfig {
  RETURN_DOM_FRAGMENT?: boolean;
  USE_PROFILES?: { svg?: boolean; svgFilters?: boolean; html?: boolean };
  FORBID_TAGS?: string[];
  FORBID_ATTR?: string[];
  ALLOW_DATA_ATTR?: boolean;
}

interface DomPurifyLike {
  sanitize(source: string, config: DomPurifyConfig & { RETURN_DOM_FRAGMENT: true }): DocumentFragment;
  sanitize(source: string, config?: DomPurifyConfig): string;
}

interface MermaidLike {
  initialize(config: Record<string, unknown>): void;
  render(id: string, source: string): Promise<{ svg: string }>;
}

interface MarkedToken {
  text: string;
  lang?: string | null;
}

interface MarkedRendererLike {
  code(token: MarkedToken): string;
  html(token: { text: string }): string;
}

interface MarkedLike {
  Renderer: new () => MarkedRendererLike;
  parse(source: string, options: { gfm?: boolean; breaks?: boolean; async?: false; renderer?: MarkedRendererLike }): string;
  parseInline(source: string, options: { gfm?: boolean; breaks?: boolean }): string;
}

interface Window {
  DOMPurify: DomPurifyLike;
  mermaid: MermaidLike;
  marked: MarkedLike;
}

interface Navigator {
  standalone?: boolean;
}

declare module "*office-preview.js" {
  export function renderOffice(
    kind: string,
    blob: Blob,
    container: HTMLElement,
    options?: { width?: number; onProgress?: () => void },
  ): Promise<void>;
}

declare module "*shiki.bundle.js" {
  export function createHighlighter(): Promise<{
    codeToHtml(code: string, options: { lang: string; theme: string }): string;
  }>;
}