// Lazy Monaco wrapper for one integration rules section. The textarea stays in the
// page as the no-JS and failed-download fallback, so this module never imports Monaco.
import type { App } from "./app-types.js";

const BUNDLE_URL = "/assets/monaco/integration-rules.js";
const STYLES_URL = "/assets/monaco/integration-rules.css";

interface RuleIssue { line: number; column?: number; path?: string; message: string }
interface RuleResult { text: string; errors: RuleIssue[]; value?: unknown; valid?: boolean }
interface RuleEditor {
  validate(): RuleResult;
  setValue(value: unknown): void;
  getFormat(): string;
  setFormat(format: "yaml" | "json"): void;
  setReadOnly(readOnly: boolean): void;
  reveal(line: number, column?: number): void;
  setAccounts(accounts: unknown): void;
  dispose(): void;
}
interface RuleEditorOptions {
  kind: string;
  editor: string;
  textarea: string;
  fallback: string;
  error: string;
  errors: string;
  formats: string;
  getValue(): unknown;
  getAccounts(): unknown;
}
interface RuleEditorModule { createIntegrationRulesEditor(options: {
  kind: string;
  container: HTMLElement;
  value: unknown;
  accounts: unknown;
  onChange: (result: RuleResult) => void;
}): RuleEditor }

let bundlePromise: Promise<RuleEditorModule> | null = null;

function loadBundle(): Promise<RuleEditorModule> {
  if (!bundlePromise) {
    bundlePromise = import(BUNDLE_URL)
      .then((module: RuleEditorModule) => {
        if (!document.querySelector("link[data-integration-rules-editor]")) {
          const link = document.createElement("link");
          link.rel = "stylesheet";
          link.href = STYLES_URL;
          link.dataset.integrationRulesEditor = "true";
          document.head.append(link);
        }
        return module;
      })
      .catch((error) => {
        // Keep this a warning: a blocked asset must not surface as an uncaught page error.
        console.warn("Integration code editor unavailable; keeping the plain text editor.", error);
        throw error;
      });
  }
  return bundlePromise;
}

export function initIntegrationEditor(app: App, options: RuleEditorOptions) {
  const host = app.$<HTMLElement>(options.editor);
  const textarea = app.$<HTMLTextAreaElement>(options.textarea);
  const fallback = app.$<HTMLElement>(options.fallback);
  const error = app.$<HTMLElement>(options.error);
  const errorList = app.$<HTMLElement>(options.errors);
  const formatGroup = app.$<HTMLElement>(options.formats);
  let controller: RuleEditor | null = null, loading: Promise<void> | null = null, failed = false, editable = true;
  let baseline: { text: string; json: string; valid: boolean } = { text: textarea?.value || "", json: "", valid: false };

  // Baseline is the authoritative source the last refresh or creation rendered.
  // Valid values compare semantically, so a view-only format switch is not a
  // draft; invalid text has no value, so its raw source is the evidence.
  const capture = () => {
    if (!controller) {
      baseline = { text: textarea?.value || "", json: "", valid: false };
      return;
    }
    const now = controller.validate();
    baseline = { text: now.text, json: now.valid ? JSON.stringify(now.value ?? null) : "", valid: now.valid === true };
  };
  const hasChanges = () => {
    if (!controller) return (textarea?.value || "") !== baseline.text;
    const now = controller.validate();
    if (now.valid === true && baseline.valid) return JSON.stringify(now.value ?? null) !== baseline.json;
    return now.text !== baseline.text;
  };

  if (formatGroup) formatGroup.hidden = true;

  const applyEditable = () => {
    host?.setAttribute("data-read-only", String(!editable));
    if (textarea) textarea.readOnly = !editable;
    for (const button of formatGroup?.querySelectorAll<HTMLButtonElement>("[data-format]") || []) button.disabled = !editable;
    controller?.setReadOnly(!editable);
  };

  const updateFormatButtons = () => {
    const active = controller?.getFormat() || "yaml";
    for (const button of formatGroup?.querySelectorAll<HTMLButtonElement>("[data-format]") || []) {
      button.setAttribute("aria-pressed", String(button.dataset.format === active));
    }
  };

  const render = (result: RuleResult) => {
    if (textarea) textarea.value = result.text;
    host?.setAttribute("data-error-count", String(result.errors.length));
    host?.setAttribute("aria-invalid", String(result.errors.length > 0));
    updateFormatButtons();
    if (!error || !errorList) return;
    errorList.textContent = "";
    if (!result.errors.length) {
      error.hidden = true;
      errorList.hidden = true;
      return;
    }
    const first = result.errors[0];
    if (!first) return;
    error.textContent = app.t("integrationsRulesErrors", {
      count: result.errors.length,
      first: `Line ${first.line}: ${first.message}`,
    });
    error.hidden = false;
    errorList.hidden = false;
    for (const issue of result.errors) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "integration-rule-error";
      button.textContent = `Line ${issue.line}${issue.path ? ` · ${issue.path}` : ""}: ${issue.message}`;
      button.addEventListener("click", () => controller?.reveal(issue.line, issue.column));
      item.append(button);
      errorList.append(item);
    }
  };

  const clearErrors = () => {
    if (error) error.hidden = true;
    if (errorList) { errorList.hidden = true; errorList.textContent = ""; }
    host?.setAttribute("data-error-count", "0");
    host?.removeAttribute("aria-invalid");
  };

  const ensure = () => {
    if (controller || failed || !host) return loading;
    if (loading) return loading;
    loading = loadBundle().then((module) => {
      controller = module.createIntegrationRulesEditor({
        kind: options.kind,
        container: host,
        value: options.getValue(),
        accounts: options.getAccounts(),
        onChange: render,
      });
      host.hidden = false;
      if (textarea) textarea.hidden = true;
      if (fallback) fallback.hidden = true;
      if (formatGroup) formatGroup.hidden = false;
      applyEditable();
      render(controller.validate());
      capture();
    }).catch(() => {
      failed = true;
      if (fallback) {
        fallback.textContent = app.t("integrationsEditorUnavailable");
        fallback.hidden = false;
      }
      capture();
    }).finally(() => { loading = null; });
    return loading;
  };

  const refresh = () => {
    const value = options.getValue() ?? [];
    clearErrors();
    if (controller) controller.setValue(value);
    if (!controller && textarea) textarea.value = JSON.stringify(value, null, 2);
    capture();
  };

  const current = () => {
    if (controller) {
      const result = controller.validate();
      render(result);
      return { editor: true, ...result };
    }
    return { editor: false, text: textarea?.value || "", errors: [] };
  };

  for (const button of formatGroup?.querySelectorAll<HTMLButtonElement>("[data-format]") || []) {
    button.addEventListener("click", () => {
      if (!controller || !editable) return;
      controller.setFormat(button.dataset.format === "yaml" ? "yaml" : "json");
      updateFormatButtons();
    });
  }
  textarea?.addEventListener("input", clearErrors);

  return {
    ensure,
    refresh,
    current,
    hasChanges,
    showMessage: (message: string) => {
      if (!error) return;
      error.textContent = message;
      error.hidden = false;
      if (errorList) { errorList.hidden = true; errorList.textContent = ""; }
    },
    setAccounts: (accounts: unknown) => controller?.setAccounts(accounts),
    setEditable: (next: boolean) => {
      editable = next !== false;
      applyEditable();
    },
    getText: () => textarea?.value || "",
    hasEditor: () => Boolean(controller),
    dispose: () => controller?.dispose(),
  };
}