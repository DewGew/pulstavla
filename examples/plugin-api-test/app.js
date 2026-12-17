(() => {
  const BRIDGE_VERSION = 1;
  const capabilities = new Set();
  const pending = new Map();
  let connected = false;

  const $ = (selector) => document.querySelector(selector);
  const connection = $("#connection");
  const log = $("#log");

  function applyTheme(value) {
    document.documentElement.dataset.theme = value === "dark" ? "dark" : "light";
    document.documentElement.style.colorScheme = value === "dark" ? "dark" : "light";
  }

  function showLog(value) {
    if (log) log.textContent = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  }

  async function renderDashboardWidget(message) {
    if (message.mode !== "widget" || message.widget?.id !== "activity-summary") return false;
    document.body.classList.add("plugin-widget-mode");
    const main = document.querySelector("main");
    const title = document.createElement("h2");
    title.textContent = message.widget.label || "Aktivitetssammanfattning";
    const value = document.createElement("strong");
    value.className = "widget-count";
    value.textContent = "…";
    const detail = document.createElement("p");
    detail.className = "widget-detail";
    detail.textContent = "Hämtar aktiviteter…";
    const refresh = document.createElement("button");
    refresh.type = "button";
    refresh.textContent = "Uppdatera";
    const load = async () => {
      refresh.disabled = true;
      try {
        requireCapability("activities.read");
        const result = await request("activities.read");
        const count = Array.isArray(result.activities) ? result.activities.length : 0;
        value.textContent = String(count);
        detail.textContent = count === 1 ? "aktivitet" : "aktiviteter";
      } catch (error) {
        value.textContent = "–";
        detail.textContent = error.message;
      } finally {
        refresh.disabled = false;
      }
    };
    refresh.addEventListener("click", load);
    main.replaceChildren(title, value, detail, refresh);
    await load();
    return true;
  }

  function request(operation, payload) {
    return new Promise((resolve, reject) => {
      if (!connected) return reject(new Error("Pluginet är inte anslutet till Pulstavlan."));
      const id = `plugin-api-test-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const message = {
        namespace: "pulstavla",
        bridgeVersion: BRIDGE_VERSION,
        type: "api-request",
        operation,
        requestId: id,
      };
      if (payload !== undefined) message.payload = payload;
      pending.set(id, { resolve, reject, operation });
      window.parent.postMessage(message, "*");
      setTimeout(() => {
        const item = pending.get(id);
        if (!item) return;
        pending.delete(id);
        reject(new Error("Timeout: inget svar från Pulstavlan."));
      }, 25000);
    });
  }

  // Native dialogrutor blockeras av iframe-sandboxen; använd sidans egna kontroller.
  function confirmInPage(formElement, message) {
    return new Promise((resolve) => {
      formElement.querySelector(".inline-confirmation")?.remove();
      const panel = document.createElement("div");
      panel.className = "inline-confirmation";
      const text = document.createElement("p");
      text.textContent = message;
      const actions = document.createElement("div");
      actions.className = "confirmation-actions";
      const accept = document.createElement("button");
      accept.type = "button";
      accept.textContent = "Ja, fortsätt";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "secondary";
      cancel.textContent = "Avbryt";
      const finish = (value) => { panel.remove(); resolve(value); };
      accept.addEventListener("click", () => finish(true), { once: true });
      cancel.addEventListener("click", () => finish(false), { once: true });
      actions.append(accept, cancel);
      panel.append(text, actions);
      formElement.appendChild(panel);
      accept.focus();
    });
  }

  function validateForm(formElement) {
    formElement.querySelector(".form-error")?.remove();
    if (formElement.checkValidity()) return true;
    const invalid = formElement.querySelector(":invalid");
    const message = document.createElement("p");
    message.className = "form-error";
    message.textContent = "Fyll i alla obligatoriska fält korrekt innan du fortsätter.";
    formElement.appendChild(message);
    invalid?.focus();
    return false;
  }

  function requireCapability(operation) {
    if (!capabilities.has(`api.${operation}`)) {
      throw new Error(`Behörigheten ${operation} är inte godkänd för pluginet.`);
    }
  }

  async function call(operation, payload) {
    try {
      requireCapability(operation);
      const result = await request(operation, payload);
      showLog({ operation, ok: true, result });
      return result;
    } catch (error) {
      showLog({ operation, ok: false, error: error.message });
      throw error;
    }
  }

  function renderList(target, items, label) {
    const element = $(target);
    if (!Array.isArray(items) || !items.length) {
      element.textContent = "Inga poster returnerades.";
      return;
    }
    const list = document.createElement("ul");
    items.slice(0, 30).forEach((item) => {
      const li = document.createElement("li");
      li.textContent = label(item);
      list.appendChild(li);
    });
    element.replaceChildren(list);
    if (items.length > 30) {
      const more = document.createElement("p");
      more.textContent = `Visar 30 av ${items.length} poster.`;
      element.appendChild(more);
    }
  }

  function refreshCapabilities() {
    const target = $("#capabilities");
    target.replaceChildren();
    const names = [
      "activities.read", "activities.write", "orders.read",
      "documents.read", "documents.write",
      "measuring-tools.read", "measuring-tools.write",
    ];
    names.forEach((name) => {
      const chip = document.createElement("span");
      chip.className = `chip ${capabilities.has(`api.${name}`) ? "" : "denied"}`;
      chip.textContent = name;
      target.appendChild(chip);
    });
    document.querySelectorAll("[data-read],[data-write]").forEach((button) => {
      const operation = button.dataset.read || button.dataset.write;
      button.disabled = !capabilities.has(`api.${operation}`);
    });
  }

  window.addEventListener("message", (event) => {
    // Parent-sidan har normalt ursprungsdomän; det är plugin-iframe som skickar med origin "null".
    // Kontrollera därför avsändarfönstret, inte event.origin för init-meddelandet.
    if (event.source !== window.parent) return;
    const message = event.data;
    if (!message || message.namespace !== "pulstavla" || message.bridgeVersion !== BRIDGE_VERSION) return;

    if (message.type === "theme-change") {
      applyTheme(message.theme);
      return;
    }

    if (message.type === "init") {
      applyTheme(message.theme);
      connected = true;
      capabilities.clear();
      (Array.isArray(message.capabilities) ? message.capabilities : []).forEach((item) => capabilities.add(item));
      connection.textContent = `Ansluten · API ${message.plugin?.apiVersion ?? "?"}`;
      connection.className = "status ready";
      refreshCapabilities();
      showLog({ connected: true, plugin: message.plugin, capabilities: [...capabilities] });
      if (message.mode === "widget") {
        void renderDashboardWidget(message);
      }
      return;
    }

    if (message.type === "api-response" && pending.has(message.requestId)) {
      const item = pending.get(message.requestId);
      pending.delete(message.requestId);
      if (message.error) item.reject(new Error(message.error.message || message.error.code || "API-fel"));
      else item.resolve(message.result);
    }
  });

  window.parent.postMessage({
    namespace: "pulstavla",
    bridgeVersion: BRIDGE_VERSION,
    type: "ready",
    apiVersion: 1,
  }, "*");

  document.querySelectorAll("[data-read]").forEach((button) => {
    button.addEventListener("click", async () => {
      const operation = button.dataset.read;
      button.disabled = true;
      try {
        const result = await call(operation);
        if (operation === "activities.read") {
          renderList("#activities", result.activities, (item) => `#${item.id} · ${item.title} · ${item.responsible || "Ingen ansvarig"}`);
        } else if (operation === "orders.read") {
          renderList("#orders", result.orders, (item) => `${item.orderNumber} · ${item.customerName} · ${item.description}`);
        } else if (operation === "documents.read") {
          renderList("#documents", result.documents, (item) => `${item.documentNumber} · ${item.title} · ${item.status}`);
          const select = $('#document-form select[name="fileName"]');
          select.replaceChildren(new Option("Välj befintlig fil", ""));
          (result.availableFiles || []).forEach((name) => select.add(new Option(name, name)));
          $('#document-form button[data-write="documents.write"]').disabled = !result.availableFiles?.length || !capabilities.has("api.documents.write");
        } else if (operation === "measuring-tools.read") {
          renderList("#tools", result.tools, (item) => `${item.toolNumber} · ${item.type} · ${item.description}`);
        }
      } catch (error) {
        const target = operation === "activities.read" ? "#activities" : operation === "orders.read" ? "#orders" : operation === "documents.read" ? "#documents" : "#tools";
        $(target).textContent = error.message;
      } finally {
        refreshCapabilities();
      }
    });
  });

  $('#activity-form button[data-write="activities.write"]').addEventListener("click", async () => {
    const formElement = $("#activity-form");
    if (!validateForm(formElement)) return;
    const form = new FormData(formElement);
    if (!(await confirmInPage(formElement, "Skapa en riktig aktivitet i Pulstavlan?"))) return;
    try {
      const result = await call("activities.write", {
        action: "create",
        title: form.get("title"),
        responsible: form.get("responsible"),
        description: form.get("description"),
      });
      $("#activities").textContent = `Aktivitet skapad: ${result.activity?.id || ""} · ${result.activity?.title || ""}`;
    } catch (error) { $("#activities").textContent = error.message; }
  });

  $('#document-form button[data-write="documents.write"]').addEventListener("click", async () => {
    const formElement = $("#document-form");
    if (!validateForm(formElement)) return;
    const form = new FormData(formElement);
    if (!form.get("fileName")) return;
    if (!(await confirmInPage(formElement, `Registrera filen "${form.get("fileName")}" som ett styrt dokument? Detta skapar en riktig dokumentpost.`))) return;
    try {
      const result = await call("documents.write", Object.fromEntries(form.entries()));
      $("#documents").textContent = `Dokument registrerat: ${result.document?.documentNumber || ""} · ${result.document?.title || ""}`;
    } catch (error) { $("#documents").textContent = error.message; }
  });

  $('#tool-form button[data-write="measuring-tools.write"]').addEventListener("click", async () => {
    const formElement = $("#tool-form");
    if (!validateForm(formElement)) return;
    const form = new FormData(formElement);
    const payload = Object.fromEntries(form.entries());
    payload.controlInterval = Number(payload.controlInterval);
    if (!(await confirmInPage(formElement, `Skapa mätverktyget "${payload.toolNumber}" i Pulstavlan? Detta skapar en riktig verktygspost.`))) return;
    try {
      const result = await call("measuring-tools.write", { action: "create", ...payload });
      $("#tools").textContent = `Mätverktyg skapat: ${result.toolNumber || payload.toolNumber}`;
    } catch (error) { $("#tools").textContent = error.message; }
  });
})();
