// Settings > Integrations: runtime switch, accounts, plugin uploads, and rules.
import type { App, RequestOptions } from "./app-types.js";
import { initIntegrationEditor } from "./integration-editor.js";
import { iconNode } from "./icons.js";
import { readAccountSchema, renderAccountSchema } from "./integration-account-schema.js";
import { checkInbound, checkRules, knownPlugins, normalizeAccount, parseInbound, parseRules } from "./integration-values.js";
import { accountBody, cleanError, stateLabel } from "./integration-values.js";
import { closeOnBackdrop } from "./panels.js";
import { waitForRefresh } from "./refresh-timing.js";

const MAX_SOURCE = 256 * 1024;
const IDENTIFIER = /^[A-Za-z0-9._-]{1,128}$/;
const PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:js|mjs|cjs|ts)$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface IntegrationAccount {
  id: string;
  platform: string;
  pluginId: string;
  envKeys: string[];
  storedKeys: string[];
  envSet: Record<string, string>;
  envDelete: string[];
  envClear: boolean;
  state: string;
  lastError: string;
}

interface IntegrationPlugin {
  pluginId: string;
  name: string;
  platform: string;
  displayName?: unknown;
  account?: { env?: unknown; schema?: unknown };
}

interface IntegrationData {
  enabled: boolean;
  source: string;
  editable: boolean;
  accounts: IntegrationAccount[];
  rules: unknown[];
  inbound: unknown[];
  plugins: IntegrationPlugin[];
}

interface EnvField {
  key: string;
  label?: string;
  description?: string;
}

type FetchOptions = RequestOptions & { cache?: RequestCache };

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function readPlugin(value: Record<string, unknown>): IntegrationPlugin {
  const account = isRecord(value.account) ? value.account : null;
  return {
    ...value,
    pluginId: String(value.pluginId ?? ""),
    name: String(value.name ?? ""),
    platform: String(value.platform ?? ""),
    account: account ? { env: account.env, schema: account.schema } : undefined,
  };
}

function normalizeAccountRow(account: ReturnType<typeof normalizeAccount>): IntegrationAccount {
  return {
    id: account.id,
    platform: account.platform,
    pluginId: account.pluginId,
    envKeys: account.envKeys ?? [],
    storedKeys: account.storedKeys ?? [],
    envSet: account.envSet ?? {},
    envDelete: account.envDelete ?? [],
    envClear: account.envClear ?? false,
    state: account.state ?? "unknown",
    lastError: account.lastError ?? "",
  };
}

function pluginsOf(data: IntegrationData): IntegrationPlugin[] {
  return knownPlugins(data).map((plugin: unknown) => readPlugin(isRecord(plugin) ? plugin : {}));
}

