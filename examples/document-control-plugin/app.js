(() => {
  const BRIDGE_VERSION = 1;
  const MAX_FILE_SIZE = 5 * 1024 * 1024;
  const pending = new Map();
  const categories = [
    ["POL", "Policy och mål"], ["KM", "Kvalitetsmanual"],
    ["PRO", "Processbeskrivningar"], ["RUT", "Rutiner"],
    ["INS", "Instruktioner"], ["SPE", "Specifikationer"],
    ["PLA", "Planer"], ["MAL", "Mallar och formulär"],
    ["ORG", "Organisation och roller"], ["EXT", "Externa dokument"]
  ];
  let connected = false;
  let canRead = false;
  let canWrite = false;
  let isAdmin = false;
  let documents = [];
  let availableFiles = [];
  let expandedDocumentId = "";
  let reviewerUsers = [];
  let canManageWorkflow = false;
  let reviewerLoadError = "";
  let pendingDocumentAction = null;
  let documentActionInProgress = false;
  const workflowCache = new Map();

  const $ = (selector, root = document) => root.querySelector(selector);
  const connection = $("#connection");
  const notice = $("#notice");
  const list = $("#documents");
  const revisionCache = new Map();

  function applyTheme(value) {
    document.documentElement.dataset.theme = value === "dark" ? "dark" : "light";
    document.documentElement.style.colorScheme = value === "dark" ? "dark" : "light";
  }

  function setNotice(message, type = "") {
    notice.textContent = message;
    notice.className = "notice" + (type ? " " + type : "");
  }

  async function request(operation, payload) {
    if (!connected) throw new Error("Pluginet är inte anslutet till Pulstavlan.");
    const requestId = "document-control-" + Date.now() + "-" + Math.random().toString(16).slice(2);
    const message = {
      namespace: "pulstavla", bridgeVersion: BRIDGE_VERSION,
      type: "api-request", operation, requestId
    };
    if (payload !== undefined) {
      const preparedPayload = { ...payload };
      if (payload.file instanceof Blob) {
        if (payload.file.size <= 0 || payload.file.size > MAX_FILE_SIZE) {
          throw new Error("Filen måste vara större än 0 byte och högst 5 MB.");
        }
        preparedPayload.fileName = payload.file.name || "uppladdad-fil";
        preparedPayload.fileType = payload.file.type || "application/octet-stream";
        preparedPayload.fileData = await payload.file.arrayBuffer();
        delete preparedPayload.file;
      }
      message.payload = preparedPayload;
    }
    return new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject });
      window.parent.postMessage(message, "*");
      setTimeout(() => {
        const item = pending.get(requestId);
        if (!item) return;
        pending.delete(requestId);
        reject(new Error("Pulstavlan svarade inte inom tidsgränsen."));
      }, 60000);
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

  function addCategoryOptions(select, includeAll = false) {
    select.replaceChildren();
    if (includeAll) select.add(new Option("Alla kategorier", ""));
    categories.forEach(([code, label]) => select.add(new Option(code + " · " + label, code)));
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

  function updateSummary() {
    $("#total").textContent = documents.length;
    $("#published").textContent = documents.filter((doc) => doc.status === "published").length;
    $("#review").textContent = documents.filter((doc) => ["in-review", "awaiting-approval", "needs-review"].includes(doc.status)).length;
    $("#archived").textContent = documents.filter((doc) => doc.status === "archived").length;
  }

  function formatDate(value) {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("sv-SE");
  }

  function triggerDownload(blob, fileName, iosWindow = null) {
    if (!(blob instanceof Blob)) throw new Error("Servern returnerade ingen fil.");
    const url = URL.createObjectURL(blob);
    if (iosWindow && !iosWindow.closed) {
      // iOS Safari stöder inte alltid automatiska länkklick med download-attribut.
      // Visa filen i den flik som öppnades direkt i användarens klickhändelse.
      iosWindow.location.href = url;
      setTimeout(() => URL.revokeObjectURL(url), 5 * 60 * 1000);
      return;
    }
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = String(fileName || "dokument").replace(/[\\/:*?"<>|]/g, "_");
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  async function downloadFile(documentId, revisionId) {
    // Safari på iPhone kräver ofta att en ny flik öppnas synkront i klickhändelsen,
    // innan det asynkrona API-anropet startar.
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const iosWindow = isIOS ? window.open("about:blank", "_blank") : null;
    try {
      setNotice("Förbereder nedladdning…");
      const payload = { documentId };
      if (revisionId) payload.revisionId = revisionId;
      else payload.published = true;
      const result = await request("documents.file.download", payload);
      triggerDownload(result.blob, result.fileName, iosWindow);
      setNotice(isIOS ? "Dokumentet öppnas i en ny flik. Använd Dela-menyn om du vill spara det i Filer." : "Nedladdningen har startats.", "success");
    } catch (error) {
      if (iosWindow && !iosWindow.closed) iosWindow.close();
      setNotice(error.message || "Kunde inte ladda ner filen.", "error");
    }
  }

  function makeButton(label, className, onClick) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className || "button-secondary";
    button.textContent = label;
    button.addEventListener("click", onClick);
    return button;
  }

  function renderRevisionPanel(doc, panel) {
    panel.replaceChildren();
    const heading = document.createElement("h4");
    heading.textContent = "Revisionshistorik";
    panel.appendChild(heading);
    const data = revisionCache.get(doc.documentId);
    if (!data) {
      const loading = document.createElement("p");
      loading.className = "muted";
      loading.textContent = "Hämtar revisionshistorik…";
      panel.appendChild(loading);
      return;
    }
    if (!data.revisions?.length) {
      const empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent = "Ingen revisionshistorik finns ännu.";
      panel.appendChild(empty);
    }
    (data.revisions || []).forEach((revision) => {
      const item = document.createElement("article");
      item.className = "revision-item";
      const top = document.createElement("div");
      top.className = "revision-top";
      const title = document.createElement("strong");
      title.textContent = "Rev. " + safeText(revision.revision, "00");
      const status = document.createElement("span");
      status.className = "revision-tag";
      status.textContent = revision.isPublished ? "Publicerad" : revision.isCurrent ? "Aktuell" : revision.isInitial ? "Ursprunglig fil" : "Ersatt";
      top.append(title, status);
      const description = document.createElement("p");
      description.textContent = safeText(revision.changeDescription, "Ingen ändringsbeskrivning.");
      const meta = document.createElement("small");
      meta.textContent = formatDate(revision.createdAt) + " · " + safeText(revision.createdBy);
      const file = document.createElement("small");
      file.textContent = "Fil: " + safeText(revision.originalFileName);
      item.append(top, description, meta, file);
      if (revision.isPublished || canWrite) {
        item.appendChild(makeButton("Ladda ner fil", "button-secondary small-button", () => downloadFile(doc.documentId, revision.revisionId)));
      } else {
        const restricted = document.createElement("small");
        restricted.className = "muted";
        restricted.textContent = "Endast senaste publicerade revisionen kan laddas ner.";
        item.appendChild(restricted);
      }
      panel.appendChild(item);
    });

    if (canWrite && !["archived", "deleted"].includes(doc.status)) {
      const form = document.createElement("div");
      form.className = "revision-upload";
      const formTitle = document.createElement("h4");
      formTitle.textContent = "Lägg till ny revision";
      const revisionInput = document.createElement("input");
      revisionInput.type = "text";
      revisionInput.maxLength = 40;
      revisionInput.required = true;
      revisionInput.placeholder = "Revisionsbeteckning, t.ex. 01";
      revisionInput.setAttribute("aria-label", "Revisionsbeteckning");
      const descriptionInput = document.createElement("textarea");
      descriptionInput.maxLength = 2000;
      descriptionInput.required = true;
      descriptionInput.rows = 2;
      descriptionInput.placeholder = "Beskriv vad som har ändrats";
      descriptionInput.setAttribute("aria-label", "Ändringsbeskrivning");
      const fileInput = document.createElement("input");
      fileInput.type = "file";
      fileInput.accept = ".pdf,.doc,.docx,.xls,.xlsx,.png,.jpg,.jpeg,.md";
      fileInput.required = true;
      fileInput.setAttribute("aria-label", "Ny revisionsfil");
      const submit = makeButton("Spara ny revision", "button-primary", async () => {
        if (!revisionInput.reportValidity() || !descriptionInput.reportValidity() || !fileInput.reportValidity()) return;
        const file = fileInput.files?.[0];
        if (!file) return;
        if (file.size > MAX_FILE_SIZE) return setNotice("Filen får vara högst 5 MB.", "error");
        submit.disabled = true;
        submit.textContent = "Laddar upp…";
        try {
          await request("documents.revisions.write", {
            documentId: doc.documentId,
            revision: revisionInput.value.trim(),
            changeDescription: descriptionInput.value.trim(),
            file
          });
          revisionCache.delete(doc.documentId);
          await loadDocuments();
          await loadRevisions(doc);
          setNotice("Den nya revisionen har sparats och dokumentet har markerats för granskning.", "success");
        } catch (error) {
          setNotice(error.message || "Kunde inte spara revisionen.", "error");
        } finally {
          submit.disabled = false;
          submit.textContent = "Spara ny revision";
        }
      });
      form.append(formTitle, revisionInput, descriptionInput, fileInput, submit);
      panel.appendChild(form);
    }
    renderWorkflowPanel(doc, panel);
  }

  function createWorkflowAssignmentForm(doc, panel) {
    const form = document.createElement("div");
    form.className = "workflow-assignment";
    const heading = document.createElement("h4");
    heading.textContent = "Starta granskningsflöde";
    const hint = document.createElement("p");
    hint.className = "muted";
    hint.textContent = "Välj minst en granskare och en godkännare. Alla valda personer måste godkänna sitt steg.";
    const grid = document.createElement("div");
    grid.className = "workflow-select-grid";
    const reviewerLabel = document.createElement("label");
    reviewerLabel.textContent = "Granskare";
    const reviewers = document.createElement("select");
    reviewers.multiple = true;
    reviewers.size = Math.min(5, Math.max(2, reviewerUsers.length));
    reviewers.setAttribute("aria-label", "Välj granskare");
    const approverLabel = document.createElement("label");
    approverLabel.textContent = "Godkännare";
    const approvers = document.createElement("select");
    approvers.multiple = true;
    approvers.size = Math.min(5, Math.max(2, reviewerUsers.length));
    approvers.setAttribute("aria-label", "Välj godkännare");
    reviewerUsers.forEach((user) => {
      reviewers.add(new Option(user.name + " · " + user.role, user.id));
      approvers.add(new Option(user.name + " · " + user.role, user.id));
    });
    reviewerLabel.appendChild(reviewers);
    approverLabel.appendChild(approvers);
    grid.append(reviewerLabel, approverLabel);
    const submit = makeButton("Skicka till granskning", "button-primary", async () => {
      const reviewerIds = [...reviewers.selectedOptions].map((option) => option.value);
      const approverIds = [...approvers.selectedOptions].map((option) => option.value);
      if (!reviewerIds.length || !approverIds.length) return setNotice("Välj minst en granskare och en godkännare.", "error");
      submit.disabled = true;
      try {
        await request("documents.workflow.submit", { documentId: doc.documentId, reviewerIds, approverIds });
        workflowCache.delete(doc.documentId);
        await loadDocuments();
        await loadWorkflow(doc);
        setNotice("Dokumentet har skickats till granskning.", "success");
      } catch (error) {
        setNotice(error.message || "Kunde inte starta granskningsflödet.", "error");
      } finally {
        submit.disabled = false;
      }
    });
    form.append(heading, hint, grid, submit);
    panel.appendChild(form);
  }

  function renderWorkflowPanel(doc, panel) {
    const section = document.createElement("section");
    section.className = "workflow-panel";
    const heading = document.createElement("h4");
    heading.textContent = "Granskning och publicering";
    section.appendChild(heading);
    if (!workflowCache.has(doc.documentId)) {
      const loading = document.createElement("p");
      loading.className = "muted";
      loading.textContent = "Hämtar granskningsflöde…";
      section.appendChild(loading);
      panel.appendChild(section);
      return;
    }
    const result = workflowCache.get(doc.documentId);
    if (result?.error) {
      const error = document.createElement("p");
      error.className = "error-text";
      error.textContent = "Kunde inte läsa granskningsflödet: " + result.error;
      section.appendChild(error);
    }
    if (result?.forbidden) {
      const restricted = document.createElement("p");
      restricted.className = "muted";
      restricted.textContent = "Du kan inte se tidigare granskningsbeslut för dokumentet med ditt konto.";
      section.appendChild(restricted);
    }
    const workflow = result?.workflow;
    if (workflow) {
      const summary = document.createElement("p");
      summary.className = "muted";
      summary.textContent = "Flöde för revision " + safeText(workflow.revision) + " · startat " + formatDate(workflow.submittedAt) + " av " + safeText(workflow.submittedByName);
      section.appendChild(summary);
      const makeDecisionRows = (title, ids, decisions) => {
        const group = document.createElement("div");
        group.className = "workflow-stage";
        const label = document.createElement("strong");
        label.textContent = title;
        group.appendChild(label);
        (ids || []).forEach((id) => {
          const decision = decisions?.[id];
          const user = reviewerUsers.find((item) => item.id === id);
          const row = document.createElement("p");
          row.textContent = (decision?.userName || user?.name || "Tilldelad administratör") + ": " +
            (decision ? (decision.decision === "approved" ? "Godkänd" : "Återförd") + " · " + formatDate(decision.decidedAt) : "Inväntar beslut");
          if (decision?.comment) row.textContent += " · " + decision.comment;
          group.appendChild(row);
        });
        section.appendChild(group);
      };
      makeDecisionRows("Granskare", workflow.reviewerIds, workflow.reviews);
      makeDecisionRows("Godkännare", workflow.approverIds, workflow.approvals);
      if (result.canReview || result.canApprove) {
        const comment = document.createElement("textarea");
        comment.rows = 2;
        comment.maxLength = 2000;
        comment.placeholder = "Kommentar (obligatorisk vid återföring rekommenderas)";
        comment.setAttribute("aria-label", "Kommentar till beslut");
        const actions = document.createElement("div");
        actions.className = "workflow-actions";
        const operation = result.canReview ? "documents.review" : "documents.approval";
        const stage = result.canReview ? "granskningen" : "godkännandet";
        const submitDecision = async (decision) => {
          const buttons = [...actions.querySelectorAll("button")];
          buttons.forEach((button) => { button.disabled = true; });
          try {
            await request(operation, { documentId: doc.documentId, decision, comment: comment.value.trim() });
            workflowCache.delete(doc.documentId);
            await loadDocuments();
            await loadWorkflow(doc);
            setNotice(decision === "approved" ? "Beslutet har registrerats." : "Dokumentet har återförts för bearbetning.", "success");
          } catch (error) {
            setNotice(error.message || "Kunde inte registrera " + stage + ".", "error");
            buttons.forEach((button) => { button.disabled = false; });
          }
        };
        actions.append(
          makeButton("Godkänn", "button-primary", () => submitDecision("approved")),
          makeButton("Återför", "button-secondary", () => {
            if (!comment.value.trim()) return setNotice("Ange en kommentar när dokumentet återförs.", "error");
            submitDecision("rejected");
          })
        );
        section.append(comment, actions);
      }
    } else if (!result?.forbidden) {
      const empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent = "Inget granskningsflöde har startats för den aktuella revisionen.";
      section.appendChild(empty);
    }
    if (canManageWorkflow && doc.status === "needs-review") createWorkflowAssignmentForm(doc, section);
    else if (!canManageWorkflow && canWrite && doc.status === "needs-review") {
      const hint = document.createElement("p");
      hint.className = reviewerLoadError ? "error-text" : "muted";
      hint.textContent = reviewerLoadError
        ? "Kunde inte hämta användare för granskningsflödet: " + reviewerLoadError
        : "Tilldelning av granskare kräver administratörsbehörighet.";
      section.appendChild(hint);
    }
    const events = Array.isArray(result?.events) ? result.events : [];
    if (events.length) {
      const history = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = "Händelsehistorik (" + events.length + ")";
      const list = document.createElement("ul");
      list.className = "workflow-events";
      events.forEach((event) => {
        const item = document.createElement("li");
        const eventLabel = ({
          "submitted-for-review": "Skickade till granskning",
          "review-approved": "Granskning godkänd",
          "review-rejected": "Granskning återförd",
          "approval-approved": "Godkännande klart",
          "approval-rejected": "Godkännande nekat",
          "document-archived": "Dokument arkiverat",
          "document-deleted": "Dokument markerat som borttaget"
        })[event.eventType] || event.eventType;
        item.textContent = formatDate(event.createdAt) + " · " + safeText(event.actorName) + " · " + eventLabel;
        if (event.details?.comment) item.textContent += " · " + event.details.comment;
        list.appendChild(item);
      });
      history.append(summary, list);
      section.appendChild(history);
    }
    panel.appendChild(section);
  }

  async function loadReviewers() {
    try {
      const result = await request("documents.reviewers.read");
      reviewerUsers = Array.isArray(result?.users) ? result.users : [];
      reviewerLoadError = "";
      canManageWorkflow = true;
      if (expandedDocumentId) render();
    } catch (error) {
      reviewerUsers = [];
      canManageWorkflow = false;
      reviewerLoadError = error.message || "Okänt API-fel";
      if (expandedDocumentId) render();
      console.warn("Dokumentstyrning: kunde inte läsa listan med granskare.", error);
    }
  }

  async function loadWorkflow(doc) {
    try {
      const result = await request("documents.workflow.read", { documentId: doc.documentId });
      workflowCache.set(doc.documentId, result);
    } catch (error) {
      workflowCache.set(doc.documentId, { forbidden: true, error: error.message || "Okänt API-fel" });
    }
    if (expandedDocumentId === doc.documentId) render();
  }

  async function loadRevisions(doc) {
    expandedDocumentId = doc.documentId;
    const panel = list.querySelector('[data-revisions="' + CSS.escape(doc.documentId) + '"]');
    if (panel) {
      const loading = document.createElement("p");
      loading.className = "muted";
      loading.textContent = "Hämtar revisionshistorik…";
      panel.replaceChildren(loading);
    }
    try {
      const result = await request("documents.revisions.read", { documentId: doc.documentId });
      revisionCache.set(doc.documentId, result);
      render();
      loadWorkflow(doc);
    } catch (error) {
      if (panel) {
        panel.replaceChildren();
        const message = document.createElement("p");
        message.className = "error-text";
        message.textContent = error.message || "Kunde inte läsa revisionshistoriken.";
        panel.appendChild(message);
      }
    }
  }

  async function performDocumentAction(doc, action) {
    if (documentActionInProgress) return;
    documentActionInProgress = true;
    const operation = action === "archive" ? "documents.archive" : "documents.delete";
    try {
      await request(operation, { documentId: doc.documentId });
      pendingDocumentAction = null;
      revisionCache.delete(doc.documentId);
      workflowCache.delete(doc.documentId);
      if (expandedDocumentId === doc.documentId) expandedDocumentId = "";
      await loadDocuments();
      setNotice(
        action === "archive"
          ? "Dokumentet har arkiverats. Fil och revisionshistorik har bevarats."
          : "Dokumentet har markerats som borttaget. Filer och revisionshistorik har bevarats.",
        "success"
      );
    } catch (error) {
      pendingDocumentAction = null;
      setNotice(error.message || (action === "archive" ? "Kunde inte arkivera dokumentet." : "Kunde inte ta bort dokumentet."), "error");
    } finally {
      documentActionInProgress = false;
      render();
    }
  }

  function render() {
    const query = $("#search").value.trim().toLocaleLowerCase("sv");
    const selectedCategory = $("#category").value;
    const selectedStatus = $("#status").value;
    const visible = documents.filter((doc) => {
      const code = categoryCode(doc.category);
      const searchable = [doc.documentNumber, doc.title, categoryLabel(doc.category), doc.owner, doc.description, doc.originalFileName]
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
      file.textContent = "Fil: " + safeText(doc.originalFileName);
      main.append(number, title, meta, file);

      const status = document.createElement("span");
      status.className = "status status-" + String(doc.status || "draft").replace(/[^a-z-]/g, "");
      status.textContent = statusLabel(doc.status);
      const actions = document.createElement("div");
      actions.className = "document-actions";
      actions.appendChild(makeButton(expandedDocumentId === doc.documentId ? "Dölj revisioner" : "Revisioner", "button-secondary", () => {
        if (expandedDocumentId === doc.documentId) {
          expandedDocumentId = "";
          render();
        } else {
          expandedDocumentId = doc.documentId;
          render();
          loadRevisions(doc);
        }
      }));
      if (doc.hasPublishedFile) {
        actions.appendChild(makeButton("Ladda ner publicerad", "button-primary", () => downloadFile(doc.documentId)));
      }
      if (canManageWorkflow && doc.status === "published" && doc.publishedAt) {
        actions.appendChild(makeButton("Arkivera", "button-secondary", () => {
          pendingDocumentAction = { documentId: doc.documentId, action: "archive" };
          render();
        }));
      } else if (canManageWorkflow && !doc.publishedAt && !["published", "archived", "deleted"].includes(doc.status)) {
        actions.appendChild(makeButton("Ta bort", "button-danger", () => {
          pendingDocumentAction = { documentId: doc.documentId, action: "delete" };
          render();
        }));
      }
      if (pendingDocumentAction?.documentId === doc.documentId) {
        const confirmation = document.createElement("div");
        confirmation.className = "document-action-confirm";
        const prompt = document.createElement("span");
        prompt.textContent = pendingDocumentAction.action === "archive"
          ? "Arkivera dokumentet? Fil och historik behålls."
          : "Markera dokumentet som borttaget? Filer och historik behålls.";
        const confirm = makeButton(
          pendingDocumentAction.action === "archive" ? "Bekräfta arkivering" : "Bekräfta borttagning",
          pendingDocumentAction.action === "archive" ? "button-primary small-button" : "button-danger small-button",
          () => performDocumentAction(doc, pendingDocumentAction.action)
        );
        confirm.disabled = documentActionInProgress;
        const cancel = makeButton("Avbryt", "button-secondary small-button", () => {
          if (documentActionInProgress) return;
          pendingDocumentAction = null;
          render();
        });
        cancel.disabled = documentActionInProgress;
        confirmation.append(prompt, confirm, cancel);
        actions.appendChild(confirmation);
      }
      card.append(main, status, actions);
      list.appendChild(card);

      if (expandedDocumentId === doc.documentId) {
        const panel = document.createElement("section");
        panel.className = "revision-panel";
        panel.dataset.revisions = doc.documentId;
        renderRevisionPanel(doc, panel);
        list.appendChild(panel);
      }
    });
  }

  async function loadDocuments() {
    $("#refresh").disabled = true;
    setNotice("Hämtar dokumentregistret…");
    try {
      const result = await request("documents.read");
      documents = Array.isArray(result?.documents) ? result.documents.filter((doc) => doc.status !== "deleted") : [];
      availableFiles = Array.isArray(result?.availableFiles) ? result.availableFiles : [];
      populateCategories();
      populateAvailableFiles();
      updateSummary();
      render();
      setNotice("Dokumentregistret är uppdaterat.", "success");
    } catch (error) {
      setNotice(error.message || "Kunde inte läsa dokumentregistret.", "error");
    } finally {
      $("#refresh").disabled = !connected || !canRead;
    }
  }

  function populateAvailableFiles() {
    const select = $("#existing-file");
    if (!select) return;
    select.replaceChildren(new Option("Välj fil i dokumentmappen", ""));
    availableFiles.forEach((name) => select.add(new Option(name, name)));
  }

  function openModal(id) {
    const modal = document.getElementById(id);
    if (!modal) return;
    modal.hidden = false;
    document.body.classList.add("modal-open");
    const firstInput = modal.querySelector("input, select, textarea, button");
    if (firstInput) firstInput.focus();
  }

  function closeModal(id) {
    const modal = document.getElementById(id);
    if (!modal) return;
    modal.hidden = true;
    if ($("#upload-modal").hidden && $("#register-modal").hidden) {
      document.body.classList.remove("modal-open");
    }
  }

  async function handleNewDocumentUpload() {
    const form = $("#upload-form");
    if (!form.checkValidity()) return form.reportValidity();
    const file = $("#new-file").files?.[0];
    if (!file) return setNotice("Välj en dokumentfil.", "error");
    if (file.size > MAX_FILE_SIZE) return setNotice("Filen får vara högst 5 MB.", "error");
    const button = $("#upload-document");
    button.disabled = true;
    button.textContent = "Laddar upp…";
    try {
      await request("documents.upload", {
        title: $("#new-title").value.trim(),
        category: $("#new-category").value,
        documentNumber: $("#new-number").value.trim(),
        owner: $("#new-owner").value.trim(),
        description: $("#new-description").value.trim(),
        file
      });
      form.reset();
      closeModal("upload-modal");
      await loadDocuments();
      setNotice("Dokumentet har laddats upp och registrerats som utkast för granskning.", "success");
    } catch (error) {
      setNotice(error.message || "Kunde inte ladda upp dokumentet.", "error");
    } finally {
      button.disabled = false;
      button.textContent = "Ladda upp och registrera";
    }
  }

  async function handleExistingFileRegistration() {
    const form = $("#register-form");
    if (!form.checkValidity()) return form.reportValidity();
    const button = $("#register-existing");
    button.disabled = true;
    button.textContent = "Registrerar…";
    try {
      await request("documents.write", {
        fileName: $("#existing-file").value,
        title: $("#existing-title").value.trim(),
        category: $("#existing-category").value,
        documentNumber: $("#existing-number").value.trim(),
        owner: $("#existing-owner").value.trim(),
        description: $("#existing-description").value.trim()
      });
      form.reset();
      closeModal("register-modal");
      await loadDocuments();
      setNotice("Den befintliga filen har registrerats som utkast.", "success");
    } catch (error) {
      setNotice(error.message || "Kunde inte registrera filen.", "error");
    } finally {
      button.disabled = false;
      button.textContent = "Registrera befintlig fil";
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const message = event.data;
    if (!message || message.namespace !== "pulstavla" || message.bridgeVersion !== BRIDGE_VERSION) return;

    if (message.type === "theme-change") {
      applyTheme(message.theme);
      return;
    }

    if (message.type === "init") {
      applyTheme(message.theme);
      const capabilities = Array.isArray(message.capabilities) ? message.capabilities : [];
      canRead = capabilities.includes("api.documents.read");
      isAdmin = ["admin", "suAdmin"].includes(message.userRole);
      canWrite = capabilities.includes("api.documents.write") && isAdmin;
      connected = true;
      connection.textContent = canRead ? "Ansluten · Läsbehörighet aktiv" : "Ansluten · Behörighet saknas";
      connection.className = "connection " + (canRead ? "connected" : "disconnected");
      $("#refresh").disabled = !canRead;
      $("#write-tools").hidden = !canWrite;
      if (canWrite) {
        addCategoryOptions($("#new-category"));
        addCategoryOptions($("#existing-category"));
        loadReviewers();
      }
      if (canRead) loadDocuments();
      else setNotice("Superadministratören behöver godkänna behörigheten documents.read.", "error");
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
  $("#open-upload-modal").addEventListener("click", () => openModal("upload-modal"));
  $("#open-register-modal").addEventListener("click", () => openModal("register-modal"));
  document.querySelectorAll("[data-close-modal]").forEach((button) => {
    button.addEventListener("click", () => closeModal(button.closest(".modal-backdrop")?.id));
  });
  document.querySelectorAll(".modal-backdrop").forEach((modal) => {
    modal.addEventListener("click", (event) => {
      if (event.target === modal) closeModal(modal.id);
    });
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    document.querySelectorAll(".modal-backdrop:not([hidden])").forEach((modal) => closeModal(modal.id));
  });
  $("#upload-document").addEventListener("click", handleNewDocumentUpload);
  $("#register-existing").addEventListener("click", handleExistingFileRegistration);

  window.parent.postMessage({
    namespace: "pulstavla", bridgeVersion: BRIDGE_VERSION,
    type: "ready", apiVersion: 1
  }, "*");
})();
