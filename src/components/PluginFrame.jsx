import { useLayoutEffect, useRef } from "react";
import { API_URL } from "../config";

const PLUGIN_BRIDGE_VERSION = 1;
const MAX_REQUEST_ID_LENGTH = 100;
const MAX_REQUESTS_PER_WINDOW = 5;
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
export default function PluginFrame({ plugin }) {
  const frameRef = useRef(null);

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
        ping: { capability: "api.ping", path: "ping", write: false },
        "profile.read": { capability: "api.profile.read", path: "profile", write: false },
        "activities.read": { capability: "api.activities.read", path: "activities", write: false },
        "activities.write": { capability: "api.activities.write", path: "activities/write", write: true },
        "orders.read": { capability: "api.orders.read", path: "orders", write: false },
        "documents.read": { capability: "api.documents.read", path: "documents", write: false },
        "documents.write": { capability: "api.documents.write", path: "documents/write", write: true },
        "measuring-tools.read": { capability: "api.measuring-tools.read", path: "measuring-tools", write: false },
        "measuring-tools.write": { capability: "api.measuring-tools.write", path: "measuring-tools/write", write: true },
      };
      const operation = operationRoutes[message.operation];
      if (!operation || !plugin.capabilities?.includes(operation.capability)) {
        postToPlugin({ type: "api-response", requestId: message.requestId, error: { code: "PERMISSION_DENIED", message: "Pluginet saknar godkänd behörighet för operationen." } });
        return;
      }
      let requestBody = {};
      if (operation.write) {
        if (!message.payload || typeof message.payload !== "object" || Array.isArray(message.payload)) {
          postToPlugin({ type: "api-response", requestId: message.requestId, error: { code: "INVALID_REQUEST", message: "Skrivoperationen kräver ett payload-objekt." } });
          return;
        }
        let serialized;
        try { serialized = JSON.stringify(message.payload); } catch {
          postToPlugin({ type: "api-response", requestId: message.requestId, error: { code: "INVALID_REQUEST", message: "Begärans innehåll kunde inte läsas." } });
          return;
        }
        if (!serialized || serialized.length > 16000) {
          postToPlugin({ type: "api-response", requestId: message.requestId, error: { code: "PAYLOAD_TOO_LARGE", message: "Begäran får vara högst 16 kB." } });
          return;
        }
        requestBody = message.payload;
      } else if (message.payload !== undefined) {
        postToPlugin({ type: "api-response", requestId: message.requestId, error: { code: "INVALID_REQUEST", message: "Läsoperationer accepterar inget payload." } });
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
        const token = localStorage.getItem("token");
        if (!token) {
          postToPlugin({ type: "api-response", requestId: message.requestId, error: { code: "AUTH_REQUIRED", message: "Logga in i Pulstavlan igen." } });
          return;
        }

        const response = await fetch(`${API_URL}/plugins/${encodeURIComponent(plugin.id)}/api/${operation.path}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify(requestBody),
          cache: "no-store",
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) {
          const code = response.status === 401 ? "AUTH_REQUIRED" : response.status === 404 ? "PLUGIN_UNAVAILABLE" : "API_ERROR";
          postToPlugin({ type: "api-response", requestId: message.requestId, error: { code, message: code === "AUTH_REQUIRED" ? "Logga in i Pulstavlan igen." : code === "PLUGIN_UNAVAILABLE" ? "Pluginet är inte längre aktivt." : "API-anropet kunde inte genomföras." } });
          return;
        }
        postToPlugin({ type: "api-response", requestId: message.requestId, result });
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
        postToPlugin({
          type: "init",
          plugin: { id: plugin.id, apiVersion: plugin.apiVersion },
          capabilities: Array.isArray(plugin.capabilities) ? plugin.capabilities : [],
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

  return (
    <iframe
      ref={frameRef}
      className="installed-plugin-frame"
      title={plugin.name}
      src={`/plugin-view/${encodeURIComponent(plugin.id)}`}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
    />
  );
}
