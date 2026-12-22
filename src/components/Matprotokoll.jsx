// Matprotokoll.jsx
import React, { useState, useEffect, useMemo, useRef } from "react";
import { apiFetch } from "../api";
import jsPDF from "jspdf";
import autoTable from "jspdf-autotable";
import { useSettings, addPDFHeader, addPDFFooter } from "./SettingsContext";
import { API_URL } from "../config";
import "./Matprotokoll.css";
import ConfirmDialog from "./ConfirmDialog";

// Fördefinierad lista över vanliga mätinstrument (kanoniska/sparade värden
// är alltid svenska — engelsk text visas bara i UI:t via MATINSTRUMENT_LABELS_EN)
const MATINSTRUMENT_OPTIONS = [
  "Pinntolk",
  "Specialtolk",
  "CMM/3D-Taster",
  "Bladmått",
  "Passbit",
  "Annat / Övrigt",
];

const MATINSTRUMENT_LABELS_EN = {
  "Pinntolk": "Pin gauge",
  "Specialtolk": "Special gauge",
  "CMM/3D-Taster": "CMM/3D probe",
  "Bladmått": "Feeler gauge",
  "Passbit": "Gauge block",
  "Annat / Övrigt": "Other",
};

const OPERATION_OPTIONS = [
  "Fräs",
  "Svarv",
  "Slip",
  "Kontrollmätning",
  "Övrigt",
];

const OPERATION_LABELS_EN = {
  "Fräs": "Milling",
  "Svarv": "Turning",
  "Slip": "Grinding",
  "Kontrollmätning": "Inspection measurement",
  "Övrigt": "Other",
};

/* ================= ÖVERSÄTTNINGAR ================= */
const T = {
  sv: {
    title: "Mätprotokoll",
    loadingSettings: "Laddar inställningar…",
    settingsError: "Kunde inte ladda inställningar. Försök ladda om sidan.",
    reload: "⟳ Ladda om",
    ordernr: "Ordernummer",
    ordernrPlaceholder: "Välj eller skriv ordernummer…",
    artikelnummer: "Artikelnummer",
    artikelnummerPlaceholderWithOptions: "Välj eller skriv artikelnummer…",
    artikelnummerPlaceholderNoOptions: "Ange artikelnummer",
    benamning: "Benämning",
    benamningPlaceholder: "Ange benämning",
    ritningsnummer: "Ritningsnummer",
    ritningsnummerPlaceholder: "Ange ritningsnummer",
    kund: "Kund",
    kundPlaceholder: "Ange kundnamn",
    operation: "Operation",
    operationPlaceholder: "Välj eller skriv operation...",
    upprattadAv: "Mätning utförd av",
    valjAnvandare: "Välj användare…",
    datum: "Datum",
    mätpunkter: "Mätpunkter",
    tableHeaders: [
      "Mätpunkt", "Nominellt mått", "Tolerans",
      "Detalj 1", "Detalj 2", "Detalj 3", "Detalj 4", "Detalj 5",
      "Bedömning", "Mätinstrument", "Kommentar", "",
    ],
    ph: {
      mätpunkt: "t.ex. A1 el. #1",
      dimensionskrav: "t.ex. Ø25",
      plustolerans: "t.ex. +/-0,05",
      resultat: "t.ex. 25,02",
      kommentar: "ange kommentar",
    },
    valjInstrument: "Välj instrument…",
    addMeasurement: "➕ Lägg till mätpunkt",
    newReport: "🆕 Nytt protokoll",
    saveDraft: "💾 Spara utkast",
    saving: "Sparar…",
    savePdf: "💾 Spara PDF",
    filterPlaceholder: "🔍 Filtrera på ordernr, artikelnr, protokollnummer eller benämning…",
    sortBy: "Sortera på:",
    sortAsc: "↑ Stigande",
    sortDesc: "↓ Fallande",
    loadingList: "Laddar sparade protokoll…",
    noneSavedAdmin: "Inga sparade mätprotokoll ännu.",
    noneSavedUser: "Du har inga sparade mätprotokoll ännu.",
    noMatch: "Inga protokoll matchar filtret.",
    colOrderArt: "Order / Artikel",
    colProtocol: "Protokollnummer",
    colBenamning: "Benämning",
    colKund: "Kund",
    colSenast: "Senast sparad",
    colUpprattad: "Mätning utförd av",
    colStatus: "Status",
    draftStatus: "Utkast",
    legacyPdfStatus: "PDF finns – ej arkiverad",
    archivedStatus: "Arkiverad",
    open: "Öppna",
    sure: "Säker?",
    yes: "Ja",
    no: "Nej",
    delete: "🗑 Ta bort",
    fillArtikelnummer: "Fyll i Artikelnummer först",
    fillOrdernr: "Fyll i Ordernummer först",
    fillInstrument: "Välj ett mätinstrument för varje mätpunkt innan du sparar som PDF.",
    unevaluatedMeasurement: "PDF kan inte sparas eftersom en mätpunkt saknar bedömning.",
    measurementIssues: {
      noValues: "Ange minst ett mätvärde.",
      nominal: "Nominellt mått saknas eller är ogiltigt. Ange ett numeriskt mått, till exempel 25 eller Ø25.",
      tolerance: "Toleransen saknas eller kan inte tolkas. Kontrollera formatet, till exempel ±0,05 eller +0,10/-0,05. För ISO 286 kan du ange H6–H9 eller h6–h9.",
      measured: "Mätvärdet är inte ett giltigt numeriskt värde.",
      gauge: "För tolk måste bedömningen vara OK eller Ej OK."
    },
    draftSaved: "✔️ Mätprotokoll utkast sparat.",
    saveError: "❌ Kunde inte spara mätprotokollet.",
    listError: "❌ Kunde inte hämta sparade mätprotokoll.",
    opened: (id) => `✔️ Öppnade ${id}`,
    openError: "❌ Kunde inte öppna mätprotokollet.",
    deleted: (id) => `🗑️ Tog bort ${id} från databasen.`,
    deleteError: "❌ Kunde inte ta bort mätprotokollet.",
    pdfSaved: "✔️ PDF sparad.",
	dateFrom: "Från datum",
	dateTo: "Till datum",
	clearFilters: "Rensa filter",
  },
  en: {
    title: "Measurement Report",
    loadingSettings: "Loading settings…",
    settingsError: "Could not load settings. Please reload the page.",
    reload: "⟳ Reload",
    ordernr: "Order number",
    ordernrPlaceholder: "Select or type order number…",
    artikelnummer: "Article number",
    artikelnummerPlaceholderWithOptions: "Select or type article number…",
    artikelnummerPlaceholderNoOptions: "Enter article number",
    benamning: "Description",
    benamningPlaceholder: "Enter description",
    ritningsnummer: "Drawing number",
    ritningsnummerPlaceholder: "Enter drawing number",
    kund: "Customer",
    kundPlaceholder: "Enter customer name",
    operation: "Operation",
    operationPlaceholder: "Select or type operation...",
    upprattadAv: "Measurement performed by",
    valjAnvandare: "Select user…",
    datum: "Date",
    mätpunkter: "Measurement points",
    tableHeaders: [
      "Point", "Nominal size", "Tolerance",
      "Piece 1", "Piece 2", "Piece 3", "Piece 4", "Piece 5",
      "Assessment", "Instrument", "Comment", "",
    ],
    ph: {
      mätpunkt: "e.g. A1 or #1",
      dimensionskrav: "e.g. Ø25",
      plustolerans: "e.g. +/-0.05",
      resultat: "e.g. 25.02",
      kommentar: "add comment",
    },
    valjInstrument: "Select instrument…",
    addMeasurement: "➕ Add measurement point",
    newReport: "🆕 New report",
    saveDraft: "💾 Save draft",
    saving: "Saving…",
    savePdf: "💾 Save PDF",
    filterPlaceholder: "🔍 Filter by order no, article no, protocol number or description…",
    sortBy: "Sort by:",
    sortAsc: "↑ Ascending",
    sortDesc: "↓ Descending",
    loadingList: "Loading saved reports…",
    noneSavedAdmin: "No saved measurement reports yet.",
    noneSavedUser: "You have no saved measurement reports yet.",
    noMatch: "No reports match the filter.",
    colOrderArt: "Order / Article",
    colProtocol: "Protocol number",
    colBenamning: "Description",
    colKund: "Customer",
    colSenast: "Last saved",
    colUpprattad: "Measurement performed by",
    colStatus: "Status",
    draftStatus: "Draft",
    legacyPdfStatus: "PDF exists – not archived",
    archivedStatus: "Archived",
    open: "Open",
    sure: "Sure?",
    yes: "Yes",
    no: "No",
    delete: "🗑 Delete",
    fillArtikelnummer: "Please fill in Article number first",
    fillOrdernr: "Please fill in Order number first",
    fillInstrument: "Select a measuring instrument for every measurement point before saving as PDF.",
    unevaluatedMeasurement: "The PDF cannot be saved because a measurement point has no assessment.",
    measurementIssues: {
      noValues: "Enter at least one measurement value.",
      nominal: "The nominal dimension is missing or invalid. Enter a numeric dimension, for example 25 or Ø25.",
      tolerance: "The tolerance is missing or cannot be interpreted. Check the format, for example ±0.05 or +0.10/-0.05. For ISO 286, you can enter H6–H9 or h6–h9.",
      measured: "The measured value is not a valid number.",
      gauge: "For a gauge, the assessment must be OK or Not OK."
    },
    draftSaved: "✔️ Measurement report draft saved.",
    saveError: "❌ Could not save the measurement report.",
    listError: "❌ Could not fetch saved measurement reports.",
    opened: (id) => `✔️ Opened ${id}`,
    openError: "❌ Could not open the measurement report.",
    deleted: (id) => `🗑️ Removed ${id} from the database.`,
    deleteError: "❌ Could not remove the measurement report.",
    pdfSaved: "✔️ PDF saved.",
	dateFrom: "From date",
	dateTo: "To date",
	clearFilters: "Clear filter",
  },
};

const emptyForm = (currentUser) => ({
  protokollnummer: "",
  dokumentnr: "Mätprotokoll",
  revision: "5",
  artikelnummer: "",
  ritningsnummer: "",
  benamning: "",
  kund: "",
  ordernr: "",
  operation: "",
  upprattadAv: currentUser?.name || "",
  datum: new Date().toISOString().split("T")[0],
});

