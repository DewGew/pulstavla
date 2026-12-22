(() => {
  "use strict";
  const BRIDGE_VERSION = 1;
  const $ = (selector) => document.querySelector(selector);
  const pending = new Map();
  let requestSequence = 0;
  let records = [];
  let users = [];
  let currentUser = null;
  let canRead = false;
  let canWrite = false;
  let isAdmin = false;
  let activeRecord = null;
  let pdfBranding = { settings: {}, logoDataUrl: null, logoAspect: 1 };

  function applyTheme(value) {
    const theme = value === "dark" ? "dark" : "light";
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
  }

  function setNotice(message, type = "") {
    const node = $("#notice");
    node.textContent = message;
    node.className = "notice" + (type ? " " + type : "");
  }

  function request(operation, payload) {
    const requestId = "avv-" + (++requestSequence) + "-" + Date.now();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error("Pulstavlan svarade inte inom tidsgränsen."));
      }, 60000);
      pending.set(requestId, {
        resolve: (value) => { clearTimeout(timeout); resolve(value); },
        reject: (error) => { clearTimeout(timeout); reject(error); }
      });
      const message = { namespace: "pulstavla", bridgeVersion: BRIDGE_VERSION, type: "api-request", requestId, operation };
      if (payload !== undefined) message.payload = payload;
      window.parent.postMessage(message, "*");
    });
  }

  function openModal(id) {
    const modal = document.getElementById(id);
    if (!modal) return;
    modal.hidden = false;
    document.body.classList.add("modal-open");
    modal.querySelector("input,select,textarea,button")?.focus();
  }

  function closeModal(id) {
    const modal = document.getElementById(id);
    if (!modal) return;
    modal.hidden = true;
    if ($("#create-modal").hidden && $("#detail-modal").hidden) document.body.classList.remove("modal-open");
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function statusLabel(status) {
    return ({
      new: "Ny", investigating: "Under utredning", action: "Åtgärd pågår",
      "awaiting-approval": "Väntar på godkännande", closed: "Avslutad"
    })[status] || "Ny";
  }

  function severityLabel(severity) {
    return ({ low: "Låg", medium: "Medel", high: "Hög", critical: "Kritisk" })[severity] || "Medel";
  }

  function formatDate(value, dateOnly = false) {
    if (!value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return dateOnly ? date.toLocaleDateString("sv-SE") : date.toLocaleString("sv-SE");
  }

async function initializeWidget() {
    const root = document.createElement("section");
    root.id = "widget-root";
    root.className = "widget kpi-widget av-widget";
    root.innerHTML = `
      <div class="av-widget-heading">
        <div>
          <p class="eyebrow">KVALITETSÖVERSIKT</p>
          <h2>Avvikelsehantering</h2>
        </div>
        <button id="widget-refresh" class="button-secondary" type="button" aria-label="Uppdatera">↻</button>
      </div>
      <div class="av-widget-grid">
        <div class="av-widget-stat"><strong id="widget-open">—</strong><span>Öppna</span></div>
        <div class="av-widget-stat"><strong id="widget-investigating">—</strong><span>Under utredning</span></div>
        <div class="av-widget-stat"><strong id="widget-approval">—</strong><span>Väntar godkännande</span></div>
        <div class="av-widget-stat overdue"><strong id="widget-overdue">—</strong><span>Försenade</span></div>
      </div>
      <p id="widget-message" class="av-widget-message">Hämtar avvikelser…</p>
    `;
    document.querySelector(".app")?.prepend(root);
    document.body.classList.add("widget-mode");
    $("#widget-refresh").addEventListener("click", loadWidgetData);
    await loadWidgetData();
}

  async function loadWidgetData() {
    const refresh = $("#widget-refresh");
    if (refresh) refresh.disabled = true;
    try {
      const result = await request("nonconformities.read");
      const items = Array.isArray(result.records) ? result.records : [];
      const open = items.filter((item) => item.status !== "closed");
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const overdue = open.filter((item) => item.dueDate && new Date(item.dueDate + "T00:00:00").getTime() < today.getTime());
      $("#widget-open").textContent = open.length;
      $("#widget-investigating").textContent = items.filter((item) => item.status === "investigating").length;
      $("#widget-approval").textContent = items.filter((item) => item.status === "awaiting-approval").length;
      $("#widget-overdue").textContent = overdue.length;
      $("#widget-message").textContent = items.length ? "Uppdaterad " + new Date().toLocaleTimeString("sv-SE", { hour: "2-digit", minute: "2-digit" }) + "" : "Inga avvikelser registrerade.";
    } catch (error) {
      $("#widget-message").textContent = error.message || "Kunde inte läsa avvikelser.";
    } finally {
      if (refresh) refresh.disabled = false;
    }
  }

  function updateSummary() {
    $("#total").textContent = records.length;
    $("#open").textContent = records.filter((record) => record.status !== "closed").length;
    $("#approval").textContent = records.filter((record) => record.status === "awaiting-approval").length;
    $("#closed").textContent = records.filter((record) => record.status === "closed").length;
  }

  function renderRecords() {
    const container = $("#records");
    container.replaceChildren();
    const search = $("#search").value.trim().toLocaleLowerCase("sv-SE");
    const status = $("#status-filter").value;
    const severity = $("#severity-filter").value;
    const filtered = records.filter((record) => {
      if (status && record.status !== status) return false;
      if (severity && record.severity !== severity) return false;
      const haystack = [record.number, record.title, record.description, record.customer, record.orderNumber, record.articleNumber, record.responsibleName]
        .join(" ").toLocaleLowerCase("sv-SE");
      return !search || haystack.includes(search);
    });
    $("#result-count").textContent = filtered.length + " av " + records.length + " avvikelser";
    if (!filtered.length) {
      container.appendChild(element("div", "empty", records.length ? "Inga avvikelser matchar filtret." : "Det finns inga registrerade avvikelser ännu."));
      return;
    }
    filtered.forEach((record) => {
      const card = element("article", "record-card");
      const main = element("div", "record-main");
      main.appendChild(element("div", "record-number", record.number));
      main.appendChild(element("h3", "", record.title));
      const meta = element("div", "record-meta");
      if (record.customer) meta.appendChild(element("span", "", "Kund: " + record.customer));
      if (record.orderNumber) meta.appendChild(element("span", "", "Order: " + record.orderNumber));
      if (record.articleNumber) meta.appendChild(element("span", "", "Artikel: " + record.articleNumber));
      meta.appendChild(element("span", "", "Ansvarig: " + (record.responsibleName || "Ej tilldelad")));
      if (record.dueDate) meta.appendChild(element("span", "", "Senast: " + formatDate(record.dueDate, true)));
      main.appendChild(meta);
      const side = element("div", "record-side");
      side.appendChild(element("span", "pill " + record.status, statusLabel(record.status)));
      side.appendChild(element("span", "pill " + record.severity, severityLabel(record.severity)));
      const open = element("button", "button-secondary", "Öppna");
      open.type = "button";
      open.addEventListener("click", () => openDetail(record.id));
      side.appendChild(open);
      card.append(main, side);
      container.appendChild(card);
    });
  }

  async function loadRecords() {
    if (!canRead) return;
    try {
      const result = await request("nonconformities.read");
      records = Array.isArray(result.records) ? result.records : [];
      updateSummary();
      renderRecords();
      if (activeRecord) {
        const updated = records.find((item) => item.id === activeRecord.id);
        if (updated) activeRecord = updated;
      }
    } catch (error) {
      setNotice(error.message || "Kunde inte läsa avvikelser.", "error");
    }
  }

  async function loadUsers() {
    if (!canWrite) return;
    try {
      const result = await request("nonconformities.users.read");
      users = Array.isArray(result.users) ? result.users : [];
    } catch (error) {
      setNotice("Användarlistan kunde inte hämtas: " + error.message, "error");
    }
  }

  function populateProposedResponsible() {
    const select = $("#new-responsible");
    select.replaceChildren(new Option("Välj användare (valfritt)", ""));
    users.forEach((user) => {
      const option = new Option(user.name + " · " + user.role, user.id);
      option.dataset.name = user.name || user.username || "";
      select.add(option);
    });
  }

  async function createRecord() {
    const fields = {
      title: $("#new-title").value.trim(),
      description: $("#new-description").value.trim(),
      category: $("#new-category").value,
      severity: $("#new-severity").value,
      customer: $("#new-customer").value.trim(),
      orderNumber: $("#new-order").value.trim(),
      articleNumber: $("#new-article").value.trim(),
      responsibleName: $("#new-responsible").selectedOptions[0]?.dataset.name || "",
      dueDate: $("#new-due").value
    };
    if (!fields.title || !fields.description || !fields.category) {
      setNotice("Fyll i rubrik, beskrivning och kategori.", "error");
      return;
    }
    const button = $("#create-record");
    button.disabled = true;
    button.textContent = "Sparar…";
    try {
      const result = await request("nonconformities.write", { action: "create", ...fields });
      $("#create-modal").querySelectorAll("input,textarea,select").forEach((input) => { input.value = ""; });
      $("#new-severity").value = "medium";
      populateProposedResponsible();
      closeModal("create-modal");
      await loadRecords();
      setNotice("Avvikelsen " + (result.record?.number || "") + " har registrerats.", "success");
    } catch (error) {
      setNotice(error.message || "Kunde inte registrera avvikelsen.", "error");
    } finally {
      button.disabled = false;
      button.textContent = "Spara avvikelse";
    }
  }

  function addField(grid, labelText, key, value, options = {}) {
    const label = element("label", options.wide ? "wide" : "", labelText);
    let input;
    if (options.type === "textarea") {
      input = document.createElement("textarea");
      input.rows = options.rows || 3;
    } else if (options.options) {
      input = document.createElement("select");
      options.options.forEach(([val, text]) => input.add(new Option(text, val)));
    } else {
      input = document.createElement("input");
      input.type = options.type || "text";
      if (options.maxLength) input.maxLength = options.maxLength;
    }
    input.value = value || "";
    input.disabled = options.disabled === true;
    input.dataset.field = key;
    label.appendChild(input);
    grid.appendChild(label);
    return input;
  }

  function addUserSelect(grid, labelText, key, value) {
    const label = element("label", "", labelText);
    const select = document.createElement("select");
    select.add(new Option("Ej tilldelad", ""));
    users.forEach((user) => select.add(new Option(user.name + " · " + user.role, user.id)));
    select.value = value || "";
    select.dataset.field = key;
    label.appendChild(select);
    grid.appendChild(label);
    return select;
  }

  function canEditRecord(record) {
    return isAdmin || record.createdById === currentUser?.id || record.responsibleId === currentUser?.id;
  }

  function saveDeviationPdf(record) {
    const JsPDF = window.jspdf?.jsPDF;
    if (!JsPDF) {
      setNotice("PDF-biblioteket kunde inte laddas. Kontrollera serverns installation.", "error");
      return;
    }
    const doc = new JsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();
    const margin = 15;
    const settings = pdfBranding.settings || {};
    const logoDataUrl = pdfBranding.logoDataUrl;
    const logoWidth = 32;
    const logoHeight = logoWidth * (pdfBranding.logoAspect || 1);
    const textStartX = logoDataUrl ? margin + logoWidth + 5 : margin;
    const drawHeader = () => {
      if (logoDataUrl) {
        try { doc.addImage(logoDataUrl, "PNG", margin, 8, logoWidth, logoHeight); } catch (error) { console.warn("Kunde inte rita logotyp i avvikelserapporten:", error); }
      }
      doc.setFont("helvetica", "bold");
      doc.setFontSize(14);
      doc.text(settings.company || "Företagsnamn", textStartX, 15);
      doc.setFont("helvetica", "normal");
      doc.setFontSize(11);
      doc.text("Avvikelserapport", textStartX, 22);
      doc.setFontSize(8);
      doc.text(new Date().toLocaleDateString("sv-SE"), pageWidth - margin, 15, { align: "right" });
    };
    const drawFooter = () => {
      doc.setFont("helvetica", "normal");
      doc.setFontSize(7);
      doc.text(settings.company || "Företagsnamn", margin, pageHeight - 15);
      doc.text(settings.address || "Företagsvägen 1, SE-123 45 STORSTADEN, Sverige", margin, pageHeight - 11);
      doc.text(settings.email || "+46 123 123 45  |  info@företaget.com", pageWidth - margin, pageHeight - 11, { align: "right" });
    };
    const tableOptions = {
      theme: "grid",
      margin: { left: margin, right: margin, top: 32, bottom: 17 },
      styles: {
        font: "helvetica", fontSize: 8, cellPadding: 2.5, valign: "top",
        overflow: "linebreak", lineColor: [205, 212, 220], lineWidth: 0.15,
      },
      headStyles: { fillColor: [158, 6, 6], textColor: 255, fontStyle: "bold" },
      alternateRowStyles: { fillColor: [245, 247, 250] },
      didDrawPage: () => { drawHeader(); drawFooter(); },
    };
    const rows = [
      ["Avvikelsenummer", record.number || "—"],
      ["Rubrik", record.title || "—"],
      ["Status", statusLabel(record.status)],
      ["Allvarlighet", severityLabel(record.severity)],
      ["Kategori", record.category || "—"],
      ["Kund", record.customer || "—"],
      ["Ordernummer", record.orderNumber || "—"],
      ["Artikelnummer", record.articleNumber || "—"],
      ["Föreslagen / ansvarig", record.responsibleName || "Ej angiven"],
      ["Sista åtgärdsdatum", formatDate(record.dueDate, true)],
      ["Rapporterad av", record.createdBy || "—"],
      ["Registrerad", formatDate(record.createdAt)],
      ["Senast ändrad", formatDate(record.updatedAt)],
      ["Beskrivning", record.description || "—"],
      ["Grundorsak", record.rootCause || "—"],
      ["Korrigerande åtgärd", record.correctiveAction || "—"],
      ["Förebyggande åtgärd", record.preventiveAction || "—"],
    ];
    doc.setFont("helvetica", "bold");
    doc.setFontSize(11);
    doc.setTextColor(38, 63, 91);
    doc.text("Avvikelseuppgifter", margin, 34);
    doc.autoTable({
      ...tableOptions,
      startY: 38,
      head: [["Fält", "Uppgift"]],
      body: rows,
      columnStyles: { 0: { cellWidth: 48, fontStyle: "bold" }, 1: { cellWidth: "auto" } },
    });
    let y = (doc.lastAutoTable?.finalY || 38) + 10;
    if (y + 22 > pageHeight - 17) {
      doc.addPage();
      drawHeader();
      y = 36;
    }
    doc.setFont("helvetica", "bold");
    doc.setFontSize(10);
    doc.setTextColor(38, 63, 91);
    doc.text("Signatur / uppföljning", margin, y);
    y += 14;
    doc.setDrawColor(150, 160, 172);
    doc.setLineWidth(0.25);
    doc.line(margin, y, pageWidth / 2 - 8, y);
    doc.line(pageWidth / 2 + 8, y, pageWidth - margin, y);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(55, 65, 81);
    doc.text("Signatur / namn", margin, y + 5);
    doc.text("Datum", pageWidth / 2 + 8, y + 5);
    for (let page = 1; page <= doc.internal.getNumberOfPages(); page += 1) {
      doc.setPage(page);
      if (page === 1) drawHeader();
      drawFooter();
    }
    const filename = (record.number || "avvikelse").replace(/[^a-zA-Z0-9_-]/g, "_") + "-avvikelserapport.pdf";
    doc.save(filename);
  }

  async function openDetail(recordId) {
    const record = records.find((item) => item.id === recordId);
    if (!record) return;
    activeRecord = record;
    $("#detail-number").textContent = record.number;
    $("#detail-title").textContent = record.title;
    $("#detail-status").textContent = statusLabel(record.status) + " · " + severityLabel(record.severity);
    const content = $("#detail-content");
    content.replaceChildren();
    const editable = canWrite && canEditRecord(record) && !["closed", "awaiting-approval"].includes(record.status);
    const grid = element("div", "detail-grid");
    const fields = {};
    fields.title = addField(grid, "Rubrik *", "title", record.title, { maxLength: 180, disabled: !editable });
    fields.description = addField(grid, "Beskrivning *", "description", record.description, { type: "textarea", wide: true, disabled: !editable });
    fields.category = addField(grid, "Kategori", "category", record.category, { options: ["Produkt","Process","Leverantör","Kund","Arbetsmiljö","Miljö","Dokumentation","Övrigt"].map(v=>[v,v]), disabled: !editable });
    fields.severity = addField(grid, "Allvarlighet", "severity", record.severity, { options: [["low","Låg"],["medium","Medel"],["high","Hög"],["critical","Kritisk"]], disabled: !editable });
    fields.status = addField(grid, "Arbetsstatus", "status", record.status, { options: [["new","Ny"],["investigating","Under utredning"],["action","Åtgärd pågår"]], disabled: !editable });
    fields.customer = addField(grid, "Kund", "customer", record.customer, { disabled: !editable });
    fields.orderNumber = addField(grid, "Ordernummer", "orderNumber", record.orderNumber, { disabled: !editable });
    fields.articleNumber = addField(grid, "Artikelnummer", "articleNumber", record.articleNumber, { disabled: !editable });
    fields.responsibleName = addField(grid, "Ansvarig (namn)", "responsibleName", record.responsibleName, { disabled: !editable });
    fields.dueDate = addField(grid, "Sista åtgärdsdatum", "dueDate", record.dueDate, { type: "date", disabled: !editable });
    fields.rootCause = addField(grid, "Grundorsak", "rootCause", record.rootCause, { type: "textarea", wide: true, disabled: !editable });
    fields.correctiveAction = addField(grid, "Korrigerande åtgärd", "correctiveAction", record.correctiveAction, { type: "textarea", wide: true, disabled: !editable });
    fields.preventiveAction = addField(grid, "Förebyggande åtgärd", "preventiveAction", record.preventiveAction, { type: "textarea", wide: true, disabled: !editable });
    content.appendChild(grid);

    if (isAdmin && canWrite && record.status !== "closed") {
      const assignment = element("section", "detail-section");
      assignment.appendChild(element("h3", "", "Ansvarsfördelning"));
      const assignmentGrid = element("div", "detail-grid");
      fields.responsibleId = addUserSelect(assignmentGrid, "Ansvarig användare", "responsibleId", record.responsibleId);
      fields.approverId = addUserSelect(assignmentGrid, "Godkännare", "approverId", record.approverId);
      assignment.appendChild(assignmentGrid);
      content.appendChild(assignment);
    }

    const actions = element("div", "detail-actions");
    const pdfButton = element("button", "button-secondary", "Spara PDF (avvikelserapport)");
    pdfButton.type = "button";
    pdfButton.addEventListener("click", () => saveDeviationPdf(record));
    actions.appendChild(pdfButton);
    if (editable) {
      const save = element("button", "button-primary", "Spara ändringar");
      save.type = "button";
      save.addEventListener("click", async () => {
        save.disabled = true;
        const payload = { action: "update", recordId };
        Object.entries(fields).forEach(([key, input]) => { payload[key] = input.value; });
        try {
          await request("nonconformities.write", payload);
          await loadRecords();
          activeRecord = records.find((item) => item.id === recordId) || null;
          setNotice("Ändringarna har sparats.", "success");
          if (activeRecord) openDetail(recordId);
        } catch (error) {
          setNotice(error.message || "Kunde inte spara ändringarna.", "error");
          save.disabled = false;
        }
      });
      actions.appendChild(save);
    }
    if (canWrite && record.status !== "closed" &&
        (record.responsibleId === currentUser?.id || isAdmin) &&
        record.responsibleId && record.approverId && record.rootCause && record.correctiveAction) {
      const submit = element("button", "button-secondary", "Skicka åtgärd för godkännande");
      submit.type = "button";
      submit.addEventListener("click", async () => {
        submit.disabled = true;
        try {
          await request("nonconformities.workflow.submit", { recordId });
          await loadRecords();
          setNotice("Åtgärden har skickats till godkännaren.", "success");
          closeModal("detail-modal");
        } catch (error) {
          setNotice(error.message || "Kunde inte skicka åtgärden.", "error");
          submit.disabled = false;
        }
      });
      actions.appendChild(submit);
    }
    if (canWrite && record.status === "awaiting-approval" && record.approverId === currentUser?.id) {
      const approval = element("section", "approval-box");
      approval.appendChild(element("h3", "", "Godkänn korrigerande åtgärd"));
      const comment = document.createElement("textarea");
      comment.placeholder = "Kommentar (obligatorisk vid avslag)";
      comment.maxLength = 2000;
      approval.appendChild(comment);
      const approve = element("button", "button-primary", "Godkänn och avsluta");
      approve.type = "button";
      const reject = element("button", "button-danger", "Avslå – kräver komplettering");
      reject.type = "button";
      const decide = async (decision) => {
        approve.disabled = reject.disabled = true;
        try {
          await request("nonconformities.workflow.decision", { recordId, decision, comment: comment.value.trim() });
          await loadRecords();
          setNotice(decision === "approved" ? "Åtgärden är godkänd och avvikelsen avslutad." : "Åtgärden har avslagits och återförts.", "success");
          closeModal("detail-modal");
        } catch (error) {
          setNotice(error.message || "Beslutet kunde inte sparas.", "error");
          approve.disabled = reject.disabled = false;
        }
      };
      approve.addEventListener("click", () => decide("approved"));
      reject.addEventListener("click", () => decide("rejected"));
      const decisionButtons = element("div", "detail-actions");
      decisionButtons.append(approve, reject);
      approval.appendChild(decisionButtons);
      content.appendChild(approval);
    }
    if (actions.childElementCount) content.appendChild(actions);

    const historySection = element("section", "detail-section");
    historySection.appendChild(element("h3", "", "Händelsehistorik"));
    const history = element("ol", "history");
    history.appendChild(element("li", "", "Hämtar historik…"));
    historySection.appendChild(history);
    content.appendChild(historySection);
    openModal("detail-modal");
    try {
      const result = await request("nonconformities.history", { recordId });
      history.replaceChildren();
      (result.events || []).forEach((event) => {
        const item = element("li");
        const strong = element("strong", "", eventLabel(event.eventType));
        item.append(strong, document.createTextNode(" · " + formatDate(event.createdAt) + " · " + (event.actorName || "Okänd")));
        if (event.details?.comment) item.appendChild(element("p", "", event.details.comment));
        history.appendChild(item);
      });
      if (!history.childElementCount) history.appendChild(element("li", "", "Ingen historik ännu."));
    } catch (error) {
      history.replaceChildren(element("li", "", "Historiken kunde inte hämtas: " + error.message));
    }
  }

  function eventLabel(type) {
    return ({
      created: "Registrerad", updated: "Uppdaterad",
      "submitted-for-approval": "Skickad för godkännande",
      "approval-approved": "Godkänd och avslutad",
      "approval-rejected": "Avslagen – åtgärd behöver kompletteras"
    })[type] || type || "Händelse";
  }

  async function initialize() {
    try {
      const me = await request("nonconformities.me");
      currentUser = me.user || null;
      isAdmin = ["admin", "suAdmin"].includes(currentUser?.role);
      canRead = true;
      $("#refresh").disabled = false;
      $("#open-create").disabled = !canWrite;
      $("#connection").textContent = canWrite ? "Ansluten · Läs och skriv" : "Ansluten · Läsbehörighet";
      $("#connection").className = "connection connected";
      if (canWrite) {
        await loadUsers();
        populateProposedResponsible();
      }
      await loadRecords();
      setNotice("Avvikelseregistret är uppdaterat.", "success");
    } catch (error) {
      $("#connection").textContent = "Behörighet eller anslutning saknas";
      $("#connection").className = "connection disconnected";
      setNotice(error.message || "Kunde inte ansluta till avvikelse-API:t.", "error");
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const message = event.data;
    if (!message || message.namespace !== "pulstavla" || message.bridgeVersion !== BRIDGE_VERSION) return;
    if (message.type === "theme-change") { applyTheme(message.theme); return; }
    if (message.type === "init") {
      applyTheme(message.theme);
      pdfBranding = message.pdfBranding || pdfBranding;
      if (message.mode === "widget" && message.widget?.id === "nonconformity-summary") {
        canRead = Array.isArray(message.capabilities) && message.capabilities.includes("api.nonconformities.read");
        if (canRead) void initializeWidget();
        else { document.body.classList.add("widget-mode"); $("#connection").textContent = "Behörighet saknas"; }
        return;
      }
      const initialStatus = new URLSearchParams(window.location.search).get("status");
      if (initialStatus && $("#status-filter")) $("#status-filter").value = initialStatus;
      const capabilities = Array.isArray(message.capabilities) ? message.capabilities : [];
      canRead = capabilities.includes("api.nonconformities.read");
      canWrite = capabilities.includes("api.nonconformities.write");
      if (!canRead) {
        $("#connection").textContent = "Behörighet saknas";
        $("#connection").className = "connection disconnected";
        setNotice("Superadministratören behöver godkänna nonconformities.read och nonconformities.write.", "error");
        return;
      }
      $("#open-create").disabled = !canWrite;
      void initialize();
      return;
    }
    if (message.type === "api-response" && pending.has(message.requestId)) {
      const item = pending.get(message.requestId);
      pending.delete(message.requestId);
      if (message.error) item.reject(new Error(message.error.message || message.error.code || "API-fel"));
      else item.resolve(message.result || {});
    }
  });

  $("#open-create").addEventListener("click", () => openModal("create-modal"));
  $("#create-record").addEventListener("click", createRecord);
  $("#refresh").addEventListener("click", loadRecords);
  $("#search").addEventListener("input", renderRecords);
  $("#status-filter").addEventListener("change", renderRecords);
  $("#severity-filter").addEventListener("change", renderRecords);
  document.querySelectorAll("[data-close]").forEach((button) => {
    button.addEventListener("click", () => closeModal(button.closest(".modal-backdrop")?.id));
  });
  document.querySelectorAll(".modal-backdrop").forEach((modal) => {
    modal.addEventListener("click", (event) => { if (event.target === modal) closeModal(modal.id); });
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") document.querySelectorAll(".modal-backdrop:not([hidden])").forEach((modal) => closeModal(modal.id));
  });

  window.parent.postMessage({ namespace: "pulstavla", bridgeVersion: BRIDGE_VERSION, type: "ready", apiVersion: 1 }, "*");
})();
