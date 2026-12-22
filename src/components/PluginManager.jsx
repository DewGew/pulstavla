import { useEffect, useState } from "react";
import { apiFetch } from "../api";
import { PLUGIN_PERMISSION_CATALOG } from "../../shared/pluginContract.js";
import "./PluginManager.css";

export default function PluginManager() {
  const [plugins, setPlugins] = useState([]);
  const [file, setFile] = useState(null);
  const [loading, setLoading] = useState(true);
  const [installing, setInstalling] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [pluginToUninstall, setPluginToUninstall] = useState(null);
  const [uninstalling, setUninstalling] = useState(false);

  async function loadPlugins() {
    setLoading(true);
    try {
      const response = await apiFetch("/plugins/manage");
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Kunde inte läsa plugins.");
      setPlugins(Array.isArray(data.plugins) ? data.plugins : []);
      window.dispatchEvent(new Event("pluginsUpdated"));
      setError("");
    } catch (err) {
      setError(err.message || "Kunde inte läsa plugins.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { loadPlugins(); }, []);

  async function installPlugin(event) {
    event.preventDefault();
    if (!file) return setError("Välj en ZIP-fil först.");
    setInstalling(true);
    setError("");
    setMessage("");
    try {
      const body = new FormData();
      body.append("plugin", file);
      const response = await apiFetch("/plugins/install", { method: "POST", body });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Installationen misslyckades.");
      setMessage(data.message || "Pluginet installerades.");
      setFile(null);
      event.target.reset();
      await loadPlugins();
    } catch (err) {
      setError(err.message || "Installationen misslyckades.");
    } finally {
      setInstalling(false);
    }
  }

  async function updatePlugin(id, action, value) {
    setError("");
    setMessage("");
    try {
      const response = await apiFetch(`/plugins/${encodeURIComponent(id)}/${action}`, {
        method: "PUT",
        body: JSON.stringify(value),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Kunde inte uppdatera pluginet.");
      setMessage(data.message || "Pluginet uppdaterades.");
      await loadPlugins();
    } catch (err) {
      setError(err.message || "Kunde inte uppdatera pluginet.");
    }
  }

  async function uninstallPlugin(plugin) {
    setUninstalling(true);
    setError("");
    setMessage("");
    try {
      const response = await apiFetch(`/plugins/${encodeURIComponent(plugin.id)}`, { method: "DELETE" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Kunde inte avinstallera pluginet.");
      setMessage("Pluginet avinstallerades. Eventuell plugin-data har lämnats kvar.");
      setPluginToUninstall(null);
      await loadPlugins();
    } catch (err) {
      setError(err.message || "Kunde inte avinstallera pluginet.");
    } finally {
      setUninstalling(false);
    }
  }

  return (
    <section className="plugin-manager">
      <header className="plugin-manager-header">
        <div>
          <p className="plugin-manager-eyebrow">PULSTAVLAN · ADMINISTRATION</p>
          <h1>Pluginhanteraren</h1>
          <p className="plugin-manager-intro">Installera och hantera tillägg i Pulstavlan.</p>
        </div>
      </header>

      <form className="plugin-install-panel" onSubmit={installPlugin}>
        <div>
          <h3>Installera plugin</h3>
          <p>Välj ett ZIP-paket som innehåller manifest.json och en HTML-startfil.</p>
        </div>
        <label className="plugin-file-input">
          <span>Pluginpaket (.zip)</span>
          <input type="file" accept=".zip,application/zip" onChange={(event) => setFile(event.target.files?.[0] || null)} />
        </label>
        <button type="submit" disabled={!file || installing}>
          {installing ? "Installerar…" : "Installera plugin"}
        </button>
      </form>

      {message && <p className="plugin-message success" role="status">{message}</p>}
      {error && <p className="plugin-message error" role="alert">{error}</p>}

      <div className="plugin-list-heading">
        <h3>Installerade plugins</h3>
        <button type="button" className="plugin-refresh" onClick={loadPlugins} disabled={loading}>Uppdatera</button>
      </div>

      {loading ? <p>Läser installerade plugins…</p> : plugins.length === 0 ? (
        <div className="plugin-empty">Inga plugins är installerade ännu.</div>
      ) : (
        <div className="plugin-list">
          {plugins.map((plugin) => (
            <article className="plugin-card" key={plugin.id}>
              <div className="plugin-card-main">
                <div className="plugin-card-title">
                  <h3>{plugin.name}</h3>
                  <span className={plugin.enabled ? "plugin-status active" : "plugin-status"}>
                    {plugin.enabled ? "Aktiv" : "Inaktiv"}
                  </span>
                  {plugin.source === "builtin" && <span className="plugin-status">Inbyggd</span>}
                </div>
                <p>{plugin.description || "Ingen beskrivning."}</p>
                {plugin.id === "measuring-tools" && plugin.source === "builtin" && (
                  <div className="plugin-public-access">
                    <strong>Publik utlåning</strong>
                    <label className="plugin-public-access-option">
                      <input
                        type="checkbox"
                        checked={plugin.publicLoanMenuEnabled !== false}
                        disabled={!plugin.enabled}
                        onChange={(event) => updatePlugin(plugin.id, "public-access", {
                          publicLoanMenuEnabled: event.target.checked,
                          publicLoanPageEnabled: plugin.publicLoanPageEnabled !== false,
                        })}
                      />
                      <span>Visa menyvalet ”Låna mätverktyg” i Pulstavlan</span>
                    </label>
                    <label className="plugin-public-access-option">
                      <input
                        type="checkbox"
                        checked={plugin.publicLoanPageEnabled !== false}
                        disabled={!plugin.enabled}
                        onChange={(event) => updatePlugin(plugin.id, "public-access", {
                          publicLoanMenuEnabled: plugin.publicLoanMenuEnabled !== false,
                          publicLoanPageEnabled: event.target.checked,
                        })}
                      />
                      <span>Tillåt publik sida på /låna</span>
                    </label>
                    {!plugin.enabled && <small>Aktivera Mätverktyg för att ändra dessa inställningar.</small>}
                  </div>
                )}
                <small>{plugin.source === "builtin" ? "Inbyggd funktion" : `Version ${plugin.version}`} · ID: {plugin.id}</small>
                {plugin.permissions?.length > 0 && (
                  <div className="plugin-permissions">
                    <strong>Begärda behörigheter</strong>
                    <p>Välj vilka behörigheter som administrativt godkänns. Godkännandet ger ännu ingen dataåtkomst.</p>
                    {plugin.permissions.map((permission) => {
                      const definition = PLUGIN_PERMISSION_CATALOG[permission];
                      if (!definition) return null;
                      const approved = plugin.approvedPermissions?.includes(permission) === true;
                      return (
                        <label className="plugin-permission-option" key={permission}>
                          <input
                            type="checkbox"
                            checked={approved}
                            onChange={(event) => {
                              const next = new Set(plugin.approvedPermissions || []);
                              if (event.target.checked) next.add(permission);
                              else next.delete(permission);
                              updatePlugin(plugin.id, "permissions", { permissions: [...next] });
                            }}
                          />
                          <span>
                            <strong>{definition.label}</strong>
                            <small>{definition.description} · {definition.risk === "high" ? "Högre risk" : "Lägre risk"} · {approved ? "Godkänd" : "Inte godkänd"}</small>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                )}
                {plugin.hasServerCode && (
                  <div className="plugin-warning">
                    Paketet innehåller serverkod. Den körs aldrig direkt från ZIP-filen. Även efter godkänd granskning måste serverdelen integreras separat i en betrodd serverversion.
                    <div className="plugin-review-row">
                      <span>{plugin.serverCodeApproved ? "Granskning godkänd – separat driftsättning krävs" : "Väntar på superadministratörens granskning"}</span>
                      <button
                        type="button"
                        onClick={() => updatePlugin(plugin.id, "server-approval", { approved: !plugin.serverCodeApproved })}
                      >
                        {plugin.serverCodeApproved ? "Återkalla godkännande" : "Godkänn granskning"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
              <div className="plugin-card-actions">
                {!plugin.hasServerCode && (
                  <button type="button" onClick={() => updatePlugin(plugin.id, "enabled", { enabled: !plugin.enabled })}>
                    {plugin.enabled ? "Inaktivera" : "Aktivera"}
                  </button>
                )}
                {plugin.source !== "builtin" && (
                  <button type="button" className="plugin-uninstall" onClick={() => setPluginToUninstall(plugin)}>Avinstallera</button>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
      {pluginToUninstall && (
        <div className="plugin-confirm-backdrop">
          <section className="plugin-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="plugin-confirm-title">
            <h2 id="plugin-confirm-title">Avinstallera plugin</h2>
            <p>Vill du avinstallera <strong>{pluginToUninstall.name}</strong>?</p>
            <p>Pluginets sparade data lämnas kvar.</p>
            <div className="plugin-confirm-actions">
              <button type="button" onClick={() => setPluginToUninstall(null)} disabled={uninstalling}>Avbryt</button>
              <button type="button" className="plugin-confirm-delete" onClick={() => uninstallPlugin(pluginToUninstall)} disabled={uninstalling}>
                {uninstalling ? "Avinstallerar…" : "Avinstallera"}
              </button>
            </div>
          </section>
        </div>
      )}
      <p className="plugin-manager-note">
        Plugindata lagras separat från själva pluginpaketet. Avinstallation tar bort programfilerna men raderar inte pluginets sparade data.
      </p>
    </section>
  );
}