const parseMeasurementNumber = (value) => {
  const match = String(value ?? "").replace(/,/g, ".").match(/[-+]?(?:\d+(?:\.\d*)?|\.\d+)/);
  return match ? Number(match[0]) : null;
};

const parseTolerance = (value) => {
  const raw = String(value ?? "").trim().replace(/,/g, ".");
  if (!raw) return null;

  // Asymmetrisk tolerans skrivs som övre/undre avvikelse,
  // exempelvis +0.05/-0.02 eller -0.10/-0.15.
  const asymmetric = raw.match(/([+-])\s*(\d+(?:\.\d*)?|\.\d+)\s*\/\s*([+-])\s*(\d+(?:\.\d*)?|\.\d+)/);
  if (asymmetric) {
    const upper = Number(asymmetric[2]) * (asymmetric[1] === "-" ? -1 : 1);
    const lower = Number(asymmetric[4]) * (asymmetric[3] === "-" ? -1 : 1);
    return { upper, lower };
  }

  const symmetric = raw.match(/(?:±|\+\/\-|\+\-)\s*(\d+(?:\.\d*)?|\.\d+)/);
  if (symmetric) return { upper: Number(symmetric[1]), lower: -Number(symmetric[1]) };
  const plain = raw.match(/^\d+(?:\.\d*)?$/);
  if (plain) return { upper: Number(plain[0]), lower: -Number(plain[0]) };
  return null;
};

const isGaugeTolerance = (value) => /tolk/i.test(String(value ?? "").trim());

// ISO 286-1/-2: publicerade IT6–IT9-tabellvärden i µm.
// Stöder H6–H9 för hål och h6–h9 för axlar (1–500 mm).
const getISO286Tolerance = (nominal, designation) => {
  const match = String(designation ?? "").trim().match(/^([Hh])([6-9])$/);
  if (!match || !Number.isFinite(nominal) || nominal <= 0 || nominal > 500) return null;

  const ranges = [
    [0, 3, 6, 10, 14, 25],
    [3, 6, 8, 12, 18, 30],
    [6, 10, 9, 15, 22, 36],
    [10, 18, 11, 18, 27, 43],
    [18, 30, 13, 21, 33, 52],
    [30, 50, 16, 25, 39, 62],    [50, 80, 19, 30, 46, 74],
    [80, 120, 22, 35, 54, 87],
    [120, 180, 25, 40, 63, 100],
    [180, 250, 29, 46, 72, 115],
    [250, 315, 32, 52, 81, 130],
    [315, 400, 36, 57, 89, 140],
    [400, 500, 40, 63, 97, 155],
  ];
  const range = ranges.find(([min, max]) => nominal > min && nominal <= max);
  if (!range) return null;

  const grade = Number(match[2]);
  const tolerance = range[grade - 4] / 1000;
  return match[1] === "H"
    ? { upper: tolerance, lower: 0 }
    : { upper: 0, lower: -tolerance };
};

// ISO 2768-1, klass m (medium): allmänna toleranser för linjära mått i mm.
const getISO2768mTolerance = (nominal) => {
  if (!Number.isFinite(nominal) || nominal < 0.5 || nominal > 4000) return null;
  const ranges = [
    [0.5, 3, 0.1],
    [3, 6, 0.1],
    [6, 30, 0.2],
    [30, 120, 0.3],
    [120, 400, 0.5],
    [400, 1000, 0.8],
    [1000, 2000, 1.2],
    [2000, 4000, 2.0],
  ];
  const range = ranges.find(([min, max]) => nominal > min && nominal <= max);
  if (!range) return null;
  return { upper: range[2], lower: -range[2] };
};

const getRowTolerance = (row) => {
  const nominal = parseMeasurementNumber(row.dimensionskrav);
  if (nominal === null) return null;
  const enteredTolerance = String(row.plustolerans ?? "").trim();
  return getISO286Tolerance(nominal, enteredTolerance)
    || parseTolerance(enteredTolerance)
    || (!enteredTolerance ? getISO2768mTolerance(nominal) : null);
};

const formatToleranceLimits = (row) => {
  const nominal = parseMeasurementNumber(row.dimensionskrav);
  const enteredTolerance = String(row.plustolerans ?? "").trim();
  const iso286 = getISO286Tolerance(nominal, enteredTolerance);
  const tolerance = iso286 || (!enteredTolerance ? getISO2768mTolerance(nominal) : null);
  if (!tolerance) return "";
  const lower = nominal + tolerance.lower;
  const upper = nominal + tolerance.upper;
  const standard = iso286 ? "ISO 286" : "ISO 2768-m";
  return `${standard}: ${lower.toFixed(3).replace(".", ",")}–${upper.toFixed(3).replace(".", ",")} mm`;
};

const getMeasurementStatus = (row, field) => {
  if (isGaugeTolerance(row.plustolerans)) {
    if (!row[field]) return null;
    return row[field] === "OK" ? "Godkänd" : row[field] === "Ej OK" ? "Underkänd" : null;
  }
  const nominal = parseMeasurementNumber(row.dimensionskrav);
  const tolerance = getRowTolerance(row);
  const measured = parseMeasurementNumber(row[field]);
  if (nominal === null || !tolerance || measured === null) return null;
  const lowerLimit = nominal + tolerance.lower;
  const upperLimit = nominal + tolerance.upper;
  return measured >= Math.min(lowerLimit, upperLimit) && measured <= Math.max(lowerLimit, upperLimit)
    ? "Godkänd"
    : "Underkänd";
};

const DEFAULT_DETAIL_COUNT = 5;
const MAX_DETAIL_COUNT = 20;
const getResultField = (index) => `resultat_${index + 1}`;
const getResultFields = (count) => Array.from({ length: count }, (_, index) => getResultField(index));

const emptyMeasurement = (nr = 1, detailCount = DEFAULT_DETAIL_COUNT) => ({
  mätpunkt: String(nr),
  dimensionskrav: "",
  plustolerans: "",
  ...Object.fromEntries(getResultFields(detailCount).map((field) => [field, ""])),
  matinstrument: "",
  kommentar: "",
  matinstrumentId: "",
  matinstrumentSnapshot: null,
});

const ensureMeasurementDetails = (row, detailCount) => ({
  ...row,
  ...Object.fromEntries(getResultFields(detailCount).map((field) => [field, row?.[field] ?? ""])),
});

function PdfDocumentPreview({ blob, lang }) {
  const containerRef = useRef(null);
  const [status, setStatus] = useState("loading");
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    let pdfDocument = null;
    const container = containerRef.current;

    const renderPdf = async () => {
      try {
        setStatus("loading");
        setError("");
        container?.replaceChildren();

        // PDF.js används för att rendera sidorna som canvas i stället för
        // webbläsarens inbyggda PDF-visare och dess verktygsfält.
        const pdfjs = await import(/* @vite-ignore */ "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs");
        if (cancelled) return;

        pdfjs.GlobalWorkerOptions.workerSrc =
          "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";

        const data = await blob.arrayBuffer();
        pdfDocument = await pdfjs.getDocument({ data }).promise;
        if (cancelled) return;

        const availableWidth = Math.max(container.clientWidth - 24, 320);
        const pixelRatio = window.devicePixelRatio || 1;

        for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber += 1) {
          if (cancelled) return;
          const page = await pdfDocument.getPage(pageNumber);
          const baseViewport = page.getViewport({ scale: 1 });
          const scale = Math.min(availableWidth / baseViewport.width, 1.8);
          const viewport = page.getViewport({ scale });
          const canvas = document.createElement("canvas");
          const context = canvas.getContext("2d");
          canvas.width = Math.floor(viewport.width * pixelRatio);
          canvas.height = Math.floor(viewport.height * pixelRatio);
          canvas.style.width = `${viewport.width}px`;
          canvas.style.height = `${viewport.height}px`;
          canvas.className = "mätprotokoll-pdf-page";
          container.appendChild(canvas);

          await page.render({
            canvasContext: context,
            viewport,
            transform: pixelRatio !== 1 ? [pixelRatio, 0, 0, pixelRatio, 0, 0] : null,
          }).promise;
        }

        if (!cancelled) setStatus("ready");
      } catch (renderError) {
        if (!cancelled) {
          setError(renderError?.message || String(renderError));
          setStatus("error");
        }
      }
    };

    if (blob && container) renderPdf();

    return () => {
      cancelled = true;
      if (pdfDocument) pdfDocument.destroy();
      container?.replaceChildren();
    };
  }, [blob]);

  return (
    <div className="mätprotokoll-pdf-preview">
      {status === "loading" && (
        <p>{lang === "sv" ? "Laddar PDF-förhandsvisning…" : "Loading PDF preview…"}</p>
      )}
      {status === "error" && (
        <p role="alert">
          {lang === "sv"
            ? "Kunde inte visa PDF-förhandsvisningen. Kontrollera internetanslutningen och försök igen."
            : "Could not render the PDF preview. Check the internet connection and try again."}
          {error ? ` (${error})` : ""}
        </p>
      )}
      <div ref={containerRef} className="mätprotokoll-pdf-pages" />
    </div>
  );
}

