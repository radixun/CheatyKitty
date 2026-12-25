// The renderer receives only connection metadata. Keys go to the main process on Save.
window.createProviderPicker = function createProviderPicker(api, leaveCapture) {
  const $ = id => document.getElementById(id);
  const local = { id: "codex", name: "Codex CLI", kind: "codex" };
  const presets = {
    go: ["OpenCode Go", "https://opencode.ai/inference/go", "bearer"],
    openai: ["OpenAI", "https://api.openai.com/v1", "bearer"],
    responses: ["OpenAI Responses", "https://api.openai.com/v1", "bearer"],
    anthropic: ["Anthropic", "https://api.anthropic.com/v1", "x-api-key"],
    gemini: ["Google Gemini", "https://generativelanguage.googleapis.com/v1beta", "x-goog-api-key"]
  };
  const providers = new Map([[local.id, local]]);
  const catalogs = new Map();
  const recent = new Map();
  const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
  const testInfo = "No test yet. A test sends a short text request and can use your allowance.";
  let current = "codex";
  let saved = current;
  let editing;
  let testing = 0;
  let diagnosing = 0;
  let storeError = "";
  let confirming = "";
  let returnTo;
  const model = () => $("modelId").value.trim();
  const cli = () => current === local.id;
  const message = error => String(error?.message || "Request failed.").replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
  const matches = () => catalogs.get(current)?.items ?? [];

  function showTab(tab, focus = true) {
    if (!$("providerEditor").hidden && tab !== $("connectionsTab")) return;
    if (!$("capturePanel").hidden && tab !== $("captureTab")) leaveCapture();
    for (const item of tabs) {
      const selected = tab === item;
      item.setAttribute("aria-selected", String(selected));
      item.tabIndex = selected ? 0 : -1;
      $(item.getAttribute("aria-controls")).hidden = !selected;
    }
    document.querySelector(".settings-content").scrollTop = 0;
    if (focus) tab.focus();
  }
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => showTab(tab));
    tab.addEventListener("keydown", event => {
      const position = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (position === undefined) return;
      event.preventDefault();
      showTab(tabs[(position + tabs.length) % tabs.length]);
    });
  });
  function clearTest() {
    testing++;
    $("testButton").disabled = false;
    $("modelStatus").textContent = testInfo;
    $("modelStatus").dataset.state = "";
    $("saveDiagnostic").removeAttribute("role");
    $("saveDiagnostic").textContent = "";
  }

  function canSendImage(p, id, entries) {
    if (p?.kind === "gemini") id = id.replace(/^models\//, "");
    if ($("textOnly").checked || !p || p.images === "text" || /^(gpt-5\.3-codex-spark|5\.3 codex spark)$/i.test(id)) return false;
    const known = entries.filter(item => item.model === id && item.modalitiesKnown !== false);
    return known.length ? known.every(item => item.inputModalities.includes("image")) : p.kind === "codex" || p.images === "image";
  }

  function details() {
    const p = providers.get(current);
    const entry = matches().find(item => item.model === model());
    $("codexOptions").hidden = !cli();
    $("reasoningSuggestions").replaceChildren(...(entry?.reasoningEfforts || []).map(x => new Option(x.description, x.effort)));
    $("fastHelp").textContent = "Requests faster service. Usage can increase. The test cannot confirm the tier.";
    const image = canSendImage(p, model(), matches());
    const catalog = catalogs.get(current);
    const uncertain = !$("textOnly").checked && p?.images !== "text" && (!catalog || catalog.loading || catalog.error);
    $("captureInputHelp").textContent = !p ? "Select an available connection." : !model() ? "Select a model below or enter its exact ID."
      : uncertain ? "Model capabilities are unconfirmed. Select “Send only OCR text” to prevent image upload."
      : image ? p.name + " can receive the screenshot and OCR text."
      : p.name + " receives only text. If local OCR fails, the request stops.";
    $("testButton").disabled = !model() || !p || $("testButton").dataset.running === String(testing);
    $("modelSuggestions").replaceChildren(...matches().map(item => new Option(item.displayName, item.model)));
  }

  function redraw() {
    const query = $("modelSearch").value.trim().toLowerCase();
    const list = $("modelList");
    const previous = list.contains(document.activeElement) ? document.activeElement?.dataset.identity : "";
    const fragment = document.createDocumentFragment();
    let first, selected, focused;
    let count = 0, pending = 0;
    const errors = [];
    for (const p of providers.values()) {
      const catalog = catalogs.get(p.id);
      if (catalog?.loading) pending++;
      if (catalog?.error) errors.push(p.name + " · " + catalog.error);
      for (const item of catalog?.items || []) {
        if (query && ![p.name, item.model, item.displayName].join(" ").toLowerCase().includes(query)) continue;
        count++;
        const row = document.createElement("button");
        row.type = "button";
        row.setAttribute("role", "option");
        row.tabIndex = -1;
        row.dataset.identity = JSON.stringify([p.id, item.model]);
        const active = p.id === current && item.model === model();
        row.setAttribute("aria-selected", String(active));
        if (active) selected = row;
        if (previous === row.dataset.identity) focused = row;
        first ??= row;
        const input = canSendImage(p, item.model, [item]) ? "Image + OCR" : "OCR text";
        for (const text of [item.model, p.name, input]) {
          const label = document.createElement("span");
          label.textContent = text;
          row.append(label);
        }
        row.title = [item.displayName, item.model, p.name, input].join(" · ");
        row.addEventListener("click", () => select(p.id, item.model, true));
        fragment.append(row);
      }
    }
    const target = focused || selected || first;
    if (target) target.tabIndex = 0;
    list.replaceChildren(fragment);
    list.hidden = !count;
    if (focused && !list.hidden) focused.focus({ preventScroll: true });
    else if (selected) list.scrollTop = Math.max(0, selected.offsetTop - 38);
    else list.scrollTop = 0;
    $("modelCatalogStatus").textContent = (count ? count + (count === 1 ? " model" : " models") : query ? "No matching models." : pending ? "Loading models…" : "No models listed. Enter a model ID above.")
      + (pending && count ? " · Refreshing…" : "");
    $("catalogErrors").textContent = [storeError, ...errors].filter(Boolean).join("\n");
  }

  function select(id, next, fromList = false) {
    if (providers.has(current) && model()) recent.set(current, model());
    current = id;
    $("providerId").value = id;
    $("modelId").value = next ?? recent.get(id) ?? "";
    clearTest();
    details();
    redraw();
    const row = $("modelList").querySelector('[aria-selected="true"]');
    if (fromList && row) { row.focus({ preventScroll: true }); row.scrollIntoView({ block: "nearest" }); }
  }

  async function refresh(p) {
    const old = catalogs.get(p.id);
    const job = { loading: true, items: old?.items || [] };
    catalogs.set(p.id, job);
    details(); redraw();
    try {
      const result = await (p.id === local.id ? api.listModels($("codexPath").value.trim()) : api.providerModels(p.id));
      if (catalogs.get(p.id) !== job) return;
      job.items = result;
    } catch (error) {
      if (catalogs.get(p.id) !== job) return;
      job.error = message(error) + " Enter an ID manually or retry.";
    } finally {
      if (catalogs.get(p.id) === job) { job.loading = false; details(); redraw(); }
    }
  }

  function connections() {
    const options = [...providers.values()].map(item => new Option(item.name, item.id));
    if (!providers.has(current)) options.unshift(new Option("Unavailable", current));
    $("providerId").replaceChildren(...options);
    $("providerId").value = current;
    const rows = [];
    for (const p of providers.values()) {
      const row = document.createElement("div");
      row.className = "provider-row";
      const info = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = p.name + (saved === p.id ? " · Active" : "");
      const descriptor = document.createElement("span");
      descriptor.className = "helper";
      descriptor.textContent = p.kind === "codex" ? "Local executable" : p.baseUrl;
      info.append(title, descriptor);
      row.append(info);
      function action(label, run) {
        const button = document.createElement("button");
        button.className = "secondary";
        button.textContent = label;
        button.setAttribute("aria-label", label + " " + p.name);
        button.addEventListener("click", run);
        row.append(button);
      }
      if (confirming === p.id) {
        descriptor.textContent = "Remove this connection and its saved key?";
        action("Cancel", () => { confirming = ""; connections(); $("addProvider").focus(); });
        action("Remove", async () => {
          try {
            await api.removeProvider(p.id);
            providers.delete(p.id); catalogs.delete(p.id); recent.delete(p.id);
            if (current === p.id) select(saved);
            confirming = ""; connections(); redraw(); $("addProvider").focus();
          } catch (error) { $("saveDiagnostic").textContent = message(error); }
        });
      } else {
        action("Use", () => {
          $("modelSearch").value = "";
          if (current !== p.id) select(p.id);
          else redraw();
          showTab($("modelsTab")); $("modelId").focus();
        });
        if (p.kind !== "codex") {
          action("Edit", () => editor(p));
          action("Remove", () => {
            if (saved === p.id) {
              $("saveDiagnostic").textContent = "Save a different model and provider before you remove this connection."; return;
            }
            confirming = p.id;
            connections();
            $("connectionsList").querySelector('[aria-label^="Cancel "]')?.focus();
          });
        }
      }
      rows.push(row);
    }
    $("connectionsList").replaceChildren(...rows);
  }

  function preset() {
    const kind = $("providerKind").value;
    const [name, url, auth] = presets[kind];
    const go = kind === "go";
    $("goHelp").hidden = !go;
    $("baseUrl").readOnly = go;
    $("urlHelp").hidden = go;
    $("providerAuth").disabled = go;
    $("providerName").value = name;
    $("baseUrl").value = url;
    $("providerAuth").value = auth;
    $("providerKey").value = "";
    $("imagePolicy").value = "auto";
    keyState();
  }
  function keyState() {
    const skip = $("providerAuth").value === "none";
    const keep = editing && editing.baseUrl === $("baseUrl").value.trim().replace(/\/$/, "") &&
      editing.auth === $("providerAuth").value && editing.kind === $("providerKind").value;
    $("keyField").hidden = skip;
    if (skip) $("providerKey").value = "";
    $("providerKey").required = !skip && !keep;
    $("providerKey").placeholder = keep ? "Leave empty to keep the saved key" : "Enter an API key";
  }
  function closeEditor() {
    editing = undefined;
    $("providerKey").value = "";
    $("providerEditor").hidden = true;
    $("providerHome").hidden = false;
    $("saveButton").disabled = false;
    tabs.forEach(tab => { tab.disabled = false; });
  }
  function editor(item) {
    returnTo = $("modelsPanel").hidden ? $("connectionsTab") : $("modelsTab");
    showTab($("connectionsTab"));
    editing = item;
    $("editorTitle").textContent = item ? "Edit provider" : "Add provider";
    $("providerKind").value = item?.kind || "go";
    preset();
    if (item) {
      $("providerName").value = item.name; $("baseUrl").value = item.baseUrl;
      $("providerAuth").value = item.auth; $("imagePolicy").value = item.images;
      keyState();
    }
    $("saveDiagnostic").textContent = editing?.id === saved ? "Saving changes the active connection immediately and pauses Auto." : "Connections are saved separately.";
    $("editorMessage").textContent = "";
    $("providerHome").hidden = true;
    $("providerEditor").hidden = false;
    $("saveButton").disabled = true;
    tabs.forEach(tab => { tab.disabled = tab !== $("connectionsTab"); });
    $("providerKind").focus();
  }
  function cancelEditor() {
    if ($("providerEditor").hidden) return false;
    if ($("saveProvider").disabled) return true;
    closeEditor(); showTab(returnTo);
    $("saveDiagnostic").textContent = "";
    $(returnTo === $("modelsTab") ? "addShortcut" : "addProvider").focus();
    return true;
  }
  $("providerEditor").addEventListener("submit", async event => {
    event.preventDefault();
    if ($("saveProvider").disabled) return;
    $("saveProvider").disabled = true;
    $("closeSettings").disabled = true;
    $("providerEditor").inert = true;
    try {
      const profile = await api.saveProvider({
        id: editing?.id, name: $("providerName").value, baseUrl: $("baseUrl").value,
        auth: $("providerAuth").value, kind: $("providerKind").value,
        images: $("imagePolicy").value, apiKey: $("providerKey").value.trim()
      });
      const keepModel = editing && current === profile.id;
      catalogs.delete(profile.id);
      providers.set(profile.id, profile);
      closeEditor();
      confirming = "";
      connections();
      $("modelSearch").value = "";
      select(profile.id, keepModel ? model() : undefined);
      showTab($("modelsTab"));
      $("modelSearch").focus();
      $("modelSearch").select();
      $("saveDiagnostic").textContent = saved === profile.id
        ? "Active connection updated. The saved model still applies."
        : "Connection saved. Select a model and save settings.";
      void refresh(profile);
    } catch (error) {
      const keyCleared = !!$("providerKey").value;
      if (keyCleared) {
        $("providerKey").required = true;
        $("providerKey").placeholder = "Enter the key again";
      }
      $("editorMessage").textContent = message(error) + (keyCleared ? " Enter the key again." : "");
    } finally {
      $("providerKey").value = "";
      $("providerEditor").inert = false;
      $("saveProvider").disabled = false;
      $("closeSettings").disabled = false;
    }
  });
  $("addProvider").addEventListener("click", () => editor());
  $("addShortcut").addEventListener("click", () => editor());
  $("cancelProvider").addEventListener("click", cancelEditor);
  $("providerKind").addEventListener("change", preset);
  $("providerAuth").addEventListener("change", () => { $("providerKey").value = ""; keyState(); });
  $("baseUrl").addEventListener("input", () => { $("providerKey").value = ""; keyState(); });
  $("refreshModels").addEventListener("click", () => { for (const p of providers.values()) void refresh(p); });
  $("providerId").addEventListener("change", () => {
    $("modelSearch").value = "";
    select($("providerId").value);
  });
  $("modelSearch").addEventListener("input", redraw);
  $("modelSearch").addEventListener("keydown", event => {
    if (event.key === "ArrowDown" || event.key === "Enter") {
      event.preventDefault();
      $("modelList").querySelector("button")?.focus();
    }
  });
  $("modelList").addEventListener("keydown", event => {
    const row = event.target;
    if (event.key === "Enter") { event.preventDefault(); row.click(); return; }
    const next = { ArrowDown: row.nextElementSibling, ArrowUp: row.previousElementSibling,
      Home: row.parentElement.firstElementChild, End: row.parentElement.lastElementChild }[event.key];
    if (next !== undefined) { event.preventDefault(); next?.focus(); }
  });
  $("modelId").addEventListener("input", () => { clearTest(); details(); redraw(); });
  $("textOnly").addEventListener("change", () => { details(); redraw(); });
  for (const id of ["reasoningEffort", "fastMode"]) $(id).addEventListener("input", clearTest);

  $("testButton").addEventListener("click", async () => {
    if (!model() || (cli() && !$("reasoningEffort").value.trim())) {
      $("modelStatus").textContent = "Enter the model ID and reasoning effort."; return;
    }
    const epoch = ++testing;
    $("testButton").dataset.running = String(epoch);
    $("testButton").disabled = true;
    $("modelStatus").textContent = "Testing the selected model…";
    try {
      const result = await (cli() ? api.testCodex($("codexPath").value.trim(), model(), $("reasoningEffort").value.trim(), $("fastMode").checked)
        : api.testProvider(current, model()));
      if (epoch !== testing) return;
      $("modelStatus").dataset.state = result.connectionStatus === "connected" ? "ok" : "error";
      $("modelStatus").textContent = result.message;
    } catch (error) {
      if (epoch === testing) { $("modelStatus").dataset.state = "error"; $("modelStatus").textContent = message(error); }
    } finally { if (epoch === testing) { delete $("testButton").dataset.running; details(); } }
  });

  function resetPath() {
    diagnosing++;
    catalogs.delete(local.id);
    clearTest();
    details(); redraw();
    $("codexDiagnostic").dataset.status = "idle";
    for (const id of ["activePath", "sourceStatus", "cliVersion", "authStatus", "diagnosticMessage", "connectionStatus"]) $(id).textContent = "—";
  }
  async function inspect() {
    resetPath();
    const epoch = diagnosing;
    $("activePath").textContent = "Checking…";
    try {
      const r = await api.inspectCodex($("codexPath").value.trim());
      if (epoch !== diagnosing) return;
      $("codexDiagnostic").dataset.status = r.status;
      $("activePath").textContent = r.resolvedPath || "No executable found";
      $("sourceStatus").textContent = r.source;
      $("cliVersion").textContent = r.version;
      $("authStatus").textContent = r.authStatus;
      $("connectionStatus").textContent = r.connectionStatus;
      $("diagnosticMessage").textContent = r.message;
      if (r.status === "ready") void refresh(local);
      else { catalogs.set(local.id, { error: r.message }); details(); redraw(); }
    } catch (error) {
      if (epoch === diagnosing) $("activePath").textContent = "Diagnostic failed";
    }
  }
  $("codexPath").addEventListener("input", resetPath);
  $("codexPath").addEventListener("change", inspect);
  $("detectButton").addEventListener("click", () => { $("codexPath").value = ""; void inspect(); });
  $("browseButton").addEventListener("click", async () => {
    const selected = await api.chooseCodex();
    if (selected) { $("codexPath").value = selected; await inspect(); }
  });

  return {
    async init(settings) {
      saved = current = settings.providerId || local.id;
      for (const [id, value] of Object.entries(settings.recentModels || {})) recent.set(id, value);
      recent.set(saved, settings.model);
      try {
        for (const p of await api.providers()) providers.set(p.id, p);
      } catch (error) { storeError = message(error); }
      connections();
      select(current, settings.model);
      void inspect();
      if (!providers.has(current)) $("saveDiagnostic").textContent = "Connection unavailable. Select a provider and save settings.";
      for (const p of providers.values()) if (p.id !== local.id) void refresh(p);
    },
    cancelEditor, cli,
    escape() {
      if (cancelEditor()) return true;
      if (document.activeElement?.closest("#modelList, #modelSearch")) {
        $("modelSearch").value = ""; redraw(); $("modelId").focus(); return true;
      }
      return false;
    },
    showModels: () => showTab($("modelsTab")),
    showCapture: () => showTab($("captureTab")),
    selection() {
      recent.set(current, model());
      return { providerId: current, recentModels: Object.fromEntries([...recent].filter(([id]) => providers.has(id))) };
    },
    saved() { saved = current; connections(); }
  };
};
