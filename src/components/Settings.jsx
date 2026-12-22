import { useEffect, useState } from "react";
import { apiFetch } from "../api";
import { VERSION } from "../config";
import AdminUsers from "./AdminUsers";
import "./Settings.css";
import ConfirmDialog from "./ConfirmDialog";

const year = new Date().getFullYear();
const YEAR_LABEL = (year - 2) + "/" + (year - 1)

export default function Settings() {
	const [settings, setSettings] = useState(null);
	const [settingsError, setSettingsError] = useState("");

	const [company, setCompany] = useState("");
	const [address, setAddress] = useState("");
	const [email, setEmail] = useState("");
	const [quickLinkUrl, setQuickLinkUrl] = useState("");
	const [quickLinkLabel, setQuickLinkLabel] = useState("");
	
	const [interval, setIntervalValue] = useState(10000);
	const [lat, setLat] = useState(56.1612);
	const [lon, setLon] = useState(15.5869);
	const [qual, setQual] = useState(0);
	const [qual2, setQual2] = useState(0);
	const [yearLabel, setYearLabel] = useState("");

	const [machines, setMachines] = useState([]);
	const [machineGroups, setMachineGroups] = useState({});

	const [newGroupKey, setNewGroupKey] = useState("");
	const [newGroupLabel, setNewGroupLabel] = useState("");

	const [newMachineName, setNewMachineName] = useState("");
	const [newMachineGroup, setNewMachineGroup] = useState("");
	const [checklists, setChecklists] = useState({});

	const [saving, setSaving] = useState(false);
	const [message, setMessage] = useState("");
	const [activeTab, setActiveTab] = useState("general");
	const [checklistPluginEnabled, setChecklistPluginEnabled] = useState(null);
	const [selectedGroup, setSelectedGroup] = useState("");
	const [mcpUsers, setMcpUsers] = useState([]);
	const [mcpAllowedUsers, setMcpAllowedUsers] = useState([]);
	const [mcpConnectionStatus, setMcpConnectionStatus] = useState({});
	const [mcpEnabled, setMcpEnabled] = useState(true);
	const [mcpToggleSaving, setMcpToggleSaving] = useState(false);
	const [mcpLoading, setMcpLoading] = useState(false);
	const [mcpSaving, setMcpSaving] = useState(false);
	const [maintenanceEnabled, setMaintenanceEnabled] = useState(false);
	const [maintenanceSaving, setMaintenanceSaving] = useState(false);
	const [maintenanceConfirm, setMaintenanceConfirm] = useState(null);
	const [maintenanceModalError, setMaintenanceModalError] = useState("");
	const [logoutAllConfirm, setLogoutAllConfirm] = useState(false);
	const [logoutAllModalError, setLogoutAllModalError] = useState("");
	const [confirmAction, setConfirmAction] = useState(null);

	const token = localStorage.getItem("token");
	const currentUser = JSON.parse(localStorage.getItem("user"));
	const canEdit = currentUser?.role === "suAdmin";
	const canManageMcp = ["admin", "suAdmin"].includes(currentUser?.role);

  useEffect(() => {
    let active = true;
    const loadChecklistPlugin = async () => {
      try {
        const response = await apiFetch("/plugins/active", {
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        if (!response.ok) throw new Error("HTTP " + response.status);
        const data = await response.json();
        const enabled = Array.isArray(data.plugins) &&
          data.plugins.some((plugin) => plugin.id === "checklist" && plugin.enabled === true);
        if (active) setChecklistPluginEnabled(enabled);
      } catch (error) {
        console.warn("Kunde inte läsa checklistpluginets status:", error);
        if (active) setChecklistPluginEnabled(false);
      }
    };

    loadChecklistPlugin();
    window.addEventListener("pluginsUpdated", loadChecklistPlugin);
    return () => {
      active = false;
      window.removeEventListener("pluginsUpdated", loadChecklistPlugin);
    };
  }, [token]);

  useEffect(() => {
    if (checklistPluginEnabled === false && activeTab === "checklistor") {
      setActiveTab("general");
    }
  }, [checklistPluginEnabled, activeTab]);

	const [imageExists, setImageExists] = useState(true);
	
	const FRAS_DEFAULT_CHECKLIST = {
			weekly: {
				title: "Veckokontroll / Weekly check",
				tasks: [
					"Kolla oljenivån / Check oil levels",
					"Kolla kylvattennivå / Check cooling water levels",
					"Rensa alla spånor / Clear all chips",
					"Spola maskinen rent / Rinse the machine clean",
					"Kolla filter för TSC / Check filter",
					"Rensa rutorna / Clean windows",
					"Städa maskinen utanpå / Clean outside",
					"Moppa golvet runt maskinen / Mop floor",
					"Lämna tillbaka verktyg / Return tools",
					"Rengöring av spindelkona / Cleaning the spindle cone",
				],
			},
			monthly: {
				title: "Månadskontroll / Monthly check",
				tasks: [
					"Städa uppe på maskinen / Clean on top",
					"Kör oljeseparator / Run oil separator",
					"Kontrollera nödstopp / Check emergency stop",
				],
			},
			halfyear: {
				title: "Halvårs kontroll / Halfyear check",
				tasks: [
					"Töm spånlådan på kyltanken / Clean chip basket",
					"Avlägsna spånor från kyltanken / Remove chips",
					"Inventera och släng onödigt / Take inventory and throw away unnecessary things",
					"Kalibrering av spindel kast och nollpunkter / Calibration of spindle runout and zero points",
				],
			},
			yearly: {
				title: "Årlig kontroll / Yearly check",
				tasks: [
					"Kolla oljefilter / Check oil filter",
					"Kontrollera luftfilter / Check air filter",
				],
			},
		};


  useEffect(() => {
    apiFetch("/maintenance-status", {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((res) => res.ok ? res.json() : null)
      .then((data) => {
        if (data) setMaintenanceEnabled(data.maintenance === true);
      })
      .catch((err) => console.warn("Kunde inte läsa underhållsstatus:", err));
  }, []);

  useEffect(() => {
    if (!canManageMcp) return;
    apiFetch("/mcp/config", {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((res) => {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then((data) => setMcpEnabled(data.enabled !== false))
      .catch((err) => {
        console.error("Kunde inte hämta MCP-serverns status:", err);
        setMessage("Kunde inte hämta MCP-serverns status");
      });

    setMcpLoading(true);
    apiFetch("/mcp/access", {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((res) => {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then((data) => {
        setMcpUsers(Array.isArray(data.users) ? data.users : []);
        setMcpAllowedUsers(Array.isArray(data.userIds) ? data.userIds : []);
        setMcpConnectionStatus(data.connectionStatus || {});
      })
      .catch((err) => {
        console.error("Kunde inte hämta MCP-behörigheter:", err);
        setMessage("Kunde inte hämta MCP-behörigheter");
      })
      .finally(() => setMcpLoading(false));
  }, [canManageMcp, token]);

  async function saveMcpEnabled(enabled) {
    if (!canEdit) return;
    setMcpToggleSaving(true);
    setMessage("");
    try {
      const res = await apiFetch("/mcp/config", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ enabled }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
      setMcpEnabled(data.enabled);
      setMessage(data.enabled ? "MCP-servern är aktiverad" : "MCP-servern är inaktiverad");
    } catch (err) {
      console.error("Kunde inte ändra MCP-serverns status:", err);
      setMessage(err.message || "Kunde inte ändra MCP-serverns status");
    } finally {
      setMcpToggleSaving(false);
    }
  }

  async function saveMcpAccess() {
    if (!canEdit) return;
    setMcpSaving(true);
    setMessage("");
    try {
      const res = await apiFetch("/mcp/access", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ userIds: mcpAllowedUsers }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
      setMcpAllowedUsers(data.userIds || []);
      setMessage("ChatGPT-behörigheter sparade");
    } catch (err) {
      console.error("Kunde inte spara MCP-behörigheter:", err);
      setMessage(err.message || "Kunde inte spara MCP-behörigheter");
    } finally {
      setMcpSaving(false);
    }
  }

  useEffect(() => {
    apiFetch(`/settings`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(res => {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then(data => {
        setSettings(data);
        setCompany(data.company || "");
		setAddress(data.address || "");
		setEmail(data.email || "");
		setQuickLinkUrl(data.quickLinkUrl || "");
		setQuickLinkLabel(data.quickLinkLabel || "");
		setIntervalValue(data.system?.interval || 10000);
		setLat(data.system?.lat || 56.1612);
		setLon(data.system?.lon || 15.5869);
		setQual(data.system?.qual || 0);
		setQual2(data.system?.qual2 || 0);
		setYearLabel(data.system?.yearLabel || "");
        setMachines(data.machines?.list || []);
        setMachineGroups(data.machines?.groups || {});
		setChecklists(data.checklists || {});
		setSelectedGroup(Object.keys(data.machines?.groups || {})[0] || "");
      })
      .catch(err => {
        console.error("Kunde inte hämta inställningar:", err);
        setSettingsError("Kunde inte hämta inställningar. Kontrollera anslutningen och försök igen.");
      });
  }, []);
	
	useEffect(() => {
		if (!settings || !machineGroups) return;

		setChecklists(prev => {
			const copy = structuredClone(prev || {});
			Object.keys(machineGroups).forEach(groupKey => {
				if (!copy[groupKey]) {
					copy[groupKey] = structuredClone(FRAS_DEFAULT_CHECKLIST);
				}
			});
			return copy;
		});
	}, [settings, machineGroups]);

  async function saveCompany() {
    if (!canEdit) return;
    setSaving(true);
    setMessage("");

    try {
      const responses = await Promise.all([
        apiFetch("/settings/company", {
          method: "PUT",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
          body: JSON.stringify({ value: company }),
        }),
        apiFetch("/settings/address", {
          method: "PUT",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
          body: JSON.stringify({ value: address }),
        }),
        apiFetch("/settings/email", {
          method: "PUT",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
          body: JSON.stringify({ value: email }),
        }),
      ]);
      if (responses.some((res) => !res.ok)) throw new Error("Servern avvisade en eller flera uppdateringar");
      setMessage("Företagsuppgifter sparade");
    } catch (err) {
      console.error("Kunde inte spara företagsuppgifter:", err);
      setMessage("Kunde inte spara företagsuppgifter");
    } finally {
      setSaving(false);
    }
  }

  async function saveQuickLink() {
    setSaving(true);
    setMessage("");
    const trimmedUrl = quickLinkUrl.trim();
    const trimmedLabel = quickLinkLabel.trim();
    if (trimmedUrl && !trimmedLabel) {
      setMessage("Ange ett namn på knappen");
      setSaving(false);
      return;
    }
    if (trimmedUrl) {
      try {
        const parsed = new URL(trimmedUrl);
        if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("Ogiltig adress");
      } catch {
        setMessage("Ange en giltig adress som börjar med http:// eller https://");
        setSaving(false);
        return;
      }
    }
    try {
      const responses = await Promise.all([
        apiFetch("/settings/quickLinkUrl", {
          method: "PUT",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
          body: JSON.stringify({ value: trimmedUrl }),
        }),
        apiFetch("/settings/quickLinkLabel", {
          method: "PUT",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
          body: JSON.stringify({ value: trimmedLabel }),
        }),
      ]);
      if (responses.some((res) => !res.ok)) throw new Error("HTTP " + responses.find((res) => !res.ok).status);
      setMessage(trimmedUrl ? "Extern länk sparad" : "Extern länk borttagen");
    } catch (err) {
      console.error("Kunde inte spara extern länk:", err);
      setMessage("Kunde inte spara extern länk");
    } finally {
      setSaving(false);
    }
  }

  async function changeMaintenanceMode(enabled) {
    setMaintenanceSaving(true);
    setMaintenanceModalError("");
    setMessage("");
    try {
      const res = await apiFetch("/system/maintenance", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ enabled }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
      setMaintenanceEnabled(data.enabled === true);
      setMaintenanceConfirm(null);
      setMessage(data.enabled ? "Underhållsläget är aktiverat" : "Underhållsläget är avstängt. Användarna behöver logga in igen.");
    } catch (err) {
      console.error("Kunde inte ändra underhållsläget:", err);
      setMaintenanceModalError(err.message || "Kunde inte ändra underhållsläget");
    } finally {
      setMaintenanceSaving(false);
    }
  }

  async function logoutAllUsers() {
    setMaintenanceSaving(true);
    setLogoutAllModalError("");
    setMessage("");
    try {
      const res = await apiFetch("/system/logout-all", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
      localStorage.removeItem("token");
      localStorage.removeItem("user");
      window.dispatchEvent(new Event("authExpired"));
    } catch (err) {
      console.error("Kunde inte logga ut alla användare:", err);
      setLogoutAllModalError(err.message || "Kunde inte logga ut alla användare");
    } finally {
      setMaintenanceSaving(false);
    }
  }

  async function saveSystem() {
    setSaving(true);
    setMessage("");
    try {
      const res = await apiFetch("/settings/system", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ value: { interval, lat, lon, qual, qual2, yearLabel } }),
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      setMessage("Systeminställningar sparade");
    } catch (err) {
      console.error("Kunde inte spara systeminställningar:", err);
      setMessage("Kunde inte spara systeminställningar");
    } finally {
      setSaving(false);
    }
  }

  async function saveMachines() {
    setSaving(true);
    setMessage("");
    try {
      const res = await apiFetch("/settings/machines", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ value: { groups: machineGroups, list: machines } }),
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      setMessage("Resurser och grupper sparade");
    } catch (err) {
      console.error("Kunde inte spara resurser och grupper:", err);
      setMessage("Kunde inte spara resurser och grupper");
    } finally {
      setSaving(false);
    }
  }
  if (!settings) {
    return <p role="status">{settingsError || "Laddar inställningar..."}</p>;
  }

  return (
    <div className="settings-box">
      <header className="settings-page-header">
        <p className="settings-eyebrow">PULSTAVLAN · ADMINISTRATION</p>
        <h1>Inställningar</h1>
        <p className="settings-intro">Hantera systemets inställningar, resurser och behörigheter.</p>
      </header>
			<div className="settings-tabs">
			
				<button
					className={activeTab === "general" ? "active" : ""}
					onClick={() => setActiveTab("general")}
				>
					Allmänt
				</button>

				<button
					className={activeTab === "system" ? "active" : ""}
					onClick={() => setActiveTab("system")}
				>
					System
				</button>

				<button
					className={activeTab === "machines" ? "active" : ""}
					onClick={() => setActiveTab("machines")}
				>
					Resurser
				</button>
{checklistPluginEnabled === true && (
					<button
						className={activeTab === "checklistor" ? "active" : ""}
						onClick={() => setActiveTab("checklistor")}
					>
						Checklistor
					</button>
				)}
				
				{canManageMcp && (
					<button
						className={activeTab === "mcp" ? "active" : ""}
						onClick={() => setActiveTab("mcp")}
					>
						ChatGPT / MCP
					</button>
				)}
				<button
					className={activeTab === "users" ? "active" : ""}
					onClick={() => setActiveTab("users")}
				>
					Användare
				</button>
				
			</div>

      {!canEdit && !["machines", "checklistor"].includes(activeTab) && (
        <p style={{ margin: "8px 0 14px", opacity: 0.75 }}>
          Inställningarna visas i skrivskyddat läge. Endast suAdmin får ändra dem.
        </p>
      )}
      <fieldset disabled={!canEdit && !["general", "system", "machines", "checklistor"].includes(activeTab)} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      {/* ALLMÄNT */}
      {activeTab === "general" && (
				<section className="settings-section">
					<div style={{borderTop: '1px dashed var(--panel-border, #e5e7eb)', marginBottom: 10}}></div>
					<h3>Allmänt</h3>
					<div style={{borderTop: '1px dashed var(--panel-border, #e5e7eb)', marginBottom: 10}}></div>
					
					<label>
						Företagsnamn
						<input
							className="settings-input"
							value={company}
							disabled={!canEdit}
							onChange={e => setCompany(e.target.value)}
						/>
						<small style={{ display: "block", opacity: 0.7, marginBottom: 4 }}>
							Visas i sidhuvudet, visas t.ex. på utskrifter. {!imageExists && ("För att visa logo Pulstavlan och på pdf:er. Ladda upp logon med namnet 'logo.png' i dokument")}
						</small>
					</label>
					{imageExists && (
						<img 
							src="/brand-logo" 
							alt="Logotyp" 
							onError={() => setImageExists(false)}
							width={200}
						/>
					)}
					<label>
					  Adress
					  <input
						className="settings-input"
						value={address}
						disabled={!canEdit}
						onChange={e => setAddress(e.target.value)}
					  />
					  <small style={{ display: "block", opacity: 0.7, marginBottom: 4 }}>
						Företagets adress, visas t.ex. på utskrifter.
					  </small>
					</label>
					<label>
					  Kontakt
					  <input
						className="settings-input"
						value={email}
						disabled={!canEdit}
						onChange={e => setEmail(e.target.value)}
					  />
					  <small style={{ display: "block", opacity: 0.7, marginBottom: 4 }}>
						Företagets email, visas t.ex. på utskrifter.
					  </small>
					</label>

					{canEdit && (
						<button className="btn-primary" onClick={saveCompany} disabled={saving}>
							Spara
						</button>
					)}

					<div style={{ borderTop: "1px dashed var(--panel-border, #e5e7eb)", margin: "16px 0 10px" }}></div>
					<h3>Extern länk</h3>
					<label>
						Namn på knappen
						<input
							type="text"
							className="settings-input"
							placeholder="t.ex. Produktionssystem"
							value={quickLinkLabel}
							onChange={e => setQuickLinkLabel(e.target.value)}
						/>
					</label>
					<label>
						Adress till extern sida
						<input
							type="url"
							className="settings-input"
							placeholder="http://192.168.0.143:8080/"
							value={quickLinkUrl}
							onChange={e => setQuickLinkUrl(e.target.value)}
						/>
						<small style={{ display: "block", opacity: 0.7, marginBottom: 4 }}>
							När adress och namn sparas visas knappen i menyn Mer med det valda namnet.
						</small>
					</label>
					<button className="btn-primary" onClick={saveQuickLink} disabled={saving}>
						Spara extern länk
					</button>
					
					<div style={{borderTop: '1px dashed var(--panel-border, #e5e7eb)', marginBottom: 10}}></div>
					<h3>Om</h3>
					<div style={{borderTop: '1px dashed var(--panel-border, #e5e7eb)', marginBottom: 10}}></div>
					
					<div className="about-info">
						<p><strong>Pulstavlan</strong> <span>Version {VERSION}</span></p>
						<p>En webbaserad pulstavla för visualisering av produktion, resurser, aktiviteter och verksamhetsinformation{company ? ` hos ${company}` : ""}.</p>
						<p>Byggd med React och Vite. Liveuppdateringar hanteras via Socket.IO.</p>
						<p>Utveckling och support: <a href="mailto:info@kapima.se">Kapima – info@kapima.se</a></p>
					</div>
				</section>
			)}

      {/* SYSTEM */}
      {activeTab === "system" && (
				<section className="settings-section">
					<div style={{borderTop: '1px dashed var(--panel-border, #e5e7eb)', marginBottom: 10}}></div>
					<h3>System</h3>
					<div style={{borderTop: '1px dashed var(--panel-border, #e5e7eb)', marginBottom: 10}}></div>

                    {canManageMcp && (
                      <div style={{ border: "1px solid var(--panel-border, #d1d5db)", borderRadius: 10, padding: 14, marginBottom: 18 }}>
                        <h3 style={{ marginTop: 0 }}>Underhåll och sessioner</h3>
                        <p style={{ marginTop: 0 }}>
                          {maintenanceEnabled
                            ? "Underhållsläget är aktivt. Endast suAdmin kan använda Pulstavlan."
                            : "Underhållsläget är avstängt. Alla användare kan använda Pulstavlan enligt sina vanliga behörigheter."}
                        </p>
                        {canEdit ? (
                          <>
                            <button
                              className={maintenanceEnabled ? "btn-primary" : "btn-danger"}
                              onClick={() => {
                                setMaintenanceModalError("");
                                setMaintenanceConfirm(!maintenanceEnabled);
                              }}
                              disabled={maintenanceSaving}
                            >
                              {maintenanceSaving ? "Arbetar..." : maintenanceEnabled ? "Avsluta underhållsläge" : "Aktivera underhållsläge"}
                            </button>
                            <p style={{ margin: "16px 0 8px" }}>
                              Loggar ut alla användare, inklusive ditt eget suAdmin-konto. Alla måste logga in igen.
                            </p>
                            <button
                              className="btn-danger"
                              onClick={() => {
                                setLogoutAllModalError("");
                                setLogoutAllConfirm(true);
                              }}
                              disabled={maintenanceSaving}
                            >
                              Logga ut alla användare
                            </button>
                          </>
                        ) : (
                          <p><small>Du kan se statusen, men endast suAdmin får ändra underhållsläge eller logga ut alla användare.</small></p>
                        )}
                      </div>
                    )}

					<label>
						Widget-rotationsintervall (ms)
						<input
							type="number"
							className="settings-input"
							value={interval}
							onChange={e => setIntervalValue(Number(e.target.value))}
						/>
						<small style={{ display: "block", opacity: 0.7, marginBottom: 4 }}>
							Tid för rotations-widget att byta sida.
						</small>
					</label>
					
					<div style={{borderTop: '1px dashed var(--panel-border, #e5e7eb)', marginBottom: 10}}></div>
					<h3>Widget Inställningar</h3>
					<div style={{borderTop: '1px dashed var(--panel-border, #e5e7eb)', marginBottom: 10}}></div>
					
					<label>
						Plats latitiud/longitude
						<input
							type="number"
							className="settings-input"
							value={lat}
							onChange={e => setLat(Number(e.target.value))}
						/>
						<input
							type="number"
							className="settings-input"
							value={lon}
							onChange={e => setLon(Number(e.target.value))}
						/>
						<small style={{ display: "block", opacity: 0.7, marginBottom: 4 }}>
							Ange plats för korrekt väderprognos.
						</small>
					</label>
									
					<label>
						Kvalitetsbrist kostnader föregående år
						<input
							type="number"
							className="settings-input"
							value={qual}
							onChange={e => setQual(Number(e.target.value))}
						/>
						<small style={{ display: "block", opacity: 0.7, marginBottom: 4 }}>
							Visas i Kvalitetsbrist widget.
						</small>
					</label>
					<label>
						Kvalitetsbrist kostnader för
						<input
							type="text"
							className="settings-input"
							placeholder="t.ex 2024/2025"
							value={yearLabel}
							onChange={e => setYearLabel(e.target.value)}
						/>
						<input
							type="number"
							className="settings-input"
							value={qual2}
							onChange={e => setQual2(Number(e.target.value))}
						/>
						<small style={{ display: "block", opacity: 0.7, marginBottom: 4 }}>
							Visas i Kvalitetsbrist widget. Sätt till 0 för att inte visas i widget.
						</small>
					</label>

					<button className="btn-primary" onClick={saveSystem} disabled={saving}>
						Spara systeminställningar
					</button>
				</section>
			)}
			
      {/* MASKINGRUPPER */}
			{activeTab === "machines" && (
			<>
					<section className="settings-section">
						<h3>Resursgrupper</h3>

						{Object.entries(machineGroups).map(([key, label]) => {
							const used = machines.some(m => m.group === key);

							return (
								<div key={key} style={{ display: "flex", gap: 8 }}>
									<input
										className="settings-input"
										value={label}
										onChange={e =>
											setMachineGroups(prev => ({
												...prev,
												[key]: e.target.value,
											}))
										}
									/>

									<button
										className="btn-danger"
										disabled={used}
										title={used ? "Gruppen används av resurser" : "Ta bort grupp"}
										onClick={() => {
											setConfirmAction({ title: "Ta bort grupp?", message: `Vill du ta bort grupp "${label}"?`, run: () => { const copy = { ...machineGroups }; delete copy[key]; setMachineGroups(copy); } });
										}}
									>
										✖
									</button>
								</div>
							);
						})}

						{/* Lägg till ny grupp */}
						<div style={{ display: "flex", gap: 8, marginTop: 10 }}>
							<input
								className="settings-input"
								placeholder="Nyckel (ex FRAS)"
								value={newGroupKey}
								onChange={e => setNewGroupKey(e.target.value.toUpperCase())}
							/>
							<input
								className="settings-input"
								placeholder="Visningsnamn"
								value={newGroupLabel}
								onChange={e => setNewGroupLabel(e.target.value)}
							/>

							<button
								className="btn-primary"
								onClick={() => {
									if (!newGroupKey || !newGroupLabel) return;

									setMachineGroups(prev => ({
										...prev,
										[newGroupKey]: newGroupLabel,
									}));

									setNewGroupKey("");
									setNewGroupLabel("");
								}}
							>
								➕
							</button>
							</div>
					</section>


					{/* MASKINER */}
					<section className="settings-section">
						<h3>Resurser</h3>

						{machines.map((m, i) => (
							<div
								key={i}
								style={{
									display: "grid",
									gridTemplateColumns: "1fr 2fr 1fr auto auto",
									gap: 8,
									alignItems: "center",
									marginBottom: 6,
								}}
							>
								{/* 🔢 Maskinnummer */}
								<input
									className="settings-input"
									placeholder="Resursnr"
									value={m.number || ""}
									onChange={e => {
										const copy = [...machines];
										copy[i] = { ...copy[i], number: e.target.value };
										setMachines(copy);
									}}
								/>

								{/* Namn */}
								<input
									className="settings-input"
									value={m.name}
									onChange={e => {
										const copy = [...machines];
										copy[i] = { ...copy[i], name: e.target.value };
										setMachines(copy);
									}}
								/>

								{/* Grupp */}
								<select
									className="settings-input"
									value={m.group}
									onChange={e => {
										const copy = [...machines];
										copy[i] = { ...copy[i], group: e.target.value };
										setMachines(copy);
									}}
								>
									{Object.keys(machineGroups).map(g => (
										<option key={g} value={g}>
											{machineGroups[g]}
										</option>
									))}
								</select>

								{/* Visible */}
								<label
									style={{
										display: "flex",
										alignItems: "center",
										gap: 4,
										whiteSpace: "nowrap",
										fontSize: "0.9rem",
									}}
								>
									<input
										type="checkbox"
										checked={m.visible !== false}
										onChange={e => {
											const copy = [...machines];
											copy[i] = { ...copy[i], visible: e.target.checked };
											setMachines(copy);
										}}
									/>
									Visa
								</label>

								<button
									className="btn-danger"
									onClick={() => {
										setConfirmAction({ title: "Ta bort resurs?", message: `Vill du ta bort "${m.name}"?`, run: () => setMachines(prev => prev.filter((_, idx) => idx !== i)) });
									}}
								>
									✖
								</button>
							</div>
						))}

						{/* Lägg till ny maskin */}
						<div style={{ display: "flex", gap: 8, marginTop: 10 }}>
							<input
								className="settings-input"
								placeholder="Resursnamn"
								value={newMachineName}
								onChange={e => setNewMachineName(e.target.value)}
							/>

							<select
								className="settings-input"
								value={newMachineGroup}
								onChange={e => setNewMachineGroup(e.target.value)}
							>
								{Object.keys(machineGroups).map(g => (
									<option key={g} value={g}>
										{machineGroups[g]}
									</option>
								))}
							</select>

							<button
								className="btn-primary"
								onClick={() => {
									if (!newMachineName || !newMachineGroup) return;

									setMachines(prev => [
										...prev,
										{
											number: "",
											name: newMachineName,
											group: newMachineGroup,
											visible: true,
										},
									]);

									setNewMachineName("");
									setNewMachineGroup(Object.keys(machineGroups)[0] || "");
								}}
							>
								➕
							</button>
						</div>

						<button
							className="btn-primary"
							style={{ marginTop: 12 }}
							onClick={saveMachines}
						>
							Spara resurs
						</button>
					</section>
				</>
			)}
			{activeTab === "checklistor" && selectedGroup && (
				<section className="settings-section">
					<h3>Checklistor per grupp</h3>

					<select
						className="settings-input"
						value={selectedGroup}
						onChange={e => setSelectedGroup(e.target.value)}
					>
						{Object.entries(machineGroups).map(([key, label]) => (
							<option key={key} value={key}>
								{label}
							</option>
						))}
					</select>

					{Object.entries(checklists[selectedGroup] || {}).map(
						([sectionKey, section]) => (
							<div key={sectionKey} style={{ marginBottom: 20 }}>
								<strong>{section.title}</strong>

								{section.tasks.map((task, i) => (
									<div
										key={i}
										style={{ display: "flex", gap: 6, alignItems: "center" }}
									>
										<input
											className="settings-input"
											value={task}
											onChange={e => {
												const copy = structuredClone(checklists);
												copy[selectedGroup][sectionKey].tasks[i] = e.target.value;
												setChecklists(copy);
											}}
										/>

										{/* 🗑 TA BORT RAD */}
										<button
											className="btn-danger"
											title="Ta bort rad"
											onClick={() => {
												const copy = structuredClone(checklists);
												copy[selectedGroup][sectionKey].tasks.splice(i, 1);
												setChecklists(copy);
											}}
										>
											✖
										</button>
									</div>
								))}

								<button
									className="btn-primary"
									style={{ marginTop: 6 }}
									onClick={() => {
										const copy = structuredClone(checklists);
										copy[selectedGroup][sectionKey].tasks.push("");
										setChecklists(copy);
									}}
								>
									➕ Lägg till rad
								</button>
							</div>
						)
					)}

					<button
						className="btn-primary"
						onClick={async () => {
                            setSaving(true);
                            setMessage("");
                            try {
                              const res = await apiFetch("/settings/checklists", {
                                method: "PUT",
                                headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
                                body: JSON.stringify({ value: checklists }),
                              });
                              if (!res.ok) throw new Error("HTTP " + res.status);
                              setMessage("Checklistor sparade");
                            } catch (err) {
                              console.error("Kunde inte spara checklistor:", err);
                              setMessage("Kunde inte spara checklistor");
                            } finally {
                              setSaving(false);
                            }
                          }}
					>
						Spara checklistor
					</button>
				</section>
			)}
			</fieldset>
			{canManageMcp && activeTab === "mcp" && (
				<section className="settings-section">
					<h3>ChatGPT / MCP</h3>
					<label style={{ display: "flex", gap: 10, alignItems: "center", margin: "12px 0" }}>
						<input
							type="checkbox"
							checked={mcpEnabled}
							disabled={!canEdit || mcpToggleSaving}
							onChange={(e) => saveMcpEnabled(e.target.checked)}
						/>
						<strong>Aktivera MCP-server</strong>
					</label>
					<p style={{ margin: "4px 0 12px 28px", fontSize: "0.9em", opacity: 0.8 }}>
						För att ChatGPT ska kunna ansluta måste servern vara åtkomlig från internet. Se till att brandvägg, router och eventuell proxy tillåter inkommande trafik till Pulstavla samt att anslutningen använder HTTPS med ett giltigt SSL/TLS-certifikat. MCP-servern behöver vara aktiverad för att anslutningar ska fungera.
					</p>
					{mcpEnabled && <>
					<h3>Åtkomst till ChatGPT / MCP</h3>
					<p>Välj vilka Pulstavla-konton som får ansluta till ChatGPT med sina egna inloggningsuppgifter. Avmarkerade användare nekas åtkomst.</p>
					{mcpLoading ? (
						<p>Laddar användare...</p>
					) : mcpUsers.length === 0 ? (
						<p>Inga användarkonton hittades.</p>
					) : (
						<div style={{ display: "grid", gap: 8, margin: "12px 0" }}>
							{mcpUsers.map((user) => (
								<label key={user._id} style={{ display: "flex", gap: 10, alignItems: "center" }}>
									<input
										type="checkbox"
										checked={mcpAllowedUsers.includes(user._id)}
										disabled={!canEdit}
										onChange={(e) => setMcpAllowedUsers((prev) =>
											e.target.checked
											? [...new Set([...prev, user._id])]
											: prev.filter((id) => id !== user._id)
										)}
									/>
									<span>
										<strong>{user.name || user.username}</strong>
										<small style={{ display: "block", opacity: 0.7 }}>
											{user.username} · {user.role}
											<span style={{ marginLeft: 8, color: mcpConnectionStatus[user._id] ? "#15803d" : "#64748b", fontWeight: 600 }}>
												{mcpConnectionStatus[user._id] ? "● Aktiv koppling" : "○ Ingen aktiv koppling"}
											</span>
										</small>
									</span>
								</label>
							))}
						</div>
					)}
					<p><small>Åtkomstlistan gäller på serversidan. Den ersätter inte användarens vanliga roll- och dokumentbehörigheter.</small></p>
					{canEdit ? (
					<button className="btn-primary" onClick={saveMcpAccess} disabled={mcpLoading || mcpSaving}>
						{mcpSaving ? "Sparar..." : "Spara ChatGPT-behörigheter"}
					</button>
				) : (
					<p><small>Du kan se MCP-inställningarna, men endast suAdmin får ändra dem.</small></p>
				)}
					</>}
				</section>
			)}
			{activeTab === "users" && (
				<section className="settings-section">
					<h3>Hantera användare</h3>
					<AdminUsers currentUser={currentUser} hideTitle flat />
				</section>
			)}
      {logoutAllConfirm && (
        <div
          role="presentation"
          onClick={() => !maintenanceSaving && setLogoutAllConfirm(false)}
          style={{
            position: "fixed", inset: 0, zIndex: 10000, display: "grid",
            placeItems: "center", padding: 20, background: "rgba(0,0,0,0.55)"
          }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="logout-all-modal-title"
            onClick={(event) => event.stopPropagation()}
            style={{
              width: "min(480px, 100%)", padding: 24, borderRadius: 12,
              background: "var(--panel-bg, #fff)", color: "var(--text-color, #222)",
              boxShadow: "0 12px 40px rgba(0,0,0,0.25)"
            }}
          >
            <h2 id="logout-all-modal-title" style={{ marginTop: 0 }}>Logga ut alla användare?</h2>
            <p>Samtliga användare, inklusive ditt eget suAdmin-konto, loggas ut. Du måste logga in igen för att komma åt Pulstavlan.</p>
            {logoutAllModalError && (
              <p role="alert" style={{ color: "var(--danger, #b91c1c)" }}>{logoutAllModalError}</p>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, flexWrap: "wrap", marginTop: 20 }}>
              <button
                type="button"
                className="btn-secondary"
                disabled={maintenanceSaving}
                onClick={() => setLogoutAllConfirm(false)}
              >
                Avbryt
              </button>
              <button
                type="button"
                className="btn-danger"
                disabled={maintenanceSaving}
                onClick={logoutAllUsers}
              >
                {maintenanceSaving ? "Arbetar..." : "Logga ut alla"}
              </button>
            </div>
          </section>
        </div>
      )}
      {maintenanceConfirm !== null && (
        <div
          role="presentation"
          onClick={() => !maintenanceSaving && setMaintenanceConfirm(null)}
          style={{
            position: "fixed", inset: 0, zIndex: 10000, display: "grid",
            placeItems: "center", padding: 20, background: "rgba(0,0,0,0.55)"
          }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="maintenance-modal-title"
            onClick={(event) => event.stopPropagation()}
            style={{
              width: "min(480px, 100%)", padding: 24, borderRadius: 12,
              background: "var(--panel-bg, #fff)", color: "var(--text-color, #222)",
              boxShadow: "0 12px 40px rgba(0,0,0,0.25)"
            }}
          >
            <h2 id="maintenance-modal-title" style={{ marginTop: 0 }}>
              {maintenanceConfirm ? "Aktivera underhållsläge?" : "Avsluta underhållsläget?"}
            </h2>
            <p>
              {maintenanceConfirm
                ? "Alla vanliga användare loggas ut och kan inte använda Pulstavlan förrän underhållet avslutas. suAdmin kan fortfarande logga in."
                : "Underhållsläget stängs av. Användarna behöver logga in igen för att använda Pulstavlan."}
            </p>
            {maintenanceModalError && (
              <p role="alert" style={{ color: "var(--danger, #b91c1c)" }}>{maintenanceModalError}</p>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, flexWrap: "wrap", marginTop: 20 }}>
              <button
                type="button"
                className="btn-secondary"
                disabled={maintenanceSaving}
                onClick={() => setMaintenanceConfirm(null)}
              >
                Avbryt
              </button>
              <button
                type="button"
                className={maintenanceConfirm ? "btn-danger" : "btn-primary"}
                disabled={maintenanceSaving}
                onClick={() => changeMaintenanceMode(maintenanceConfirm)}
              >
                {maintenanceSaving ? "Arbetar..." : maintenanceConfirm ? "Aktivera underhåll" : "Avsluta underhåll"}
              </button>
            </div>
          </section>
        </div>
      )}
      <ConfirmDialog open={Boolean(confirmAction)} title={confirmAction?.title} message={confirmAction?.message} confirmLabel="Ta bort" onCancel={() => setConfirmAction(null)} onConfirm={() => { const action = confirmAction?.run; setConfirmAction(null); action?.(); }} />
      {message && <div className={`profile-message ${message.startsWith("Kunde inte") ? "error" : "success"}`}>{message}</div>}
    </div>
  );
}
