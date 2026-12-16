import { useLayoutEffect, useRef } from "react";

const PLUGIN_BRIDGE_VERSION = 1;
const MAX_REQUEST_ID_LENGTH = 100;

function isRequestId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_REQUEST_ID_LENGTH;
}

/**
 * Visar ett externt plugin i en isolerad iframe.
 *
 * Bryggan tillåter endast en versionskontrollerad handshake och ping/pong.
 * Inga Pulstavla-data, tokens eller API-funktioner exponeras i detta steg.
 */
export default function PluginFrame({ plugin }) {
  const frameRef = useRef(null);

  useLayoutEffect(() => {
    let initialized = false;

    const handleMessage = (event) => {
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow || event.origin !== "null") return;

      const message = event.data;
      if (!message || typeof message !== "object" || Array.isArray(message)) return;
      if (message.namespace !== "pulstavla" || message.bridgeVersion !== PLUGIN_BRIDGE_VERSION) return;

      if (message.type === "ready") {
        if (initialized) return;

        if (message.apiVersion !== plugin.apiVersion) {
          frame.contentWindow.postMessage({
            namespace: "pulstavla",
            bridgeVersion: PLUGIN_BRIDGE_VERSION,
            type: "error",
            code: "API_VERSION_MISMATCH",
          }, "*");
          return;
        }

        initialized = true;
        frame.contentWindow.postMessage({
          namespace: "pulstavla",
          bridgeVersion: PLUGIN_BRIDGE_VERSION,
          type: "init",
          plugin: { id: plugin.id, apiVersion: plugin.apiVersion },
          capabilities: [],
        }, "*");
        return;
      }

      if (message.type === "ping" && initialized && isRequestId(message.requestId)) {
        frame.contentWindow.postMessage({
          namespace: "pulstavla",
          bridgeVersion: PLUGIN_BRIDGE_VERSION,
          type: "pong",
          requestId: message.requestId,
        }, "*");
      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [plugin.id, plugin.apiVersion]);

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