function envFieldsOf(plugin: IntegrationPlugin | undefined): EnvField[] {
  const account = plugin && isRecord(plugin.account) ? plugin.account : {};
  const env = Array.isArray(account.env) ? account.env : [];
  return env.filter(isRecord).map((field) => ({
    key: String(field.key ?? ""),
    label: typeof field.label === "string" ? field.label : undefined,
    description: typeof field.description === "string" ? field.description : undefined,
  }));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function initIntegrations(app: App) {
  const $ = app.$;
  const panel = $("#settingsPanelIntegrations"); if (!panel) return;
  const enabledInput = $<HTMLInputElement>("#inIntegrationsEnabled"), statusText = $("#integrationStatus");
  const integrationBody = $("#integrationBody"), disabledHint = $("#integrationDisabledHint");
  const panelError = $("#integrationError"), accountsList = $("#integrationAccounts");
  const externalNotice = $("#integrationExternalNotice"), addAccountButton = $<HTMLButtonElement>("#btnAddIntegrationAccount");
  const uploadPluginButton = $<HTMLButtonElement>("#btnUploadPlugin");
  const accountsEmpty = $("#integrationAccountsEmpty"), pluginsList = $("#integrationPlugins");
  const pluginsEmpty = $("#integrationPluginsEmpty");
  const rulesError = $("#integrationRulesError"), saveButton = $<HTMLButtonElement>("#btnSaveIntegrations");
  const refreshButton = $<HTMLButtonElement>("#btnRefreshIntegrations");
  const accountDialog = $<HTMLDialogElement>("#integrationAccountDialog"), accountForm = $<HTMLFormElement>("#integrationAccountForm");
  const accountError = $("#integrationAccountError"), accountId = $<HTMLInputElement>("#integrationAccountId");
  const accountPlugin = $<HTMLSelectElement>("#integrationAccountPlugin");
  const accountSchema = $("#integrationAccountSchema"), accountSchemaField = $("#integrationAccountSchemaField"), accountAdvanced = $<HTMLDetailsElement>("#integrationAccountAdvanced");
  const accountEnv = $("#integrationAccountEnv"), accountEnvNote = $("#integrationAccountEnvNote");
  const accountClear = $<HTMLButtonElement>("#btnClearAccountEnv"), accountAddEnv = $<HTMLButtonElement>("#btnAddAccountEnv");
  const pluginDialog = $<HTMLDialogElement>("#integrationPluginDialog"), pluginForm = $<HTMLFormElement>("#integrationPluginForm");
  const pluginError = $("#integrationPluginError"), pluginFile = $<HTMLInputElement>("#integrationPluginFile");
  if (!enabledInput || !statusText || !integrationBody || !disabledHint || !panelError || !accountsList
    || !accountsEmpty || !pluginsList || !pluginsEmpty || !rulesError || !saveButton
    || !accountDialog || !accountForm || !accountError || !accountId || !accountPlugin || !accountSchema
    || !accountSchemaField || !accountAdvanced || !accountEnv || !accountEnvNote || !accountClear || !accountAddEnv
    || !pluginDialog || !pluginForm || !pluginError || !pluginFile) return;
  const api = (url: string, options?: FetchOptions) => app.api(url, options);
  let data: IntegrationData = { enabled: false, source: "managed", editable: true, accounts: [], rules: [], inbound: [], plugins: [] };
  let initialInbound = "[]";
  let loaded = false, saving = false, clearEnv = false;
  let editEpoch = 0, saveEpoch = 0;
  let accountDraft: IntegrationAccount | null = null;
  let accountDirty = false, pluginUploading = false;
  let savedAccounts: IntegrationAccount[] = data.accounts;
  let pluginUploadSource = "", pluginUploadName = "";

  const text = (key: string, values?: Record<string, string | number>) => app.t(key, values);
  const clean = (error: unknown) => String(cleanError(error, text("integrationsLoadFailed")));
  const showPanelError = (error: unknown) => { panelError.textContent = clean(error); panelError.hidden = false; };
  const hidePanelError = () => { panelError.hidden = true; };
  const showStatus = (value: string) => { statusText.textContent = value; };
  // The newest read owns the spinner; a stale answer cannot hide a newer load.
  let busyToken = 0;
  const startBusy = () => {
    const token = ++busyToken;
    refreshButton?.setAttribute("aria-busy", "true");
    if (refreshButton) refreshButton.disabled = true;
    integrationBody.setAttribute("aria-busy", "true");
    return token;
  };
  const endBusy = (token: number) => {
    if (token !== busyToken) return;
    refreshButton?.removeAttribute("aria-busy");
    if (refreshButton) refreshButton.disabled = false;
    integrationBody.removeAttribute("aria-busy");
  };
  const showAccountError = (error: unknown) => { accountError.textContent = clean(error); accountError.hidden = false; };
  const hideAccountError = () => { accountError.hidden = true; };
  const showPluginError = (error: unknown) => { pluginError.textContent = clean(error); pluginError.hidden = false; };
  const hidePluginError = () => { pluginError.hidden = true; };
  const showRulesError = (value: string) => { rulesError.textContent = value; rulesError.hidden = false; };
  const hideRulesError = () => { rulesError.hidden = true; };
  const rulesSection = initIntegrationEditor(app, {
    kind: "rules",
    editor: "#integrationRulesEditor",
    textarea: "#integrationRules",
    fallback: "#integrationRulesFallback",
    error: "#integrationRulesError",
    errors: "#integrationRulesErrorList",
    formats: "#integrationRulesFormat",
    getValue: () => data.rules,
    getAccounts: () => data.accounts,
  });
  const inboundSection = initIntegrationEditor(app, {
    kind: "inbound",
    editor: "#integrationInboundEditor",
    textarea: "#integrationInbound",
    fallback: "#integrationInboundFallback",
    error: "#integrationInboundError",
    errors: "#integrationInboundErrorList",
    formats: "#integrationInboundFormat",
    getValue: () => data.inbound,
    getAccounts: () => data.accounts,
  });

  const applyEditableState = () => {
    const editable = data.editable !== false;
    if (externalNotice) externalNotice.hidden = editable;
    saveButton.disabled = saving || !editable;
    if (addAccountButton) addAccountButton.disabled = !editable;
    if (uploadPluginButton) uploadPluginButton.disabled = !editable;
    rulesSection.setEditable(editable);
    inboundSection.setEditable(editable);
  }

  const applyEnabledState = () => {
    const enabled = enabledInput.checked;
    integrationBody.hidden = !enabled;
    disabledHint.hidden = enabled;
  }

  const pluginNameOf = (pluginId: string): string => String(pluginsOf(data).find((plugin) => plugin.pluginId === pluginId)?.name || pluginId);

  function adopt(snapshot: unknown) {
    const raw = isRecord(snapshot) ? snapshot : {};
    data = {
      enabled: raw.enabled === true,
      source: typeof raw.source === "string" ? raw.source : "managed",
      editable: raw.editable !== false,
      accounts: Array.isArray(raw.accounts) ? raw.accounts.filter(isRecord).map((account) => normalizeAccountRow(normalizeAccount(account))) : [],
      rules: Array.isArray(raw.rules) ? raw.rules : [],
      inbound: Array.isArray(raw.inbound) ? raw.inbound : data.inbound,
      plugins: Array.isArray(raw.plugins)
        ? raw.plugins.filter(isRecord).filter((plugin) => typeof plugin.pluginId === "string" && typeof plugin.name === "string" && typeof plugin.platform === "string").map(readPlugin)
        : data.plugins,
    };
    initialInbound = JSON.stringify(data.inbound);
    // Account rows are replaced, never mutated in place, so the reference itself
    // is the saved/staged evidence without copying secret env values.
    savedAccounts = data.accounts;
    loaded = true;
  }

  const renderAccounts = () => {
    accountsList.textContent = "";
    for (const account of data.accounts) {
      const row = document.createElement("li");
      row.className = "integration-account";
      const main = document.createElement("div");
      main.className = "integration-account-main";
      const head = document.createElement("p");
      head.className = "integration-account-head";
      const id = document.createElement("span");
      id.className = "integration-account-id";
      id.textContent = account.id;
      const platform = document.createElement("span");
      platform.className = "integration-platform";
      platform.textContent = account.platform;
      const state = document.createElement("span");
      state.className = "integration-state";
      state.dataset.state = account.state;
      state.textContent = stateLabel(account.state, text);
      head.append(id, platform, state);
      const meta = document.createElement("p");
      meta.className = "integration-account-meta";
      const env = account.envClear ? "—" : account.envKeys.length ? account.envKeys.join(", ") : "—";
      meta.textContent = `${text("integrationsPlugin")}: ${pluginNameOf(account.pluginId)} · ${text("integrationsEnv")}: ${env}`;
      main.append(head, meta);
      if (account.lastError) {
        const error = document.createElement("p");
        error.className = "integration-account-error";
        error.textContent = `${text("integrationsLastError")}: ${clean(account.lastError)}`;
        main.append(error);
      }
      const actions = document.createElement("div");
      actions.className = "integration-account-actions";
      const edit = document.createElement("button");
      edit.type = "button"; edit.className = "btn ghost small"; edit.textContent = text("integrationsEdit");
      edit.setAttribute("aria-label", `${text("integrationsEdit")}: ${account.id}`);
      edit.disabled = data.editable === false;
      edit.addEventListener("click", () => openAccount(account));
      const remove = document.createElement("button");
      remove.type = "button"; remove.className = "btn ghost small danger-text"; remove.textContent = text("integrationsRemove");
      remove.setAttribute("aria-label", `${text("integrationsRemove")}: ${account.id}`);
      remove.disabled = data.editable === false;
      remove.addEventListener("click", async () => {
        if (data.editable === false) return;
        if (!(await app.confirmAction(text("integrationsRemoveAccountConfirm", { id: account.id })))) return;
        data.accounts = data.accounts.filter((item) => item.id !== account.id);
        renderAccounts();
        showStatus(text("integrationsAccountRemoved"));
      });
      actions.append(edit, remove);
      row.append(main, actions);
      accountsList.append(row);
    }
    accountsEmpty.hidden = data.accounts.length > 0;
    rulesSection.setAccounts(data.accounts);
    inboundSection.setAccounts(data.accounts);
  }

  const renderPlugins = () => {
    const plugins = pluginsOf(data);
    pluginsList.textContent = "";
    for (const plugin of plugins) {
      const row = document.createElement("li");
      row.className = "integration-plugin";
      const name = document.createElement("span");
      name.className = "integration-plugin-name";
      name.textContent = plugin.name;
      const platform = document.createElement("span");
      platform.className = "integration-platform";
      platform.textContent = plugin.platform;
      const download = document.createElement("button");
      download.type = "button";
      download.className = "btn ghost small integration-plugin-download";
      download.title = text("integrationsDownloadPlugin", { name: plugin.name });
      download.setAttribute("aria-label", download.title);
      download.append(iconNode("arrow_download"));
      download.addEventListener("click", () => void downloadPlugin(plugin, download));
      row.append(name, platform, download);
      pluginsList.append(row);
    }
    pluginsEmpty.hidden = plugins.length > 0;
  }

  async function downloadPlugin(plugin: IntegrationPlugin, button: HTMLButtonElement) {
    if (button.disabled) return;
    button.disabled = true;
    try {
      const blob = await app.apiBlob(`/channeld/plugins/${encodeURIComponent(plugin.pluginId)}/download`);
      const href = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.download = plugin.name;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
    } catch (error) {
      showPanelError(error);
    } finally { button.disabled = false; }
  }

  function renderRules() {
    rulesSection.refresh();
    inboundSection.refresh();
    rulesSection.setAccounts(data.accounts);
    inboundSection.setAccounts(data.accounts);
    hideRulesError();
  }

  const renderAll = () => {
    enabledInput.checked = data.enabled;
    renderAccounts();
    renderPlugins();
    renderRules();
    applyEnabledState();
    applyEditableState();
  }

  let readChain: Promise<void> = Promise.resolve(), writeInFlight = false;
  function load(force = false, timed = false): Promise<void> {
    // A save owns the authoritative read; a click during it is covered by the post-save read.
    if (saving) return Promise.resolve();
    const run = readChain.then(() => readSnapshot(force, timed));
    readChain = run.catch(() => undefined);
    return run;
  }
  async function readSnapshot(force: boolean, timed: boolean) {
    if (loaded && !force) return;
    const token = startBusy(), started = performance.now(), edits = editEpoch, saves = saveEpoch, first = !loaded;
    // A read that starts during a save only sees pre-save data, even if it settles later.
    const duringSave = writeInFlight;
    const stale = () => duringSave || writeInFlight || edits !== editEpoch || saves !== saveEpoch;
    void rulesSection.ensure();
    void inboundSection.ensure();
    hidePanelError();
    if (first) showStatus(text("integrationsLoading"));
    try {
      const snapshot = await api("/channeld/integration", { cache: "no-store" });
      // A slow answer lands as soon as it arrives; only a fast one waits out the spinner.
      if (timed) await waitForRefresh(started);
      // Never let an older snapshot overwrite edits or a save the user started meanwhile.
      if (stale()) { if (first) showStatus(""); return; }
      adopt(snapshot);
      renderAll();
      showStatus("");
    } catch (error) {
      if (stale()) { if (first) showStatus(""); return; }
      showStatus("");
      showPanelError(error);
    } finally {
      endBusy(token);
    }
  }
  app.loadIntegrations = () => { void load(true, true); };
  // A staged draft keeps the outer Settings backdrop from closing: reopening the
  // Integrations tab force-refreshes and would discard it.
  app.hasIntegrationDraft = () =>
    saving || writeInFlight || enabledInput.checked !== data.enabled ||
    data.accounts !== savedAccounts || rulesSection.hasChanges() || inboundSection.hasChanges();
  // A form change during a load makes that snapshot stale.
  panel.addEventListener("input", () => { editEpoch++; });
  panel.addEventListener("change", () => { editEpoch++; });

  const setSaving = (busy: boolean) => {
    saving = busy;
    saveButton.disabled = busy || data.editable === false;
    enabledInput.disabled = busy;
  }

  let envMenuSerial = 0;

  const envFields = () => {
    const plugin = pluginsOf(data).find((item) => item.pluginId === accountPlugin.value);
    return envFieldsOf(plugin).filter((field) => ENV_KEY.test(field.key));
  }

  const closeEnvMenus = (except?: Element) => {
    for (const menu of accountEnv.querySelectorAll<HTMLElement>(".integration-env-menu")) {
      if (menu === except) continue;
      menu.hidden = true;
      menu.parentElement?.querySelector(".integration-env-key")?.setAttribute("aria-expanded", "false");
    }
  }

  function addEnvRow(container: HTMLElement, entry: { key?: string } = {}, existing = false, onRemove: ((key: string, existing: boolean) => void) | null = null) {
    const row = document.createElement("div");
    row.className = `integration-env-row${existing ? " is-stored" : ""}`;
    const key = document.createElement("input");
    key.className = "input integration-env-key";
    key.value = entry.key || "";
    key.readOnly = existing;
    key.placeholder = text("integrationsEnvKey");
    key.setAttribute("aria-label", text("integrationsEnvKey"));
    key.autocomplete = "off";
    const value = document.createElement("input");
    value.className = "input integration-env-value";
    value.type = "password";
    value.value = "";
    value.placeholder = existing ? text("integrationsLeaveBlank") : "";
    value.setAttribute("aria-label", text("integrationsEnvValue"));
    value.autocomplete = "new-password";
    let keyControl: HTMLElement = key;
    if (!existing) {
      const combo = document.createElement("div");
      combo.className = "integration-env-combo";
      const menu = document.createElement("div");
      menu.className = "integration-env-menu";
      menu.id = `integrationEnvMenu-${++envMenuSerial}`;
      menu.role = "listbox";
      menu.hidden = true;
      key.setAttribute("role", "combobox");
      key.setAttribute("aria-autocomplete", "list");
      key.setAttribute("aria-expanded", "false");
      key.setAttribute("aria-controls", menu.id);
      const hide = () => {
        menu.hidden = true;
        key.setAttribute("aria-expanded", "false");
      };
      const choose = (option: HTMLButtonElement) => {
        key.value = option.dataset.key ?? "";
        accountDirty = true;
        hide();
        value.focus();
      };
      const renderMenu = () => {
        closeEnvMenus(menu);
        const used = new Set([...container.querySelectorAll<HTMLInputElement>(".integration-env-key")]
          .map((input) => input.value.trim())
          .filter(Boolean));
        const query = key.value.trim().toLowerCase();
        const matches = envFields().filter((field) => !used.has(field.key)).filter((field) => {
          if (!query) return true;
          return [field.key, field.label, field.description]
            .some((text) => String(text ?? "").toLowerCase().includes(query));
        });
        menu.replaceChildren(...matches.map((field) => {
          const option = document.createElement("button");
          option.type = "button";
          option.className = "integration-env-option";
          option.dataset.key = field.key;
          option.tabIndex = -1;
          option.setAttribute("role", "option");
          const name = document.createElement("span");
          name.className = "integration-env-option-key";
          name.textContent = field.key;
          option.append(name);
          const detail = [field.label, field.description].filter(Boolean).join(" · ");
          if (detail) {
            const description = document.createElement("span");
            description.className = "integration-env-option-desc";
            description.textContent = detail;
            option.append(description);
          }
          option.addEventListener("mousedown", (event) => event.preventDefault());
          option.addEventListener("click", () => choose(option));
          option.addEventListener("keydown", (event) => {
            const options = [...menu.querySelectorAll<HTMLButtonElement>(".integration-env-option")];
            const index = options.indexOf(option);
            if (event.key === "ArrowDown") {
              event.preventDefault();
              options[(index + 1) % options.length]?.focus();
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              options[(index - 1 + options.length) % options.length]?.focus();
            } else if (event.key === "Escape") {
              event.preventDefault();
              hide();
              key.focus();
            } else if (event.key === "Enter") {
              event.preventDefault();
              choose(option);
            }
          });
          return option;
        }));
        menu.hidden = matches.length === 0;
        key.setAttribute("aria-expanded", String(!menu.hidden));
      };
      key.addEventListener("focus", renderMenu);
      key.addEventListener("click", renderMenu);
      key.addEventListener("input", renderMenu);
      key.addEventListener("keydown", (event) => {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          if (menu.hidden) renderMenu();
          menu.querySelector<HTMLButtonElement>(".integration-env-option")?.focus();
        } else if (event.key === "Escape") {
          hide();
        }
      });
      key.addEventListener("blur", () => {
        setTimeout(() => { if (!combo.contains(document.activeElement)) hide(); }, 0);
      });
      combo.append(key, menu);
      keyControl = combo;
    }
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "btn ghost small integration-env-remove";
    remove.append(iconNode("subtract"));
    remove.setAttribute("aria-label", text("integrationsRemove"));
    remove.setAttribute("title", text("integrationsRemove"));
    remove.addEventListener("click", () => {
      const currentKey = key.value.trim();
      row.remove();
      accountDirty = true;
      onRemove?.(currentKey, existing);
    });
    row.append(keyControl, value, remove);
    container.append(row);
    return row;
  }

  function readEnv(container: HTMLElement): Record<string, string> {
    const values: Record<string, string> = {};
    for (const row of container.querySelectorAll<HTMLElement>(".integration-env-row")) {
      const keyNode = row.querySelector<HTMLInputElement>(".integration-env-key");
      const valueNode = row.querySelector<HTMLInputElement>(".integration-env-value");
      if (!keyNode || !valueNode) continue;
      const key = keyNode.value.trim();
      const value = valueNode.value;
      if (!key && !value) continue;
      if (!ENV_KEY.test(key) || Object.hasOwn(values, key)) throw new Error(text("integrationsEnvInvalid"));
      if (value !== "") values[key] = value;
    }
    return values;
  }

  const fillPlugins = (selected: string, builtin?: string) => {
    accountPlugin.textContent = "";
    const plugins = pluginsOf(data);
    if (!plugins.length) {
      const option = document.createElement("option");
      option.value = ""; option.textContent = text("integrationsPluginFirst");
      accountPlugin.append(option);
    }
    // A platform built-in account has no uploaded plugin: show its platform so
    // the dialog never falls back to an unrelated plugin and rewrites it.
    if (builtin !== undefined && !plugins.some((plugin) => plugin.pluginId === selected)) {
      const option = document.createElement("option");
      option.value = selected; option.textContent = builtin;
      accountPlugin.append(option);
    }
    for (const plugin of plugins) {
      const option = document.createElement("option");
      option.value = plugin.pluginId;
      option.textContent = `${plugin.name} · ${plugin.platform}`;
      accountPlugin.append(option);
    }
    accountPlugin.value = plugins.some((plugin) => plugin.pluginId === selected) ? selected
      : builtin !== undefined ? selected : plugins[0]?.pluginId || "";
  }

  /** Stable once saved; a blank ID is only a convenience for new accounts. */
  function newAccountId(plugin: { platform?: string } | undefined) {
    const prefix = String(plugin?.platform || "account").replace(/[^A-Za-z0-9._-]/g, "") || "account";
    const bytes = crypto.getRandomValues(new Uint8Array(4));
    return `${prefix}-${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  }

  const setClearEnv = (next: boolean) => {
    clearEnv = next;
    accountClear.textContent = text(next ? "integrationsKeepEnv" : "integrationsClearEnv");
    accountEnvNote.hidden = !next;
    accountEnvNote.textContent = next ? text("integrationsClearEnvActive") : "";
    accountAddEnv.disabled = next;
    for (const control of accountEnv.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button")) control.disabled = next;
    for (const control of accountSchema.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button")) control.disabled = next;
  }

  function removeStoredKey(key: string) {
    if (!key || !accountDraft) return;
    if ((accountDraft.storedKeys || []).includes(key) && !accountDraft.envDelete.includes(key)) {
      accountDraft.envDelete.push(key);
    }
    accountDraft.envKeys = (accountDraft.envKeys || []).filter((item) => item !== key);
    if (accountDraft.envSet) delete accountDraft.envSet[key];
  }

  const syncAccountSchema = () => {
    const plugin = pluginsOf(data).find((item) => item.pluginId === accountPlugin.value);
    closeEnvMenus();
    renderAccountSchema(accountSchema, plugin, accountDraft?.id ? accountDraft : null, text);
    accountSchemaField.hidden = accountSchema.hidden;
    // Without a declared schema the raw env rows are the only way to configure
    // the account, so keep them open; schema-backed plugins can collapse them.
    accountAdvanced.open = Boolean(accountSchema.hidden);
  }

  const openAccount = (account: IntegrationAccount | null = null, presetPlugin = "") => {
    if (data.editable === false) return;
    if (!pluginsOf(data).length) { showPanelError(text("integrationsPluginFirst")); return; }
    accountDraft = account ? {
      ...account,
      storedKeys: [...(account.storedKeys || account.envKeys || [])],
      envSet: { ...(account.envSet || {}) },
      envDelete: [...(account.envDelete || [])],
    } : { id: "", platform: "", pluginId: presetPlugin, envKeys: [], storedKeys: [], envSet: {}, envDelete: [], envClear: false, state: "unknown", lastError: "" };
    accountId.value = account?.id || "";
    accountId.readOnly = Boolean(account);
    hideAccountError();
    fillPlugins(account?.pluginId || presetPlugin, account ? account.platform || account.pluginId : undefined);
    // The plugin decides the account's platform, so an existing account keeps it.
    accountPlugin.disabled = Boolean(account);
    syncAccountSchema();
    accountEnv.textContent = "";
    const keys = account?.envClear ? account.storedKeys : account?.envKeys || [];
    for (const key of keys) addEnvRow(accountEnv, { key }, true, removeStoredKey);
    if (!keys.length) addEnvRow(accountEnv);
    setClearEnv(Boolean(account?.envClear));
    accountDirty = false;
    accountDialog.showModal();
    accountPlugin.focus();
  }

  const closeAccount = () => {
    if (accountDialog.open) accountDialog.close();
    accountDraft = null;
  }

  accountForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const draft = accountDraft;
    if (!draft) return;
    hideAccountError();
    // An existing account keeps the plugin it was created with, including the
    // platform built-in cases that have no uploaded plugin to pick from.
    const pluginId = draft.id ? draft.pluginId : accountPlugin.value;
    const plugin = draft.id
      ? { pluginId: draft.pluginId, platform: draft.platform }
      : pluginsOf(data).find((item) => item.pluginId === pluginId);
    if (!plugin) return showAccountError(text("integrationsAccountInvalid"));
    const id = draft.id || accountId.value.trim() || newAccountId(plugin);
    if (!IDENTIFIER.test(id)) return showAccountError(text("integrationsAccountInvalid"));
    if (data.accounts.some((item) => item.id === id && item.id !== draft.id)) {
      return showAccountError(text("integrationsDuplicateAccount"));
    }
    let values: Record<string, string>;
    try { values = clearEnv ? {} : readEnv(accountEnv); }
    catch (error) { return showAccountError(error); }
    let schema;
    try { schema = readAccountSchema(accountSchema, text); }
    catch (error) { return showAccountError(error); }
    // A schema field and a free-form env row can name the same key: the schema wins.
    const schemaKeys = [...schema.keys].filter((key): key is string => typeof key === "string");
    for (const key of schemaKeys) delete values[key];
    const schemaValues = clearEnv ? {} : schema.values;
    const envSet = clearEnv ? {} : { ...(draft.envSet || {}), ...values, ...schemaValues };
    const deleted = new Set<string>(clearEnv ? [] : draft.envDelete || []);
    for (const key of Object.keys(values)) deleted.delete(key);
    for (const key of Object.keys(schemaValues)) deleted.delete(key);
    const remaining = (draft.envKeys || []).filter((key) => !deleted.has(key));
    const next = {
      id,
      platform: plugin.platform,
      pluginId: plugin.pluginId,
      state: draft.state,
      lastError: draft.lastError,
      envKeys: clearEnv ? [] : [...new Set([...remaining, ...Object.keys(envSet)])],
      storedKeys: draft.storedKeys || [],
      envSet,
      envDelete: clearEnv ? [] : [...deleted].filter((key) => !Object.hasOwn(envSet, key)),
      envClear: clearEnv,
    };
    data.accounts = draft.id
      ? data.accounts.map((item) => item.id === draft.id ? next : item)
      : [...data.accounts, next];
    renderAccounts();
    renderPlugins();
    closeAccount();
    showStatus(text("integrationsAccountSaved"));
  });

  const save = async () => {
    if (saving || data.editable === false) return;
    if (data.enabled && !enabledInput.checked && !(await app.confirmAction(text("integrationsDisableConfirm")))) {
      enabledInput.checked = true;
      applyEnabledState();
      return;
    }
    hidePanelError();
    hideRulesError();
    if (!data.accounts.length) return showPanelError(text("integrationsNeedAccount"));
    const rulesState = rulesSection.current();
    let rules: unknown;
    if (rulesState.editor) {
      if (rulesState.errors.length) return;
      const editorValue: unknown = Reflect.get(rulesState, "value");
      try { rules = checkRules(editorValue, data.accounts, text); }
      catch (error) { return rulesSection.showMessage(errorText(error)); }
    } else {
      try { rules = parseRules(rulesState.text, data.accounts, text); }
      catch (error) { return showRulesError(errorText(error)); }
    }
    const inboundState = inboundSection.current();
    let inbound: unknown;
    if (inboundState.editor) {
      if (inboundState.errors.length) return;
      const editorValue: unknown = Reflect.get(inboundState, "value");
      try { inbound = checkInbound(editorValue, data.accounts); }
      catch (error) { return inboundSection.showMessage(errorText(error)); }
    } else {
      try { inbound = parseInbound(inboundState.text, data.accounts, text); }
      catch (error) { return inboundSection.showMessage(errorText(error)); }
    }
    const inboundChanged = JSON.stringify(inbound) !== initialInbound;
    saveEpoch++;
    const stamp = saveEpoch;
    setSaving(true);
    writeInFlight = true;
    let saved: unknown = null, failed = false;
    try {
      saved = await api("/channeld/integration", {
        method: "PUT",
        body: JSON.stringify({
          enabled: enabledInput.checked,
          accounts: data.accounts.map(accountBody),
          rules,
          ...(inboundChanged ? { inbound } : {}),
        }),
      });
    } catch (error) {
      failed = true;
      showPanelError(error);
    } finally {
      writeInFlight = false;
      setSaving(false);
    }
    if (failed) return;
    adopt(saved);
    const enabled = data.enabled;
    // Read after the save lock lifts: the queued read cannot be skipped by an older request.
    await load(true);
    // A newer save owns the status line now.
    if (saveEpoch === stamp && panelError.hidden) showStatus(text(enabled ? "integrationsSavedEnabled" : "integrationsSavedDisabled"));
  }

  const openUpload = () => {
    if (data.editable === false) return;
    pluginForm.reset();
    pluginUploadSource = "";
    pluginUploadName = "";
    hidePluginError();
    pluginDialog.showModal();
    pluginFile.focus();
  }

  pluginFile.addEventListener("change", async () => {
    const file = pluginFile.files?.[0];
    pluginUploadSource = "";
    pluginUploadName = "";
    if (!file) return;
    if (file.size > MAX_SOURCE) return showPluginError(text("integrationsSourceTooLarge"));
    try {
      pluginUploadSource = await file.text();
      pluginUploadName = file.name;
      hidePluginError();
    } catch (error) { showPluginError(error); }
  });

  pluginForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    hidePluginError();
    const name = pluginUploadName || "plugin.js", source = pluginUploadSource;
    if (!PLUGIN_NAME.test(name)) return showPluginError(text("integrationsNameRequired"));
    if (!source.trim()) return showPluginError(text("integrationsSourceRequired"));
    if (new TextEncoder().encode(source).length > MAX_SOURCE) return showPluginError(text("integrationsSourceTooLarge"));
    const submit = $<HTMLButtonElement>("#btnSaveIntegrationPlugin");
    if (!submit) return;
    submit.disabled = true;
    pluginUploading = true;
    try {
      const result = await api("/channeld/plugins", {
        method: "POST",
        body: JSON.stringify({ name, source }),
      });
      if (!isRecord(result)) return;
      const plugin: IntegrationPlugin = {
        ...result,
        pluginId: String(result.pluginId ?? ""),
        name: String(result.name ?? ""),
        platform: String(result.platform ?? ""),
      };
      data.plugins = [...data.plugins.filter((item) => item.pluginId !== plugin.pluginId), plugin];
      renderPlugins();
      pluginDialog.close();
      showStatus(text("integrationsUploaded"));
      openAccount(null, plugin.pluginId);
    } catch (error) { showPluginError(error); }
    finally { pluginUploading = false; submit.disabled = false; }
  });

  accountAddEnv.addEventListener("click", () => addEnvRow(accountEnv).querySelector<HTMLInputElement>(".integration-env-key")?.focus());
  accountPlugin.addEventListener("change", syncAccountSchema);
  accountClear.addEventListener("click", () => setClearEnv(!clearEnv));
  enabledInput.addEventListener("change", applyEnabledState);
  addAccountButton?.addEventListener("click", () => openAccount(null));
  uploadPluginButton?.addEventListener("click", openUpload);
  $("#btnRefreshIntegrations")?.addEventListener("click", () => void load(true, true));
  saveButton.addEventListener("click", () => void save());
  $("#btnCloseIntegrationAccount")?.addEventListener("click", closeAccount);
  $("#btnCancelIntegrationAccount")?.addEventListener("click", closeAccount);
  accountDialog.addEventListener("cancel", (event) => { event.preventDefault(); closeAccount(); });
  $("#btnCloseIntegrationPlugin")?.addEventListener("click", () => pluginDialog.close());
  $("#btnCancelIntegrationPlugin")?.addEventListener("click", () => pluginDialog.close());
  pluginDialog.addEventListener("cancel", (event) => { event.preventDefault(); pluginDialog.close(); });
  // A backdrop click closes an untouched form; typed secrets, env rows and a
  // chosen file stay until the user cancels or finishes. Add, remove and clear
  // are marked where they mutate the draft; harmless buttons are not.
  const markAccountDirty = () => { accountDirty = true; };
  accountForm.addEventListener("input", markAccountDirty);
  accountForm.addEventListener("change", markAccountDirty);
  accountAddEnv.addEventListener("click", markAccountDirty);
  accountClear.addEventListener("click", markAccountDirty);
  closeOnBackdrop(accountDialog, () => { if (!accountDirty) closeAccount(); });
  closeOnBackdrop(pluginDialog, () => {
    if (!pluginUploading && !pluginFile.files?.length) pluginDialog.close();
  });
}