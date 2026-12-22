import { useEffect, useLayoutEffect, useRef } from "react";
import { API_URL } from "../config";
import { useSettings, getPDFLogo } from "./SettingsContext";

const PLUGIN_BRIDGE_VERSION = 1;
const MAX_REQUEST_ID_LENGTH = 100;
const MAX_REQUESTS_PER_WINDOW = 15;
const REQUEST_WINDOW_MS = 10000;

function isRequestId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_REQUEST_ID_LENGTH;
}

/**
 * Visar ett externt plugin i en isolerad iframe.
 *
 * Pluginet kan endast begära operationer som uttryckligen godkänts.
 * HTTP-anropet görs av värdsidan; Pulstavlans token skickas aldrig till iframen.
 */
export default function PluginFrame({ plugin, theme = "light", widget = null, userRole = null }) {
  const frameRef = useRef(null);
  const { settings } = useSettings();

  useLayoutEffect(() => {
    let initialized = false;
    let disposed = false;
    const pending = new Set();
    const requestTimes = [];

    const postToPlugin = (message) => {
      const frame = frameRef.current;
      if (!disposed && frame?.contentWindow) {
        frame.contentWindow.postMessage({
          namespace: "pulstavla",
          bridgeVersion: PLUGIN_BRIDGE_VERSION,
          ...message,
        }, "*");
      }
    };

    const handleApiRequest = async (message) => {
      if (!initialized || !isRequestId(message.requestId)) return;
      const operationRoutes = {
        ping: { capability: "api.ping", path: "ping" },
        "profile.read": { capability: "api.profile.read", path: "profile" },
        "activities.read": { capability: "api.activities.read", path: "activities" },
        "activities.write": { capability: "api.activities.write", path: "activities/write", write: true },
        "orders.read": { capability: "api.orders.read", path: "orders" },
        "documents.read": { capability: "api.documents.read", path: "documents" },
        "documents.write": { capability: "api.documents.write", path: "documents/write", write: true },
        "documents.revisions.read": { capability: "api.documents.read", path: "documents/revisions", payload: true },
        "documents.upload": { capability: "api.documents.write", path: "documents/upload", fileWrite: true },
        "documents.revisions.write": { capability: "api.documents.write", path: "documents/revisions/upload", fileWrite: true },
        "documents.file.download": { capability: "api.documents.read", path: "documents/file", payload: true, download: true },
        "documents.reviewers.read": { capability: "api.documents.write", path: "documents/reviewers" , payload: false },
        "documents.workflow.read": { capability: "api.documents.read", path: "documents/workflow", payload: true },
        "documents.workflow.submit": { capability: "api.documents.write", path: "documents/workflow/submit", write: true },
        "documents.archive": { capability: "api.documents.write", path: "documents/archive", write: true },
        "documents.delete": { capability: "api.documents.write", path: "documents/delete", write: true },
        "documents.review": { capability: "api.documents.write", path: "documents/workflow/review", write: true },
        "documents.approval": { capability: "api.documents.write", path: "documents/workflow/approval", write: true },
        "measuring-tools.read": { capability: "api.measuring-tools.read", path: "measuring-tools" },
        "measuring-tools.write": { capability: "api.measuring-tools.write", path: "measuring-tools/write", write: true },
        "nonconformities.read": { capability: "api.nonconformities.read", path: "nonconformities" },
        "nonconformities.me": { capability: "api.nonconformities.read", path: "nonconformities/me" },
        "nonconformities.users.read": { capability: "api.nonconformities.read", path: "nonconformities/users" },
        "nonconformities.history": { capability: "api.nonconformities.read", path: "nonconformities/history", payload: true },
        "nonconformities.write": { capability: "api.nonconformities.write", path: "nonconformities/write", write: true },
        "nonconformities.workflow.submit": { capability: "api.nonconformities.write", path: "nonconformities/workflow/submit", write: true },
        "nonconformities.workflow.decision": { capability: "api.nonconformities.write", path: "nonconformities/workflow/decision", write: true },
      };
      const operation = operationRoutes[message.operation];
      if (!operation || !plugin.capabilities?.includes(operation.capability)) {
        postToPlugin({ type: "api-response", requestId: message.requestId, error: { code: "PERMISSION_DENIED", message: "Pluginet saknar godkänd behörighet för operationen." } });
        return;
      }

      let requestBody;
      const headers = { Authorization: `Bearer ${localStorage.getItem("token") || ""}` };
      if (!headers.Authorization || headers.Authorization === "Bearer ") {
        postToPlugin({ type: "api-response", requestId: message.requestId, error: { code: "AUTH_REQUIRED", message: "Logga in i Pulstavlan igen." } });
        return;
      }

      if (operation.fileWrite) {
        const payload = message.payload;
        const binaryData = payload?.fileData;
        const isArrayBuffer = Object.prototype.toString.call(binaryData) === "[object ArrayBuffer]";
        if (!payload || typeof payload !== "object" || Array.isArray(payload) || !isArrayBuffer ||
            typeof payload.fileName !== "string" || !payload.fileName.trim() || payload.fileName.length > 255) {
          postToPlugin({ type: "api-response", requestId: message.requestId, error: { code: "INVALID_REQUEST", message: "Uppladdningen saknar en giltig fil." } });
          return;
        }
        if (binaryData.byteLength <= 0 || binaryData.byteLength > 5 * 1024 * 1024) {
          postToPlugin({ type: "api-response", requestId: message.requestId, error: { code: "FILE_SIZE_INVALID", message: "Filen måste vara större än 0 byte och högst 5 MB." } });
          return;
        }
        const formData = new FormData();
        for (const [key, value] of Object.entries(payload)) {
          if (key === "fileData" || key === "fileName" || key === "fileType") continue;
          if (!/^[a-zA-Z][a-zA-Z0-9]{0,39}$/.test(key) || !["string", "number", "boolean"].includes(typeof value)) {
            postToPlugin({ type: "api-response", requestId: message.requestId, error: { code: "INVALID_REQUEST", message: "Uppladdningen innehåller ogiltiga formulärfält." } });
            return;
          }
          formData.append(key, String(value));
        }
        const fileBlob = new Blob([binaryData], { type: typeof payload.fileType === "string" ? payload.fileType : "application/octet-stream" });
        formData.append("file", fileBlob, payload.fileName);
        requestBody = formData;
      } else if (operation.write || operation.payload) {
        if (!message.payload || typeof message.payload !== "object" || Array.isArray(message.payload)) {
          postToPlugin({ type: "api-response", requestId: message.requestId, error: { code: "INVALID_REQUEST", message: "Operationen kräver ett payload-objekt." } });
          return;
        }
        let serialized;
        try { serialized = JSON.stringify(message.payload); } catch {
          postToPlugin({ type: "api-response", requestId: message.requestId, error: { code: "INVALID_REQUEST", message: "Begärans innehåll kunde inte läsas." } });
          return;
        }
        if (!serialized || serialized.length > 16000) {
          postToPlugin({ type: "api-response", requestId: message.requestId, error: { code: "PAYLOAD_TOO_LARGE", message: "Begäran får vara högst 16 kB utöver eventuell fil." } });
          return;
        }
        headers["Content-Type"] = "application/json";
        requestBody = serialized;
      } else if (message.payload !== undefined) {
        postToPlugin({ type: "api-response", requestId: message.requestId, error: { code: "INVALID_REQUEST", message: "Operationen accepterar inget payload." } });
        return;
      }
      if (pending.has(message.requestId)) return;

      const now = Date.now();
      while (requestTimes.length && now - requestTimes[0] > REQUEST_WINDOW_MS) requestTimes.shift();
      if (requestTimes.length >= MAX_REQUESTS_PER_WINDOW) {
        postToPlugin({ type: "api-response", requestId: message.requestId, error: { code: "RATE_LIMITED", message: "För många API-anrop. Försök igen om en stund." } });
        return;
      }

      requestTimes.push(now);
      pending.add(message.requestId);
      try {
        const response = await fetch(`${API_URL}/plugins/${encodeURIComponent(plugin.id)}/api/${operation.path}`, {
          method: "POST",
          headers,
          body: requestBody === undefined ? "{}" : requestBody,
          cache: "no-store",
        });
        if (!response.ok) {
          const errorBody = await response.json().catch(() => ({}));
          const code = response.status === 401 ? "AUTH_REQUIRED" : response.status === 403 ? "PERMISSION_DENIED" : response.status === 404 ? "NOT_FOUND" : response.status === 413 ? "FILE_TOO_LARGE" : "API_ERROR";
          const messageText = errorBody.error || (code === "AUTH_REQUIRED" ? "Logga in i Pulstavlan igen." : code === "PERMISSION_DENIED" ? "Du saknar behörighet för åtgärden." : code === "NOT_FOUND" ? "Dokumentet eller filen hittades inte." : code === "FILE_TOO_LARGE" ? "Filen är större än tillåtet." : "API-anropet kunde inte genomföras.");
          postToPlugin({ type: "api-response", requestId: message.requestId, error: { code, message: messageText } });
          return;
        }
        if (operation.download) {
          const blob = await response.blob();
          const disposition = response.headers.get("content-disposition") || "";
          const filenameMatch = disposition.match(/filename\*=UTF-8''([^;]+)|filename="?([^";]+)"?/i);
          let fileName = "dokument";
          try { fileName = decodeURIComponent(filenameMatch?.[1] || filenameMatch?.[2] || fileName); } catch {}
          postToPlugin({ type: "api-response", requestId: message.requestId, result: { blob, fileName } });
        } else {
          const result = await response.json().catch(() => ({}));
          postToPlugin({ type: "api-response", requestId: message.requestId, result });
        }
      } catch {
        postToPlugin({ type: "api-response", requestId: message.requestId, error: { code: "NETWORK_ERROR", message: "Pulstavlans API kunde inte nås." } });
      } finally {
        pending.delete(message.requestId);
      }
    };

    const handleMessage = (event) => {
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow || event.origin !== "null") return;

      const message = event.data;
      if (!message || typeof message !== "object" || Array.isArray(message)) return;
      if (message.namespace !== "pulstavla" || message.bridgeVersion !== PLUGIN_BRIDGE_VERSION) return;

      if (message.type === "ready") {
        if (initialized) return;
        if (message.apiVersion !== plugin.apiVersion) {
          postToPlugin({ type: "error", code: "API_VERSION_MISMATCH" });
          return;
        }
        initialized = true;
        void getPDFLogo().then((logo) => {
          postToPlugin({
            type: "init",
            plugin: { id: plugin.id, apiVersion: plugin.apiVersion },
            theme: theme === "dark" ? "dark" : "light",
            userRole,
            capabilities: Array.isArray(plugin.capabilities) ? plugin.capabilities : [],
            mode: widget ? "widget" : "app",
            widget: widget ? { id: widget.id, label: widget.label, group: widget.group, description: widget.description } : null,
            pdfBranding: {
              settings: { company: settings?.company || "", address: settings?.address || "", email: settings?.email || "" },
              logoDataUrl: logo?.dataUrl || null,
              logoAspect: logo?.aspect || 1,
            },
          });
        });
        return;
      }

      if (message.type === "ping" && initialized && isRequestId(message.requestId)) {
        postToPlugin({ type: "pong", requestId: message.requestId });
        return;
      }

      if (message.type === "api-request") {
        void handleApiRequest(message);
      }
    };

    window.addEventListener("message", handleMessage);
    return () => {
      disposed = true;
      pending.clear();
      window.removeEventListener("message", handleMessage);
    };
  }, [plugin.id, plugin.apiVersion, plugin.capabilities]);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame?.contentWindow) return;
    frame.contentWindow.postMessage({
      namespace: "pulstavla",
      bridgeVersion: PLUGIN_BRIDGE_VERSION,
      type: "theme-change",
      theme: theme === "dark" ? "dark" : "light",
    }, "*");
  }, [theme]);

  return (
    <iframe
      ref={frameRef}
      className={widget ? "installed-plugin-frame plugin-dashboard-widget-frame" : "installed-plugin-frame"}
      title={widget ? widget.label : plugin.name}
      src={`/plugin-view/${encodeURIComponent(plugin.id)}${widget ? `?widget=${encodeURIComponent(widget.id)}` : ""}`}
      sandbox="allow-scripts allow-downloads"
      referrerPolicy="no-referrer"
    />
  );
}
