(() => {
  const BRIDGE_VERSION = 1;
  const pending = new Map();
  const categories = [
    ["POL", "Policy och mål"], ["KM", "Kvalitetsmanual"],
    ["PRO", "Processbeskrivningar"], ["RUT", "Rutiner"],
    ["INS", "Instruktioner"], ["SPE", "Specifikationer"],
    ["PLA", "Planer"], ["MAL", "Mallar och formulär"],
    ["ORG", "Organisation och roller"], ["EXT", "Externa dokument"]
  ];
  let connected = false;
  let documents = [];

  const $ = (selector) => document.querySelector(selector);
  const connection = $("#connection");
  const notice = $("#notice");
  const list = $("#documents");

  function request(operation) {
    return new Promise((resolve, reject) => {
      if (!connected) return reject(new Error("Pluginet är inte anslutet till Pulstavlan."));
      const requestId = "document-control-" + Date.now() + "-" + Math.random().toString(16).slice(2);
      pending.set(requestId, { resolve, reject });
      window.parent.postMessage({
        namespace: "pulstavla", bridgeVersion: BRIDGE_VERSION,
        type: "api-request", operation, requestId
      }, "*");
      setTimeout(() => {
        const item = pending.get(requestId);
        if (!item) return;
        pending.delete(requestId);
        reject(new Error("Pulstavlan svarade inte inom tidsgränsen."));
      }, 20000);
    });
  }

  function categoryCode(value) {
    return value && typeof value === "object" ? value.code || "" : String(value || "");
  }

  function categoryLabel(value) {
    const code = categoryCode(value);
    const match = categories.find(([item]) => item === code);
    return match ? code + " · " + match[1] : code || "Ej kategoriserad";
  }

  function statusLabel(status) {
    return ({
      published: "Publicerad",
      "in-review": "Under granskning",
      "awaiting-approval": "Väntar på godkännande",
      "needs-review": "Behöver bearbetas",
      archived: "Arkiverad",
      deleted: "Borttagen"
    })[status] || "Utkast / ej publicerad";
  }

  function safeText(value, fallback = "—") {
    return value === undefined || value === null || value === "" ? fallback : String(value);
  }

  function render() {
    const query = $("#search").value.trim().toLocaleLowerCase("sv");
    const selectedCategory = $("#category").value;
    const selectedStatus = $("#status").value;
    const visible = documents.filter((doc) => {
      const code = categoryCode(doc.category);
      const searchable = [doc.documentNumber, doc.title, categoryLabel(doc.category), doc.owner, doc.description, doc.fileName]
        .map((value) => String(value || "").toLocaleLowerCase("sv")).join(" ");
      const statusMatches = !selectedStatus ||
        (selectedStatus === "draft" ? !["published", "in-review", "awaiting-approval", "needs-review", "archived"].includes(doc.status) : doc.status === selectedStatus);
      return (!query || searchable.includes(query)) &&
        (!selectedCategory || code === selectedCategory) && statusMatches;
    });

    $("#result-count").textContent = visible.length + " av " + documents.length;
    list.replaceChildren();
    if (!visible.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = documents.length ? "Inga dokument matchar filtreringen." : "Dokumentregistret är tomt.";
      list.appendChild(empty);
      return;
    }

    visible.forEach((doc) => {
      const card = document.createElement("article");
      card.className = "document-card";
      const main = document.createElement("div");
      main.className = "document-main";
      const number = document.createElement("span");
      number.className = "document-number";
      number.textContent = safeText(doc.documentNumber, "Utan dokumentnummer");
      const title = document.createElement("h3");
      title.textContent = safeText(doc.title, "Namnlöst dokument");
      const meta = document.createElement("p");
      meta.className = "meta";
      meta.textContent = [categoryLabel(doc.category), "Ansvarig: " + safeText(doc.owner), "Revision: " + safeText(doc.publishedRevision || doc.revision, "00")].join(" · ");
      const file = document.createElement("p");
      file.className = "file";
      file.textContent = "Fil: " + safeText(doc.originalFileName || doc.fileName);
      main.append(number, title, meta, file);

      const status = document.createElement("span");
      status.className = "status status-" + String(doc.status || "draft").replace(/[^a-z-]/g, "");
      status.textContent = statusLabel(doc.status);
      card.append(main, status);
      list.appendChild(card);
    });
  }

  function updateSummary() {
    $("#total").textContent = documents.length;
    $("#published").textContent = documents.filter((doc) => doc.status === "published").length;
    $("#review").textContent = documents.filter((doc) => ["in-review", "awaiting-approval", "needs-review"].includes(doc.status)).length;
    $("#archived").textContent = documents.filter((doc) => doc.status === "archived").length;
  }

  function populateCategories() {
    const select = $("#category");
    const selected = select.value;
    select.replaceChildren(new Option("Alla kategorier", ""));
    const used = new Set(documents.map((doc) => categoryCode(doc.category)).filter(Boolean));
    categories.filter(([code]) => used.has(code)).forEach(([code, label]) => {
      select.add(new Option(code + " · " + label, code));
    });
    if ([...select.options].some((option) => option.value === selected)) select.value = selected;
  }

  async function loadDocuments() {
    $("#refresh").disabled = true;
    notice.textContent = "Hämtar dokumentregistret…";
    notice.className = "notice";
    try {
      const result = await request("documents.read");
      documents = Array.isArray(result?.documents) ? result.documents.filter((doc) => doc.status !== "deleted") : [];
      populateCategories();
      updateSummary();
      render();
      notice.textContent = "Dokumentregistret är uppdaterat.";
      notice.className = "notice success";
    } catch (error) {
      notice.textContent = error.message || "Kunde inte läsa dokumentregistret.";
      notice.className = "notice error";
    } finally {
      $("#refresh").disabled = !connected;
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const message = event.data;
    if (!message || message.namespace !== "pulstavla" || message.bridgeVersion !== BRIDGE_VERSION) return;

    if (message.type === "init") {
      const granted = Array.isArray(message.capabilities) && message.capabilities.includes("api.documents.read");
      connected = true;
      connection.textContent = granted ? "Ansluten · Läsbehörighet aktiv" : "Ansluten · Behörighet saknas";
      connection.className = "connection " + (granted ? "connected" : "disconnected");
      $("#refresh").disabled = !granted;
      if (granted) loadDocuments();
      else {
        notice.textContent = "Superadministratören behöver godkänna behörigheten documents.read för pluginet.";
        notice.className = "notice error";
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

  $("#search").addEventListener("input", render);
  $("#category").addEventListener("change", render);
  $("#status").addEventListener("change", render);
  $("#refresh").addEventListener("click", loadDocuments);

  window.parent.postMessage({
    namespace: "pulstavla", bridgeVersion: BRIDGE_VERSION,
    type: "ready", apiVersion: 1
  }, "*");
})();