export default function Matprotokoll() {
  const [Msg, setMsg] = useState(null);
  const [lang, setLang] = useState("sv");
  const t = T[lang];
  const { settings, loading } = useSettings();

  const currentUser = (() => {
    try {
      return JSON.parse(localStorage.getItem("user") || "{}");
    } catch {
      return {};
    }
  })();

  const canEdit =
    currentUser.role === "admin" || currentUser.role === "suAdmin";

  const [form, setForm] = useState(() => emptyForm(currentUser));
  const [detailCount, setDetailCount] = useState(DEFAULT_DETAIL_COUNT);
  const [measurements, setMeasurements] = useState([emptyMeasurement()]);
  const allMeasurementsHaveInstrument =
    measurements.length > 0 &&
    measurements.every((row) =>
      String(row.matinstrumentId || row.matinstrument || "").trim()
    );
  const getUnevaluatedMeasurementIssue = () => {
    const resultFields = getResultFields(detailCount);

    for (let index = 0; index < measurements.length; index += 1) {
      const row = measurements[index];
      const enteredFields = resultFields.filter((field) => String(row[field] ?? "").trim());

      if (enteredFields.length === 0) {
        return { index, detail: null, reason: "noValues" };
      }

      for (let i = 0; i < enteredFields.length; i += 1) {
        const field = enteredFields[i];
        if (getMeasurementStatus(row, field)) continue;

        if (isGaugeTolerance(row.plustolerans)) {
          return { index, detail: resultFields.indexOf(field) + 1, reason: "gauge" };
        }

        if (parseMeasurementNumber(row.dimensionskrav) === null) {
          return { index, detail: resultFields.indexOf(field) + 1, reason: "nominal" };
        }

        if (!getRowTolerance(row)) {
          return { index, detail: resultFields.indexOf(field) + 1, reason: "tolerance" };
        }

        if (parseMeasurementNumber(row[field]) === null) {
          return { index, detail: resultFields.indexOf(field) + 1, reason: "measured" };
        }

        return { index, detail: resultFields.indexOf(field) + 1, reason: "tolerance" };
      }
    }

    return null;
  };
  const [activeRecordId, setActiveRecordId] = useState(null);
  const [measuringTools, setMeasuringTools] = useState([]);
  const [measurementTemplates, setMeasurementTemplates] = useState([]);
  const [templatePanelOpen, setTemplatePanelOpen] = useState(false);
  const [templateDraft, setTemplateDraft] = useState(null);
  const [templatesSaving, setTemplatesSaving] = useState(false);
  const [templatesLoading, setTemplatesLoading] = useState(true);
  const [confirmDialog, setConfirmDialog] = useState(null);
  const lastAppliedTemplateKey = useRef("");

  useEffect(() => {
    apiFetch("/measurement-templates", {
      headers: localStorage.getItem("token")
        ? { Authorization: `Bearer ${localStorage.getItem("token")}` }
        : {},
    })
      .then(async (res) => {
        if (!res.ok) throw new Error("Kunde inte läsa mätpunktsmallar.");
        const data = await res.json();
        setMeasurementTemplates(Array.isArray(data) ? data : []);
      })
      .catch((error) => {
        console.error(error);
        setMsg({ type: "error", text: error.message || "Kunde inte läsa mätpunktsmallar." });
      })
      .finally(() => setTemplatesLoading(false));
  }, []);

  /* ---------------- ANVÄNDARLISTA (för "Mätning utförd av") ---------------- */
  const [users, setUsers] = useState([]);

  useEffect(() => {
    apiFetch(`/presence/users`, {
      headers: localStorage.getItem("token")
        ? { Authorization: `Bearer ${localStorage.getItem("token")}` }
        : {},
    })
      .then((res) => res.json())
      .then((data) => setUsers(Array.isArray(data) ? data : []))
      .catch(() => {
        // Tyst: om listan inte går att hämta faller fältet tillbaka på
        // det sparade värdet (se fallback-option nedan) istället för
        // att blockera hela formuläret.
      });
  }, []);

  useEffect(() => {
    apiFetch("/measuring-tools", {
      headers: localStorage.getItem("token")
        ? { Authorization: `Bearer ${localStorage.getItem("token")}` }
        : {},
    })
      .then((res) => (res.ok ? res.json() : []))
      .then((data) => {
        const currentUserId = currentUser?._id;
        setMeasuringTools(
          Array.isArray(data) && currentUserId
            ? data.filter((tool) => tool.reservation?.userId === currentUserId || tool.activeLoan?.borrowerId === currentUserId)
            : []
        );
      })
      .catch(() => setMeasuringTools([]));
  }, []);

  const updateForm = (field, value) => {
    setForm((prev) => ({ ...prev, [field]: value }));
  };

  const applyMeasurementTemplate = (template) => {
    if (!template || activeRecordId) return;
    const rows = (template.points || []).map((point, index) => ({
      ...emptyMeasurement(index + 1, detailCount),
      mätpunkt: point.mätpunkt || String(index + 1),
      dimensionskrav: point.dimensionskrav || "",
      plustolerans: point.plustolerans || "",
    }));
    if (!rows.length) return;
    setMeasurements(rows);
    setMsg({
      type: "success",
      text: `Mätpunktsmallen för artikelnummer ${template.articleNumber} har fyllts i.`,
    });
  };

  const persistMeasurementTemplates = async (nextTemplates) => {
    setTemplatesSaving(true);
    try {
      const res = await apiFetch("/measurement-templates", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          ...(localStorage.getItem("token")
            ? { Authorization: `Bearer ${localStorage.getItem("token")}` }
            : {}),
        },
        body: JSON.stringify({ templates: nextTemplates }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Kunde inte spara mätpunktsmallarna.");
      setMeasurementTemplates(Array.isArray(data.templates) ? data.templates : nextTemplates);
      setMsg({ type: "success", text: "Mätpunktsmallarna har sparats." });
      return true;
    } catch (error) {
      setMsg({ type: "error", text: error.message || "Kunde inte spara mätpunktsmallarna." });
      return false;
    } finally {
      setTemplatesSaving(false);
    }
  };

  const saveTemplateDraft = async () => {
    if (!templateDraft?.articleNumber?.trim()) {
      setMsg({ type: "error", text: "Ange artikelnummer för mallen." });
      return;
    }
    const points = (templateDraft.points || []).map((point, index) => ({
      mätpunkt: String(point.mätpunkt || index + 1).trim(),
      dimensionskrav: String(point.dimensionskrav || "").trim(),
      plustolerans: String(point.plustolerans || "").trim(),
    }));
    if (!points.length || points.length > 20 || points.some((point) => !point.dimensionskrav || !point.plustolerans)) {
      setMsg({ type: "error", text: "Varje mall behöver 1–20 mätpunkter med nominellt mått och tolerans." });
      return;
    }
    const item = {
      id: templateDraft.id || `measurement-template-${Date.now()}`,
      articleNumber: templateDraft.articleNumber.trim(),
      points,
    };
    const next = templateDraft.id
      ? measurementTemplates.map((entry) => entry.id === templateDraft.id ? item : entry)
      : [...measurementTemplates, item];
    if (await persistMeasurementTemplates(next)) setTemplateDraft(null);
  };

  const deleteMeasurementTemplate = async (id) => {
    const next = measurementTemplates.filter((item) => item.id !== id);
    if (await persistMeasurementTemplates(next)) {
      if (templateDraft?.id === id) setTemplateDraft(null);
    }
  };

  const updateMeasurement = (index, field, value) => {
    setMeasurements((prev) =>
      prev.map((row, i) => {
        if (i !== index) return row;
        const updated = { ...row, [field]: value };

        if (field === "dimensionskrav") {
          // M-gängor och G-rörgängor (t.ex. M10x1,5, G1/2 och G1 1/2) använder tolkbedömning.
          const designation = String(value ?? "").trim();
          const isMetricThread = /^M\s*\d+(?:[.,]\d+)?(?:\s*[x×]\s*\d+(?:[.,]\d+)?)?(?:\s*[- ]\s*[0-9A-Za-z]+)?$/i.test(designation);
          const isPipeThread = /^G\s*(?:\d+\s+\d+\/\d+|\d+\/\d+|\d+)(?:\s*[- ]\s*[A-Za-z0-9]+)?$/i.test(designation);
          if (isMetricThread || isPipeThread) {
            updated.plustolerans = "tolk";
          } else if (String(row.plustolerans ?? "").trim().toLowerCase() === "tolk") {
            updated.plustolerans = "";
          }
        }

        return updated;
      })
    );
  };

  const addMeasurement = () => {
    setMeasurements((prev) => [...prev, emptyMeasurement(prev.length + 1, detailCount)]);
  };

  const addDetail = () => {
    if (detailCount >= MAX_DETAIL_COUNT) return;
    const nextCount = detailCount + 1;
    setDetailCount(nextCount);
    setMeasurements((prev) => prev.map((row) => ensureMeasurementDetails(row, nextCount)));
  };

  const applyRemoveDetail = () => {
    const fieldToRemove = getResultField(detailCount - 1);
    const nextCount = detailCount - 1;
    setDetailCount(nextCount);
    setMeasurements((prev) => prev.map((row) => {
      const updated = { ...row };
      delete updated[fieldToRemove];
      return ensureMeasurementDetails(updated, nextCount);
    }));
  };

  const removeDetail = () => {
    if (detailCount <= DEFAULT_DETAIL_COUNT) return;
    const fieldToRemove = getResultField(detailCount - 1);
    const hasValues = measurements.some((row) => String(row[fieldToRemove] ?? "").trim());
    if (hasValues) {
      setConfirmDialog({
        title: lang === "sv" ? "Ta bort detalj?" : "Remove detail?",
        message: lang === "sv"
          ? `Detalj ${detailCount} innehåller mätvärden. Vill du ta bort detaljen och dess värden från samtliga mätpunkter?`
          : `Detail ${detailCount} contains measurements. Remove the detail and its values from all measurement points?`,
        run: applyRemoveDetail,
      });
      return;
    }
    applyRemoveDetail();
  };

  const removeMeasurement = (index) => {
    if (measurements.length === 1) return;
    setMeasurements((prev) => prev.filter((_, i) => i !== index));
  };

  const clearForm = () => {
    setForm(emptyForm(currentUser));
    setDetailCount(DEFAULT_DETAIL_COUNT);
    setMeasurements([emptyMeasurement()]);
    setActiveRecordId(null);
    setIsActiveRecordArchived(false);
  };

  /* ---------------- SPARA / ÖPPNA (NeDB) ---------------- */
  const getRecordId = () => activeRecordId || (globalThis.crypto?.randomUUID?.() || `mp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

  const [isSavingDb, setIsSavingDb] = useState(false);
  const [isActiveRecordArchived, setIsActiveRecordArchived] = useState(false);
  const [pendingPdfBlob, setPendingPdfBlob] = useState(null);
  const [pendingPdfUrl, setPendingPdfUrl] = useState("");
  const [isArchivingPdf, setIsArchivingPdf] = useState(false);
  const [protocolNumberLoading, setProtocolNumberLoading] = useState(false);

  useEffect(() => () => { if (pendingPdfUrl) URL.revokeObjectURL(pendingPdfUrl); }, [pendingPdfUrl]);

  const [savedList, setSavedList] = useState([]);
  const [openListLoading, setOpenListLoading] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [openFilter, setOpenFilter] = useState("");
  const [openSortBy, setOpenSortBy] = useState("datum"); // ordernr | artikelnummer | protokollnummer | benamning | datum
  const [openSortDir, setOpenSortDir] = useState("desc");  // "asc" | "desc"
  const [openDateFrom, setOpenDateFrom] = useState("");    // "YYYY-MM-DD" eller ""
  const [openDateTo, setOpenDateTo] = useState("");        // "YYYY-MM-DD" eller ""

  const validateRequired = () => {
    if (!form.artikelnummer.trim()) {
      setMsg({ type: "error", text: t.fillArtikelnummer });
      return false;
    }
    if (!form.ordernr.trim()) {
      setMsg({ type: "error", text: t.fillOrdernr });
      return false;
    }
    return true;
  };

  const saveToDb = async ({
    silent = false,
    pdfSaved,
    matprotokollId = null,
    formData = form,
    measurementData = measurements,
  } = {}) => {
    const targetId = matprotokollId || activeRecordId;
    const targetIsArchived = isActiveRecordArchived ||
      (targetId && savedList.some((item) =>
        item.matprotokollId === targetId && (item.pdfSaved || item.qualityRecordId)
      ));
    if (targetIsArchived) {
      setMsg({ type: "error", text: lang === "sv"
        ? "Mätprotokollet är arkiverat och kan inte sparas eller ändras."
        : "This measurement report is archived and cannot be saved or changed." });
      return false;
    }
    if (!validateRequired()) return false;

    const token = localStorage.getItem("token");
    const id = matprotokollId || getRecordId();
    if (!activeRecordId) setActiveRecordId(id);

    setIsSavingDb(true);
    try {
      const payload = { form: formData, measurements: measurementData };
      if (pdfSaved !== undefined) payload.pdfSaved = pdfSaved;
      const res = await apiFetch(`/matprotokoll/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) throw new Error();

      setSavedList((previous) => {
        const updated = {
          matprotokollId: id,
          form: formData,
          pdfSaved: !!pdfSaved,
          updatedAt: Date.now(),
          updatedBy: currentUser?.name || "",
        };
        return previous.some((item) => item.matprotokollId === id)
          ? previous.map((item) => item.matprotokollId === id ? { ...item, ...updated, pdfSaved: item.pdfSaved || !!pdfSaved } : item)
          : [updated, ...previous];
      });
      if (!silent) setMsg({ type: "success", text: t.draftSaved });
      return true;
    } catch {
      setMsg({ type: "error", text: t.saveError });
      return false;
    } finally {
      setIsSavingDb(false);
    }
  };

  const loadSavedList = async () => {
    setOpenListLoading(true);
    try {
      const res = await apiFetch(`/matprotokoll`, {
        headers: localStorage.getItem("token")
          ? { Authorization: `Bearer ${localStorage.getItem("token")}` }
          : {},
      });
      if (!res.ok) throw new Error();
      const data = await res.json();

      // Servern filtrerar redan listan utifrån inloggad användare och roll.
      // Behåll därför alla poster som servern returnerar.
      setSavedList(Array.isArray(data) ? data : []);
    } catch {
      setMsg({ type: "error", text: t.listError });
    } finally {
      setOpenListLoading(false);
    }
  };

  useEffect(() => {
    loadSavedList();
  }, []);

  const openSaved = async (matprotokollId) => {
    try {
      const res = await apiFetch(`/matprotokoll/${encodeURIComponent(matprotokollId)}`, {
        headers: localStorage.getItem("token")
          ? { Authorization: `Bearer ${localStorage.getItem("token")}` }
          : {},
      });
      if (!res.ok) throw new Error();
      const doc = await res.json();

      setForm(doc.form);
      const savedMeasurements = Array.isArray(doc.measurements) ? doc.measurements : [];
      const savedDetailCount = Math.min(MAX_DETAIL_COUNT, Math.max(
        DEFAULT_DETAIL_COUNT,
        ...savedMeasurements.flatMap((row) => Object.keys(row || {})
          .map((key) => Number(key.match(/^resultat_(\d+)$/)?.[1] || 0)))
      ));
      setDetailCount(savedDetailCount);
      setMeasurements(savedMeasurements.length
        ? savedMeasurements.map((row) => ensureMeasurementDetails(row, savedDetailCount))
        : [emptyMeasurement(1, savedDetailCount)]);
      setActiveRecordId(doc.matprotokollId);
      setIsActiveRecordArchived(!!(doc.pdfSaved || doc.qualityRecordId));
      setMsg({ type: "success", text: t.opened(matprotokollId) });
    } catch {
      setMsg({ type: "error", text: t.openError });
    }
  };

  const deleteSaved = async (matprotokollId) => {
    const token = localStorage.getItem("token");

    setIsDeleting(true);
    try {
      const res = await apiFetch(`/matprotokoll/${encodeURIComponent(matprotokollId)}`, {
        method: "DELETE",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });

      if (!res.ok) throw new Error();

      setSavedList((prev) => prev.filter((d) => d.matprotokollId !== matprotokollId));
      setConfirmDeleteId(null);
      setMsg({ type: "success", text: t.deleted(matprotokollId) });
    } catch {
      setMsg({ type: "error", text: t.deleteError });
    } finally {
      setIsDeleting(false);
    }
  };

  const generatePdfPreview = async () => {
    if (isActiveRecordArchived) {
      setMsg({ type: "error", text: lang === "sv"
        ? "Mätprotokollet är arkiverat. Skapa ett nytt protokoll om nya mätvärden ska registreras."
        : "This report is archived. Create a new report to record new measurements." });
      return;
    }
    const unevaluatedIssue = getUnevaluatedMeasurementIssue();
    if (unevaluatedIssue) {
      const point = measurements[unevaluatedIssue.index]?.mätpunkt || unevaluatedIssue.index + 1;
      const detail = unevaluatedIssue.detail
        ? `, ${lang === "sv" ? "Detalj" : "Piece"} ${unevaluatedIssue.detail}`
        : "";
      setMsg({
        type: "error",
        text: `${t.unevaluatedMeasurement} (${lang === "sv" ? "Mätpunkt" : "Measurement point"} ${point}${detail}): ${t.measurementIssues[unevaluatedIssue.reason]}`,
      });
      return;
    }
    if (!validateRequired()) return;

    const missingInstrumentIndex = measurements.findIndex(
      (row) => !String(row.matinstrumentId || row.matinstrument || "").trim()
    );
    if (missingInstrumentIndex !== -1) {
      setMsg({
        type: "error",
        text: `${t.fillInstrument} (${lang === "sv" ? "Mätpunkt" : "Measurement point"} ${missingInstrumentIndex + 1})`,
      });
      return;
    }

    let protocolNumber = form.protokollnummer || "";
    if (!protocolNumber) {
      setProtocolNumberLoading(true);
      try {
        const token = localStorage.getItem("token");
        const response = await apiFetch("/quality-records/next-measurement-number", {
          method: "POST",
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.protocolNumber) throw new Error(data.error || "Kunde inte skapa protokollnummer.");
        protocolNumber = data.protocolNumber;
      } catch (error) {
        setMsg({ type: "error", text: error.message || "Kunde inte skapa protokollnummer." });
        setProtocolNumberLoading(false);
        return;
      }
      setProtocolNumberLoading(false);
    }
    const formForPdf = { ...form, protokollnummer: protocolNumber };
    setForm(formForPdf);

    const recordId = getRecordId();
    setActiveRecordId(recordId);
    const draftSaved = await saveToDb({
      silent: true,
      matprotokollId: recordId,
      formData: formForPdf,
      measurementData: measurements,
    });
    if (!draftSaved) return;

    const doc = new jsPDF({
      orientation: "landscape",
      unit: "mm",
      format: "A4",
    });

    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();
    const marginX = 12;

    const drawContinuationHeader = () => {
      addPDFHeader(doc, "Mätprotokoll", settings);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(8);
      doc.setFont("helvetica", "normal");
      doc.setFontSize(7);
      doc.text(`Dokument: Mätprotokoll  |  Rev: ${formForPdf.revision || "5"}`, pageWidth - marginX, 29, { align: "right" });
    };

    /* ---------------- HEADER ---------------- */
    drawContinuationHeader();

    /* ---------------- INFORMATION ---------------- */
    autoTable(doc, {
      startY: 34,
      margin: { left: marginX, right: marginX, bottom: 23 },
      theme: "grid",
      styles: {
        font: "helvetica",
        fontSize: 8,
        cellPadding: 2.2,
        valign: "middle",
        overflow: "linebreak",
        lineColor: [205, 212, 220],
        lineWidth: 0.15,
      },
      headStyles: { fillColor: [158, 6, 6], textColor: 255, fontStyle: "bold" },
      columnStyles: {
        0: { fontStyle: "bold", cellWidth: 28 },
        1: { cellWidth: 48 },
        2: { fontStyle: "bold", cellWidth: 25 },
        3: { cellWidth: 48 },
        4: { fontStyle: "bold", cellWidth: 28 },
        5: { cellWidth: "auto" },
      },
      body: [
        [
          "Ordernummer", formForPdf.ordernr || "-",
          "Kund", formForPdf.kund || "-",
          "Datum", formForPdf.datum || "-",
        ],
        [
          "Artikelnummer", formForPdf.artikelnummer || "-",
          "Benämning", formForPdf.benamning || "-",
          "Utförd av", formForPdf.upprattadAv || "-",
        ],
        [
          "Ritningsnummer", formForPdf.ritningsnummer || "-",
          "Operation", formForPdf.operation || "-",
          "Protokoll", formForPdf.protokollnummer || "-",
        ],
      ],
    });

    /* ---------------- MEASUREMENTS ---------------- */
    const resultFields = getResultFields(detailCount);
    const detailGroups = [];
    for (let offset = 0; offset < resultFields.length; offset += 5) {
      detailGroups.push(resultFields.slice(offset, offset + 5));
    }

    let tableY = (doc.lastAutoTable?.finalY || 55) + 7;
    const tableBottom = pageHeight - 23;

    detailGroups.forEach((groupFields, groupIndex) => {
      const groupStart = groupIndex * 5 + 1;
      const groupEnd = groupStart + groupFields.length - 1;
      const sectionTitle = detailGroups.length > 1
        ? `Mätresultat – Detalj ${groupStart}–${groupEnd}`
        : "Mätresultat";

      // Undvik att rubriken hamnar ensam längst ned på en sida.
      if (tableY + 35 > tableBottom) {
        doc.addPage();
        drawContinuationHeader();
        addPDFFooter(doc, settings);
        tableY = 38;
      }

      doc.setFont("helvetica", "bold");
      doc.setFontSize(9);
      doc.setTextColor(38, 63, 91);
      doc.text(sectionTitle, marginX, tableY);
      tableY += 3;

      const rows = measurements.map((row) => [
        row.mätpunkt || "",
        row.dimensionskrav || "",
        [row.plustolerans, formatToleranceLimits(row)].filter(Boolean).join("\n"),
        ...groupFields.map((field) => row[field] || ""),
        groupFields.map((field, index) => {
          const value = row[field];
          if (!value) return "";
          const detailNumber = groupStart + index;
          return `D${detailNumber}: ${getMeasurementStatus(row, field) || "Ej bedömd"}`;
        }).filter(Boolean).join("\n") || "-",
        [
          row.matinstrument,
          row.matinstrumentSnapshot?.lastControlDate ? `Senast kontroll: ${row.matinstrumentSnapshot.lastControlDate}` : "",
          row.matinstrumentSnapshot?.controlBlocked ? "SPÄRRAT VID VAL" : "",
        ].filter(Boolean).join("\n"),
        row.kommentar || "",
      ]);

      const head = [[
        "Mätpunkt",
        "Nominellt mått",
        "Tolerans",
        ...groupFields.map((_, index) => `Detalj ${groupStart + index}`),
        "Bedömning",
        "Mätinstrument",
        "Kommentar",
      ]];

      const detailColumnStart = 3;
      const assessmentColumn = detailColumnStart + groupFields.length;
      const instrumentColumn = assessmentColumn + 1;
      const commentColumn = instrumentColumn + 1;
      const columnStyles = {
        0: { cellWidth: 17 },
        1: { cellWidth: 21 },
        2: { cellWidth: 24 },
        ...Object.fromEntries(groupFields.map((_, index) => [detailColumnStart + index, { cellWidth: 16 }])),
        [assessmentColumn]: { cellWidth: 27 },
        [instrumentColumn]: { cellWidth: 32 },
        [commentColumn]: { cellWidth: "auto", minCellWidth: 34 },
      };

      autoTable(doc, {
        startY: tableY + 2,
        margin: { left: marginX, right: marginX, top: 36, bottom: 23 },
        theme: "grid",
        head,
        body: rows,
        showHead: "everyPage",
        styles: {
          font: "helvetica",
          fontSize: 7.2,
          cellPadding: 1.8,
          valign: "middle",
          overflow: "linebreak",
          lineColor: [205, 212, 220],
          lineWidth: 0.15,
          minCellHeight: 7,
        },
        headStyles: {
          fontStyle: "bold",
          fontSize: 7.2,
          halign: "center",
          valign: "middle",
          fillColor: [158, 6, 6],
          textColor: 255,
          cellPadding: 2,
        },
        alternateRowStyles: { fillColor: [245, 247, 250] },
        columnStyles,
        willDrawPage: () => {
          const currentPage = doc.internal.getCurrentPageInfo().pageNumber;
          if (currentPage > 1) drawContinuationHeader();
        },
        didDrawPage: () => addPDFFooter(doc, settings),
      });

      tableY = (doc.lastAutoTable?.finalY || tableY) + 9;
    });

    /* ---------------- SIGNATUR ---------------- */
    let sigY = tableY + 2;
    if (sigY + 18 > tableBottom) {
      doc.addPage();
      drawContinuationHeader();
      addPDFFooter(doc, settings);
      sigY = 42;
    }

    doc.setDrawColor(150, 160, 172);
    doc.setLineWidth(0.25);
    doc.line(marginX, sigY, pageWidth / 2 - 12, sigY);
    doc.line(pageWidth / 2 + 12, sigY, pageWidth - marginX, sigY);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(55, 65, 81);
    doc.text("Signatur / Namn", marginX, sigY + 5);
    doc.text("Datum", pageWidth / 2 + 12, sigY + 5);

    const blob = doc.output("blob");
    setPendingPdfBlob(blob);
    setPendingPdfUrl(URL.createObjectURL(blob));
    setMsg({ type: "success", text: lang === "sv" ? "Granska PDF:en. Den sparas i kvalitetsregistret när du väljer Spara och Ladda ner." : "Review the PDF. It is archived when you choose Save and Download." });
  };

  const downloadArchivedPdf = async (doc) => {
    if (!doc?.qualityRecordId) return;
    try {
      const token = localStorage.getItem("token");
      const response = await apiFetch(`/quality-records/${encodeURIComponent(doc.qualityRecordId)}/file`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || (lang === "sv" ? "Kunde inte ladda ner PDF:en." : "Could not download the PDF."));
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${doc.form?.protokollnummer || "matprotokoll"}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      setMsg({ type: "error", text: error.message || (lang === "sv" ? "Kunde inte ladda ner PDF:en." : "Could not download the PDF.") });
    }
  };

  const archiveAndDownloadPdf = async () => {
    if (!pendingPdfBlob || !form.protokollnummer) return;
    setIsArchivingPdf(true);
    try {
      const recordId = getRecordId();
      const body = new FormData();
      body.append("file", pendingPdfBlob, `${form.protokollnummer}.pdf`);
      body.append("matprotokollId", recordId);
      body.append("form", JSON.stringify(form));
      body.append("measurements", JSON.stringify(measurements));
      const token = localStorage.getItem("token");
      const response = await apiFetch("/quality-records/measurement-report", {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body,
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Kunde inte arkivera PDF:en.");

      setActiveRecordId(recordId);
      setIsActiveRecordArchived(true);
      const downloadUrl = URL.createObjectURL(pendingPdfBlob);
      const link = document.createElement("a");
      link.href = downloadUrl;
      link.download = `${form.protokollnummer}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);

      setSavedList((previous) => {
        const updated = {
          matprotokollId: recordId,
          form,
          measurements,
          pdfSaved: true,
          qualityRecordId: result.qualityRecordId,
          updatedAt: new Date().toISOString(),
          updatedBy: currentUser?.name || "",
        };
        return previous.some((item) => item.matprotokollId === recordId)
          ? previous.map((item) => item.matprotokollId === recordId ? { ...item, ...updated } : item)
          : [updated, ...previous];
      });
      setPendingPdfUrl("");
      setPendingPdfBlob(null);
      setMsg({ type: "success", text: lang === "sv" ? `Protokoll ${result.protocolNumber} har arkiverats och laddats ner.` : `Report ${result.protocolNumber} has been archived and downloaded.` });
    } catch (error) {
      setMsg({ type: "error", text: error.message || "Kunde inte arkivera PDF:en." });
    } finally {
      setIsArchivingPdf(false);
    }
  };

  if (loading) return <p style={{ padding: "20px" }}>{t.loadingSettings}</p>;
  if (!settings)
    return (
      <p style={{ padding: "20px", color: "red", display: "flex", alignItems: "center", gap: "10px" }}>
        {t.settingsError}
        <button
          type="button"
          className="btn-secondary"
          onClick={() => window.location.reload()}
          title={t.reload}
        >
          {t.reload}
        </button>
      </p>
    );

	const filteredSortedList = savedList
	  .filter((doc) => {
		const term = openFilter.trim().toLowerCase();
		const matchesTerm =
		  !term ||
		  (doc.form?.ordernr || "").toLowerCase().includes(term) ||
		  (doc.form?.artikelnummer || "").toLowerCase().includes(term) ||
		  (doc.form?.protokollnummer || "").toLowerCase().includes(term) ||
		  (doc.form?.benamning || "").toLowerCase().includes(term);

		if (!matchesTerm) return false;

		// Datumfilter på "Senast sparad" (updatedAt), jämfört dag för dag
		if (openDateFrom || openDateTo) {
		  if (!doc.updatedAt) return false;

		  const docDate = new Date(doc.updatedAt);
		  const docDay = new Date(
			docDate.getFullYear(),
			docDate.getMonth(),
			docDate.getDate()
		  );

		  if (openDateFrom) {
			const from = new Date(openDateFrom);
			if (docDay < from) return false;
		  }

		  if (openDateTo) {
			const to = new Date(openDateTo);			if (docDay > to) return false;
		  }
		}

		return true;
	  })
	  .sort((a, b) => {
		const dir = openSortDir === "asc" ? 1 : -1;
		const aVal = a.form?.[openSortBy] || "";
		const bVal = b.form?.[openSortBy] || "";

		return dir * aVal.localeCompare(bVal, "sv", { numeric: true, sensitivity: "base" });
	  });

  /* ---------------- PRODUKTIONSORDRAR (för "Ordernummer") ---------------- */
  const [productionOrders, setProductionOrders] = useState([]);

  useEffect(() => {
    apiFetch(`/production-orders`, {
      headers: localStorage.getItem("token")
        ? { Authorization: `Bearer ${localStorage.getItem("token")}` }
        : {},
    })
      .then((res) => res.json())
      .then((data) => setProductionOrders(Array.isArray(data) ? data : []))
      .catch(() => {});
  }, []);

  const uniqueProductionOrders = useMemo(() => {
    const map = new Map();
    productionOrders.forEach((o) => {
      if (!o.Ordernr || map.has(o.Ordernr)) return;
      map.set(o.Ordernr, o);
    });
    return Array.from(map.values()).sort((a, b) =>
      String(a.Ordernr).localeCompare(String(b.Ordernr), "sv", { numeric: true })
    );
  }, [productionOrders]);

  const articlesForSelectedOrder = useMemo(() => {
    if (!form.ordernr.trim()) return [];

    const map = new Map();
    productionOrders
      .filter((o) => String(o.Ordernr) === form.ordernr)
      .forEach((o) => {
        if (!o.Artikelnr || map.has(o.Artikelnr)) return;
        map.set(o.Artikelnr, o);
      });

    return Array.from(map.values()).sort((a, b) =>
      String(a.Artikelnr).localeCompare(String(b.Artikelnr), "sv", { numeric: true })
    );
  }, [productionOrders, form.ordernr]);

  const matchingMeasurementTemplates = useMemo(() => {
    const normalize = (value) => String(value || "").trim().toLocaleLowerCase("sv-SE");
    if (!form.artikelnummer.trim()) return [];
    return measurementTemplates.filter((template) =>
      normalize(template.articleNumber) === normalize(form.artikelnummer)
    );
  }, [measurementTemplates, form.artikelnummer]);

  const matchingMeasurementTemplate = matchingMeasurementTemplates.length === 1
    ? matchingMeasurementTemplates[0]
    : null;

  useEffect(() => {
    if (!matchingMeasurementTemplate || activeRecordId) {
      lastAppliedTemplateKey.current = "";
      return;
    }
    const key = `${matchingMeasurementTemplate.id}::${form.artikelnummer}`;
    if (lastAppliedTemplateKey.current === key) return;
    lastAppliedTemplateKey.current = key;
    const hasEnteredData = measurements.some((row) =>
      String(row.dimensionskrav || "").trim() ||
      String(row.plustolerans || "").trim() ||
      getResultFields(detailCount).some((field) => String(row[field] || "").trim())
    );
    if (!hasEnteredData) applyMeasurementTemplate(matchingMeasurementTemplate);
  }, [matchingMeasurementTemplate, activeRecordId, form.artikelnummer]);

  return (
    <div className="mätprotokoll-container" style={{ margin: "0 auto", padding: "20px" }}>
      <header className="mätprotokoll-page-header">
        <div className="mätprotokoll-page-title">
          <p className="mätprotokoll-eyebrow">PULSTAVLAN · MÄTPROTOKOLL</p>
          <h1>{t.title}</h1>
          <p className="mätprotokoll-intro">{lang === "sv" ? "Skapa, hantera och arkivera mätprotokoll." : "Create, manage and archive measurement reports."}</p>
        </div>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => setLang((prev) => (prev === "sv" ? "en" : "sv"))}
        >
          {lang === "sv" ? "🇬🇧 English" : "🇸🇪 Svenska"}
        </button>
      </header>

      <div className="mätprotokoll-info-text">

		{lang === "sv" ? (
		  <p>
			Här kan du skapa mätprotokoll. Börja med att välja <strong>Ordernummer</strong> — antingen genom att välja ett förslag ur listan (hämtas från tillverkningsordrarna) eller skriva in det manuellt.<br></br>När ett ordernummer är valt filtreras <strong>Artikelnummer</strong>-fältets förslag till artiklarna på just den ordern; väljer du en artikel fylls Benämning och Kund i automatiskt om de är tomma.<br></br>
			När alla värden är ifyllda, klicka på <strong>Spara PDF</strong> sedan <strong>Spara och Ladda ner</strong>. Klicka på Spara utkast för att spara pågående mätning till senare.<br></br>
			Välj var PDF-filen ska sparas, t.ex. <i>V:\Mätprotokoll\K12324</i> och kontrollera dokumentet innan det arkiveras.<br></br>
			Du kan lägga till fler detaljer med knappen under mättabellen. Alla detaljer följer med i PDF:en.<br></br>
			<i>I listan för registrerade mätverktyg, kan du endast välja dina personligt reserverade eller lånade mätverkyg. För att låna mätverktyg gå till <a href="/låna">Mätverktyg</a>.</i> 
		  </p>
		) : (
		  <p>
			Here you can create a measurement report. Start by selecting an <strong>Order number</strong> — either by choosing a suggestion from the list (pulled from the production orders) or by typing it manually.<br></br>Once an order number is selected, the <strong>Article number</strong> field's suggestions are filtered to the articles on that order; selecting an article automatically fills in Description and Customer if they are empty.<br></br>
			When all values are filled in, click <strong>Save PDF</strong>, then <strong>Save and Download</strong>. Click Save draft to save the current measurement for later.<br></br>
			Choose where the PDF file should be saved, e.g. <i>V:\Mätprotokoll\K12324</i> and check the document before archiving.<br></br>
			Add more details with the button below the measurement table. All details are included in the PDF.<br></br>
			<i>In the list of registered measuring tools, you can only select measuring tools that are personally reserved for you or that you have borrowed. To borrow measuring tools, go to Measuring Tools.</i>
		  </p>
		)}
      </div>

      {/* ---------------- DOCUMENT INFO ---------------- */}
      <div
        className="mätprotokoll-info"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
          gap: "12px",
          marginBottom: "25px",
        }}
      >
        <div className="mätprotokoll-field">
          <label>
            {t.ordernr}
            <input
              type="text"
              list="ordernr-options"
              value={form.ordernr}
              placeholder={t.ordernrPlaceholder}
              onChange={(e) => {
                const value = e.target.value;
                const selectedOrder = uniqueProductionOrders.find((order) => String(order.Ordernr) === value);
                setForm((prev) => ({
                  ...prev,
                  ordernr: value,
                  ...(value !== prev.ordernr
                    ? {
                        artikelnummer: "",
                        benamning: "",
                        kund: selectedOrder?.Kundnamn || "",
                      }
                    : selectedOrder?.Kundnamn
                      ? { kund: selectedOrder.Kundnamn }
                      : {}),
                }));
              }}
            />
            <datalist id="ordernr-options">
              {uniqueProductionOrders.map((o) => (
                <option key={o.Ordernr} value={o.Ordernr}>
                  {o.Kundnamn ? `${o.Kundnamn}` : o.Ordernr}
                </option>
              ))}
            </datalist>
          </label>
        </div>

		<div className="mätprotokoll-field">
		  <label>
			{t.artikelnummer}
			<input
			  type="text"
			  list="artikelnummer-options"
			  value={form.artikelnummer}
			  placeholder={
				articlesForSelectedOrder.length > 0
				  ? t.artikelnummerPlaceholderWithOptions
				  : t.artikelnummerPlaceholderNoOptions
			  }
			  onChange={(e) => {
				const value = e.target.value;
				const match = articlesForSelectedOrder.find(
				  (o) => String(o.Artikelnr) === value
				);

				setForm((prev) => ({
				  ...prev,
				  artikelnummer: value,
				  // Fyll i Benämning och Kund automatiskt vid val från listan,
				  // men skriv inte över dem om användaren redan fyllt i manuellt.
				  benamning:
					match && !prev.benamning
					  ? match.Benämning || prev.benamning
					  : prev.benamning,
				  kund:
					match && !prev.kund
					  ? match.Kundnamn || prev.kund
					  : prev.kund,
				}));
			  }}
			/>
			<datalist id="artikelnummer-options">
			  {articlesForSelectedOrder.map((o) => (
				<option key={o.Artikelnr} value={o.Artikelnr}>
				  {o.Benämning ? `${o.Benämning}` : o.Artikelnr}
				</option>
			  ))}
			</datalist>
		  </label>
		</div>

        <div className="mätprotokoll-field">
          <label>
            {t.benamning}
            <input
              type="text"
              value={form.benamning}
              placeholder={t.benamningPlaceholder}
              onChange={(e) => updateForm("benamning", e.target.value)}
            />
          </label>
        </div>

        <div className="mätprotokoll-field">
          <label>
            {t.ritningsnummer}
            <input
              type="text"
              value={form.ritningsnummer}
              placeholder={t.ritningsnummerPlaceholder}
              onChange={(e) => updateForm("ritningsnummer", e.target.value)}
            />
          </label>
        </div>

        <div className="mätprotokoll-field">
          <label>
            {t.kund}
            <input
              type="text"
              value={form.kund}
              placeholder={t.kundPlaceholder}
              onChange={(e) => updateForm("kund", e.target.value)}
            />
          </label>
        </div>

        <div className="mätprotokoll-field">
          <label>
            {t.operation}
            <input
              list="operationer"
              value={form.operation}
              onChange={(e) => updateForm("operation", e.target.value)}
              placeholder={t.operationPlaceholder}
            />
            {/* Sparat värde är alltid det svenska originalet (canonical) */}
            <datalist id="operationer">
              {OPERATION_OPTIONS.map((op) => (
                <option key={op} value={op}>
                  {lang === "en" ? OPERATION_LABELS_EN[op] : op}
                </option>
              ))}
            </datalist>
          </label>
        </div>

        <div className="mätprotokoll-field">
          <label>
            {t.upprattadAv}
            <select
              disabled={!canEdit}
              value={form.upprattadAv}
              onChange={(e) => updateForm("upprattadAv", e.target.value)}
            >
              <option value="">{t.valjAnvandare}</option>
              {users
                .slice()
                .sort((a, b) => (a.name || "").localeCompare(b.name || "", "sv"))
                .map((u) => (
                  <option key={u._id} value={u.name}>
                    {u.name}
                  </option>
                ))}
              {form.upprattadAv &&
                !users.some((u) => u.name === form.upprattadAv) && (
                  <option value={form.upprattadAv}>{form.upprattadAv}</option>
                )}
            </select>
          </label>
        </div>

        <div className="mätprotokoll-field">
          <label>
            {t.datum}
            <input
              type="date"
              value={form.datum}
              onChange={(e) => updateForm("datum", e.target.value)}
            />
          </label>
        </div>
      </div>

      {Msg && (
        <div
          style={{
            padding: "8px 12px",
            borderRadius: "6px",
            marginBottom: "10px",
            background: Msg.type === "success" ? "#dcfce7" : "#fee2e2",
            color: Msg.type === "success" ? "#15803d" : "#b91c1c",
          }}
        >
          {Msg.text}
          <button style={{ marginLeft: "10px", cursor: "pointer" }} onClick={() => setMsg(null)}>
            ✕
          </button>
        </div>
      )}

      {canEdit && (
        <section style={{ margin: "14px 0 20px", padding: "14px", border: "1px solid var(--panel-border, #d8dee8)", borderRadius: "10px", background: "var(--panel, #fff)" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
            <div>
              <strong>Artikelspecifika mätpunktsmallar</strong>
              <div style={{ fontSize: "0.85rem", opacity: 0.75 }}>Endast Admin och suAdmin kan hantera mallarna. Alla användare kan använda dem.</div>
            </div>
            <button type="button" className="btn-secondary" onClick={() => setTemplatePanelOpen((open) => !open)}>
              {templatePanelOpen ? "Dölj mallhantering" : "Hantera mätpunktsmallar"}
            </button>
          </div>
          {templatePanelOpen && (
            <div style={{ marginTop: 14 }}>
              {templatesLoading ? <p>Laddar mallar…</p> : (
                <>
                  {measurementTemplates.length === 0 ? <p>Inga mätpunktsmallar skapade ännu.</p> : (
                    <div style={{ display: "grid", gap: 8, marginBottom: 14 }}>
                      {measurementTemplates.map((template) => (
                        <div key={template.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap", padding: 10, border: "1px solid var(--panel-border, #d8dee8)", borderRadius: 8 }}>
                          <div>
                            <strong>Artikelnummer: {template.articleNumber}</strong>
                            <div style={{ fontSize: "0.85rem", opacity: 0.75 }}>{template.points?.length || 0} mätpunkter</div>
                          </div>
                          <div style={{ display: "flex", gap: 6 }}>
                            <button type="button" className="btn-secondary" onClick={() => setTemplateDraft({ ...template, points: template.points.map((point) => ({ ...point })) })}>Redigera</button>
                            <button type="button" className="btn-danger" onClick={() => setConfirmDialog({
                              title: "Ta bort mätpunktsmall?",
                              message: `Vill du ta bort mallen för artikelnummer ${template.articleNumber}?`,
                              run: () => deleteMeasurementTemplate(template.id),
                            })} disabled={templatesSaving}>Ta bort</button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                  {!templateDraft ? (
                    <button type="button" className="btn-primary" onClick={() => setTemplateDraft({
                      id: "",
                      articleNumber: "",
                      points: [{ mätpunkt: "1", dimensionskrav: "", plustolerans: "" }],
                    })}>＋ Skapa ny mall</button>
                  ) : (
                    <div style={{ padding: 12, border: "1px solid var(--panel-border, #d8dee8)", borderRadius: 8 }}>
                      <h4 style={{ marginTop: 0 }}>{templateDraft.id ? "Redigera mätpunktsmall" : "Ny mätpunktsmall"}</h4>
                      <div style={{ display: "grid", gridTemplateColumns: "minmax(190px, 320px)", gap: 10 }}>
                        <label className="mätprotokoll-field">Artikelnummer
                          <input value={templateDraft.articleNumber} onChange={(e) => setTemplateDraft((prev) => ({ ...prev, articleNumber: e.target.value }))} placeholder="t.ex. 12345" />
                        </label>
                      </div>
                      <div style={{ display: "grid", gap: 8, marginTop: 12 }}>
                        {templateDraft.points.map((point, index) => (
                          <div key={index} style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr)) auto", gap: 8, alignItems: "end" }}>
                            <label className="mätprotokoll-field">Mätpunkt
                              <input value={point.mätpunkt} onChange={(e) => setTemplateDraft((prev) => ({ ...prev, points: prev.points.map((item, i) => i === index ? { ...item, mätpunkt: e.target.value } : item) }))} />
                            </label>
                            <label className="mätprotokoll-field">Nominellt mått
                              <input value={point.dimensionskrav} onChange={(e) => setTemplateDraft((prev) => ({ ...prev, points: prev.points.map((item, i) => i === index ? { ...item, dimensionskrav: e.target.value } : item) }))} placeholder="t.ex. Ø25" />
                            </label>
                            <label className="mätprotokoll-field">Tolerans
                              <input value={point.plustolerans} onChange={(e) => setTemplateDraft((prev) => ({ ...prev, points: prev.points.map((item, i) => i === index ? { ...item, plustolerans: e.target.value } : item) }))} placeholder="t.ex. ±0,05" />
                            </label>
                            <button type="button" className="btn-danger" disabled={templateDraft.points.length <= 1} onClick={() => setTemplateDraft((prev) => ({ ...prev, points: prev.points.filter((_, i) => i !== index) }))}>−</button>
                          </div>
                        ))}
                      </div>
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 12 }}>
                        <button type="button" className="btn-secondary" disabled={templateDraft.points.length >= 20} onClick={() => setTemplateDraft((prev) => ({ ...prev, points: [...prev.points, { mätpunkt: String(prev.points.length + 1), dimensionskrav: "", plustolerans: "" }] }))}>＋ Lägg till mätpunkt</button>
                        <button type="button" className="btn-primary" disabled={templatesSaving} onClick={saveTemplateDraft}>{templatesSaving ? "Sparar…" : "Spara mall"}</button>
                        <button type="button" className="btn-secondary" disabled={templatesSaving} onClick={() => setTemplateDraft(null)}>Avbryt</button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </section>
      )}

      {matchingMeasurementTemplates.length > 1 && !activeRecordId && (
        <div className="mätprotokoll-template-match" role="status">
          <span>Flera mallar finns för artikelnummer <strong>{form.artikelnummer}</strong>. Öppna mallhanteringen och ta bort eller slå ihop dubbletterna innan mallen används.</span>
        </div>
      )}
      {matchingMeasurementTemplate && !activeRecordId && (
        <div className="mätprotokoll-template-match">
          <span>Mall hittad för artikelnummer: <strong>{matchingMeasurementTemplate.articleNumber}</strong></span>
          <button type="button" className="btn-secondary" onClick={() => applyMeasurementTemplate(matchingMeasurementTemplate)}>Använd mallen igen</button>
        </div>
      )}

      {/* ---------------- MEASUREMENTS ---------------- */}
      <h3>{t.mätpunkter}</h3>
      <div className="mätprotokoll-hint">{lang === "sv" ? "Om toleransfältet lämnas tomt används ISO 2768-m automatiskt för linjära mått 0,5–4000 mm. Ange egen numerisk tolerans, t.ex. ±0,05 eller +0,10/-0,05, om ritningen anger en sådan. För ISO 286, ange H6–H9 (hål) eller h6–h9 (axel), t.ex. nominellt Ø20 och tolerans H7. För tolk: skriv ”tolk” och välj OK/Ej OK." : "If the tolerance field is left blank, ISO 2768-m is applied automatically to linear dimensions from 0.5 to 4000 mm. Enter a numerical tolerance, e.g. ±0.05 or +0.10/-0.05, when the drawing specifies one. For ISO 286, enter H6–H9 (hole) or h6–h9 (shaft), e.g. nominal Ø20 and tolerance H7. For inspection using a thread gauge, pin gauge or other gauge: enter “tolk” in the tolerance field and select OK/Not OK for each part."}</div>

      <div className="mätprotokoll-table-wrapper" style={{ overflowX: "auto", marginBottom: "15px" }}>
        <table
          className="mätprotokoll-table"
          style={{ width: "100%", borderCollapse: "collapse", minWidth: `${1350 + Math.max(0, detailCount - DEFAULT_DETAIL_COUNT) * 105}px` }}
        >
          <thead>
            <tr>
              {[
                lang === "sv" ? "Mätpunkt" : "Point",
                lang === "sv" ? "Nominellt mått" : "Nominal size",
                lang === "sv" ? "Tolerans" : "Tolerance",
                ...getResultFields(detailCount).map((_, index) => lang === "sv" ? `Detalj ${index + 1}` : `Piece ${index + 1}`),
                lang === "sv" ? "Bedömning" : "Assessment",
                lang === "sv" ? "Mätinstrument" : "Instrument",
                lang === "sv" ? "Kommentar" : "Comment",
                "",
              ].map((header, i) => (
                <th key={`${header}-${i}`} style={{ padding: "8px", textAlign: "left" }}>
                  {header}
                </th>
              ))}
            </tr>
          </thead>

          <tbody>
            {measurements.map((row, index) => (
              <tr key={index}>
                {[
                  ["mätpunkt", t.ph.mätpunkt],
                  ["dimensionskrav", t.ph.dimensionskrav],
                  ["plustolerans", t.ph.plustolerans],
                  ...getResultFields(detailCount).map((field) => [field, t.ph.resultat]),
                ].map(([field, placeholder]) => (
                  <td key={field} style={{ padding: "4px" }}>
                    {field.startsWith("resultat_") && isGaugeTolerance(row.plustolerans) ? (
                      <select
                        value={row[field]}
                        onChange={(e) => updateMeasurement(index, field, e.target.value)}
                        style={{ width: "100%", boxSizing: "border-box" }}
                      >
                        <option value="">—</option>
                        <option value="OK">OK</option>
                        <option value="Ej OK">Ej OK</option>
                      </select>
                    ) : (
                      <>
                        <input
                          type="text"
                          value={row[field]}
                          placeholder={placeholder}
                          onChange={(e) => updateMeasurement(index, field, e.target.value)}
                          style={{ width: "100%", boxSizing: "border-box" }}
                        />
                        {field === "plustolerans" && formatToleranceLimits(row) && (
                          <div style={{ fontSize: "0.75rem", marginTop: "3px", color: "var(--text)", whiteSpace: "nowrap" }}>
                            {formatToleranceLimits(row)}
                          </div>
                        )}
                      </>
                    )}
                  </td>
                ))}

                <td style={{ padding: "4px", minWidth: "110px" }}>
                  {getResultFields(detailCount).map((field, i) => {
                    if (!row[field]) return null;
                    const status = getMeasurementStatus(row, field);
                    return (
                      <div key={field} style={{ whiteSpace: "nowrap", fontWeight: 600, color: status === "Godkänd" ? "#15803d" : status === "Underkänd" ? "#b91c1c" : "var(--text)" }}>
                        D{i + 1}: {status || "Ej bedömd"}
                      </div>
                    );
                  })}
                </td>

                {/* Mätinstrument - dropdown. Sparat värde alltid svenskt,
                    visad text översätts. */}
                <td style={{ padding: "4px" }}>
                  <select
                    value={row.matinstrumentId || row.matinstrument}
                    onChange={(e) => {
                      const selectedTool = measuringTools.find((tool) => tool._id === e.target.value);
                      if (selectedTool) {
                        setMeasurements((prev) => prev.map((item, i) => i === index ? {
                          ...item,
                          matinstrumentId: selectedTool._id,
                          matinstrument: `${selectedTool.toolNumber} – ${selectedTool.type}`,
                          matinstrumentSnapshot: {
                            toolNumber: selectedTool.toolNumber,
                            type: selectedTool.type,
                            lastControlDate: selectedTool.lastControlDate || "",
                            controlBlocked: Boolean(selectedTool.controlBlocked),
                          },
                        } : item));
                      } else {
                        updateMeasurement(index, "matinstrument", e.target.value);
                        updateMeasurement(index, "matinstrumentId", "");
                        updateMeasurement(index, "matinstrumentSnapshot", null);
                      }
                    }}
                    style={{ width: "100%", boxSizing: "border-box" }}
                  >
                    <option value="">{t.valjInstrument}</option>
                    {row.matinstrumentId && !measuringTools.some((tool) => tool._id === row.matinstrumentId) && (
                      <option value={row.matinstrumentId}>
                        {(row.matinstrumentSnapshot?.toolNumber && row.matinstrumentSnapshot?.type)
                          ? row.matinstrumentSnapshot.toolNumber + " – " + row.matinstrumentSnapshot.type
                          : row.matinstrument || (lang === "sv" ? "Sparat mätinstrument" : "Saved measuring instrument")}
                        {lang === "sv" ? " (inte i din instrumentlista)" : " (not in your instrument list)"}
                      </option>
                    )}
                    <optgroup label={lang === "sv" ? "Registrerade mätverktyg" : "Registered measuring tools"}>
                      {measuringTools.map((tool) => (
                        <option key={tool._id} value={tool._id}>
                          {tool.toolNumber} – {tool.type}{tool.controlBlocked ? (lang === "sv" ? " (spärrat)" : " (blocked)") : ""}
                        </option>
                      ))}
                    </optgroup>
                    <optgroup label={lang === "sv" ? "Instrumenttyp / manuellt" : "Instrument type / manual"}>
                    {MATINSTRUMENT_OPTIONS.map((opt) => (
                      <option key={opt} value={opt}>
                        {lang === "en" ? MATINSTRUMENT_LABELS_EN[opt] || opt : opt}
                      </option>
                    ))}
                    </optgroup>
                  </select>
                </td>

                <td style={{ padding: "4px", minWidth: "220px" }}>
                  <textarea
                    value={row.kommentar}
                    placeholder={t.ph.kommentar}
                    rows={2}
                    onChange={(e) => updateMeasurement(index, "kommentar", e.target.value)}
                    style={{
                      width: "100%",
                      boxSizing: "border-box",
                      resize: "vertical",
                      fontFamily: "inherit",
                      fontSize: "inherit",
                      padding: "4px",
                    }}
                  />
                </td>

                <td style={{ padding: "4px", textAlign: "center" }}>
                  <button
                    className="btn-danger"
                    type="button"
                    onClick={() => removeMeasurement(index)}
                    disabled={measurements.length === 1}
                  >
                    X
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* ---------------- BUTTONS ---------------- */}
      <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
        <button className="btn-secondary" onClick={addMeasurement}>
          {t.addMeasurement}
        </button>
        <button type="button" className="btn-secondary" onClick={addDetail} disabled={detailCount >= MAX_DETAIL_COUNT}>
          {lang === "sv" ? `＋ Lägg till detalj (${detailCount}/${MAX_DETAIL_COUNT})` : `＋ Add detail (${detailCount}/${MAX_DETAIL_COUNT})`}
        </button>
        <button type="button" className="btn-secondary" onClick={removeDetail} disabled={detailCount <= DEFAULT_DETAIL_COUNT}>
          {lang === "sv" ? "− Ta bort sista detaljen" : "− Remove last detail"}
        </button>

        <button className="btn-primary" onClick={saveToDb} disabled={isSavingDb || isActiveRecordArchived}>
          {isSavingDb ? t.saving : t.saveDraft}
        </button>

        <button
          className="btn-primary"
          onClick={generatePdfPreview}
          disabled={protocolNumberLoading || isActiveRecordArchived}
        >
          {t.savePdf}
        </button>

        <button className="btn-secondary" onClick={clearForm}>
          {t.newReport}
        </button>
      </div>

      {/* ---------------- REGISTRERADE MÄTPROTOKOLL ---------------- */}
      <section className="mätprotokoll-openpanel">
        <h3>{lang === "sv" ? "Registrerade mätprotokoll" : "Registered measurement reports"}
        </h3>
			<div className="mätprotokoll-openpanel-filter">
			  <input
				type="text"
				placeholder={t.filterPlaceholder}
				value={openFilter}
				onChange={(e) => setOpenFilter(e.target.value)}
			  />

			  <button
				type="button"
				className="btn-secondary"
				onClick={() => {
				  setOpenFilter("");
				  setOpenDateFrom("");
				  setOpenDateTo("");
				}}
				title={t.clearFilters}
			  >
				{t.clearFilters}
			  </button>

			  <label className="mätprotokoll-openpanel-sort">
				{t.dateFrom}
				<input
				  type="date"
				  value={openDateFrom}
				  onChange={(e) => setOpenDateFrom(e.target.value)}
				/>
			  </label>

			  <label className="mätprotokoll-openpanel-sort">
				{t.dateTo}
				<input
				  type="date"
				  value={openDateTo}
				  onChange={(e) => setOpenDateTo(e.target.value)}
				/>
			  </label>

			  <label className="mätprotokoll-openpanel-sort">
				{t.sortBy}
				<select value={openSortBy} onChange={(e) => setOpenSortBy(e.target.value)}>
				  <option value="ordernr">{t.ordernr}</option>
				  <option value="artikelnummer">{t.artikelnummer}</option>
				  <option value="protokollnummer">Protokollnummer</option>
				  <option value="benamning">{t.colBenamning}</option>
				  <option value="datum">{t.datum}</option>
				</select>
			  </label>

			  <button
				type="button"
				className="sortdir"
				onClick={() => setOpenSortDir((d) => (d === "asc" ? "desc" : "asc"))}
				title="Byt sorteringsordning"
			  >
				{openSortDir === "asc" ? t.sortAsc : t.sortDesc}
			  </button>
			</div>

          {openListLoading ? (
            <p>{t.loadingList}</p>
          ) : savedList.length === 0 ? (
            <p>{canEdit ? t.noneSavedAdmin : t.noneSavedUser}</p>
          ) : filteredSortedList.length === 0 ? (
            <p className="mätprotokoll-openpanel-empty">{t.noMatch}</p>
          ) : (
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr>
                  <th style={{ color: "var(--header-text)", textAlign: "left", padding: "6px" }}>{t.colOrderArt}</th>
                  <th style={{ color: "var(--header-text)", textAlign: "left", padding: "6px" }}>{t.colProtocol}</th>
                  <th style={{ color: "var(--header-text)", textAlign: "left", padding: "6px" }}>{t.colBenamning}</th>
                  <th style={{ color: "var(--header-text)", textAlign: "left", padding: "6px" }}>{t.colKund}</th>
                  <th style={{ color: "var(--header-text)", textAlign: "left", padding: "6px" }}>{t.colSenast}</th>
                  <th style={{ color: "var(--header-text)", textAlign: "left", padding: "6px" }}>{t.colUpprattad}</th>
                  <th style={{ color: "var(--header-text)", textAlign: "left", padding: "6px" }}>{t.colStatus}</th>
                  <th style={{ padding: "6px" }}></th>
                </tr>
              </thead>
              <tbody>
                {filteredSortedList.map((doc) => (
                  <tr key={doc.matprotokollId}>
                    <td style={{ padding: "6px" }}>
                      {doc.form?.ordernr} / {doc.form?.artikelnummer}
                    </td>
                    <td style={{ padding: "6px", whiteSpace: "nowrap" }}>{doc.form?.protokollnummer || "-"}</td>
                    <td style={{ padding: "6px" }}>{doc.form?.benamning || "-"}</td>
                    <td style={{ padding: "6px" }}>{doc.form?.kund || "-"}</td>
                    <td style={{ padding: "6px", whiteSpace: "nowrap" }}>
                      {doc.updatedAt
                        ? new Date(doc.updatedAt).toLocaleString(lang === "sv" ? "sv-SE" : "en-GB", {
                            year: "numeric",
                            month: "2-digit",
                            day: "2-digit",
                            hour: "2-digit",
                            minute: "2-digit",
                          })
                        : "-"}
                      {doc.updatedBy ? ` (${doc.updatedBy})` : ""}
                    </td>
                    <td style={{ padding: "6px" }}>{doc.form?.upprattadAv || "-"}</td>
                    <td style={{ padding: "6px" }}>{doc.pdfSaved && doc.qualityRecordId ? t.archivedStatus : doc.pdfSaved ? t.legacyPdfStatus : t.draftStatus}</td>
                    <td style={{ padding: "6px" }}>
                      <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                        <button className="btn-primary" onClick={() => openSaved(doc.matprotokollId)}>
                          {t.open}
                        </button>

                        {doc.pdfSaved && doc.qualityRecordId && (
                          <button className="btn-secondary" onClick={() => downloadArchivedPdf(doc)}>
                            {lang === "sv" ? "Ladda ner" : "Download"}
                          </button>
                        )}

                        {(canEdit || !doc.pdfSaved) &&
                          currentUser.role !== "view" &&
                          (confirmDeleteId === doc.matprotokollId ? (
                            <>
                              <span style={{ fontSize: "0.85rem", alignSelf: "center" }}>{t.sure}</span>
                              <button
                                className="btn-danger"
                                onClick={() => deleteSaved(doc.matprotokollId)}
                                disabled={isDeleting}
                              >
                                {t.yes}
                              </button>
                              <button className="btn-primary" onClick={() => setConfirmDeleteId(null)}>
                                {t.no}
                              </button>
                            </>
                          ) : (
                            <button
                              className="btn-danger"
                              onClick={() => setConfirmDeleteId(doc.matprotokollId)}
                            >
                              {t.delete}
                            </button>
                          ))}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </section>

      {pendingPdfUrl && (
        <div role="dialog" aria-modal="true" aria-label={lang === "sv" ? "Granska mätprotokoll PDF" : "Review measurement report PDF"} style={{ position: "fixed", inset: 0, zIndex: 10000, background: "rgba(0,0,0,.72)", display: "flex", flexDirection: "column", padding: "2vh 2vw" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, color: "#fff", marginBottom: 10 }}>
            <strong>{lang === "sv" ? `Granska mätprotokoll – ${form.protokollnummer}` : `Review measurement report – ${form.protokollnummer}`}</strong>
            <button type="button" className="btn-secondary" onClick={() => { setPendingPdfUrl(""); setPendingPdfBlob(null); }}>{lang === "sv" ? "Stäng" : "Close"}</button>
          </div>
          <PdfDocumentPreview blob={pendingPdfBlob} lang={lang} />
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, paddingTop: 10 }}>
            <button type="button" className="btn-secondary" onClick={() => { setPendingPdfUrl(""); setPendingPdfBlob(null); }} disabled={isArchivingPdf}>{lang === "sv" ? "Avbryt" : "Cancel"}</button>
            <button type="button" className="btn-primary" onClick={archiveAndDownloadPdf} disabled={isArchivingPdf}>
              {isArchivingPdf ? (
                <span className="mätprotokoll-archive-loading">
                  <span className="mätprotokoll-spinner" aria-hidden="true" />
                  {lang === "sv" ? "Arkiverar…" : "Archiving…"}
                </span>
              ) : (lang === "sv" ? "Spara och Ladda ner" : "Save and Download")}
            </button>
          </div>
        </div>
      )}
      <ConfirmDialog open={Boolean(confirmDialog)} title={confirmDialog?.title} message={confirmDialog?.message} confirmLabel={lang === "sv" ? "Ta bort" : "Remove"} onCancel={() => setConfirmDialog(null)} onConfirm={() => { const action = confirmDialog?.run; setConfirmDialog(null); action?.(); }} />

    </div>
  );
}
