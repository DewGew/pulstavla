import { useEffect, useState } from "react";
import { API_URL } from "../config";

const areaLabels = {
  activities: "Aktiviteter",
  "measuring-tools": "Mätverktyg",
  documents: "Dokument",
  orders: "Kundorder",
  "production-orders": "Tillverkningsorder",
  checklist: "Checklistor",
  "greenCross": "Miljö/Säkerhet",
  widgets: "Widgetar",
  "structured-widgets": "Informationswidgetar",
  matprotokoll: "Mätprotokoll",
  users: "Användare",
  settings: "Inställningar",
  notifications: "Meddelanden",
  presence: "Närvaro",
  login: "Inloggning",
  logout: "Utloggning",
  "quality-records": "Kvalitetsregistrering",
  "public": "Publik lånesida",
};

function formatDate(timestamp) {
  if (!timestamp) return "–";
  return new Intl.DateTimeFormat("sv-SE", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(new Date(timestamp));
}

export default function AuditLog() {
  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    const loadEvents = async () => {
      setLoading(true);
      setError("");
      try {
        const token = localStorage.getItem("token");
        const response = await fetch(`${API_URL}/audit-log?limit=200`, {
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (active) setEvents(Array.isArray(data) ? data : []);
      } catch (err) {
        if (active) setError("Kunde inte hämta händelseloggen.");
        console.error("Kunde inte hämta händelselogg:", err);
      } finally {
        if (active) setLoading(false);
      }
    };
    loadEvents();
    return () => { active = false; };
  }, []);

  return (
    <section className="audit-log-page" style={{ width: "100%", maxWidth: 1400, margin: "0 auto" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <div>
          <h2>Händelselogg</h2>
          <p style={{ opacity: 0.75, marginTop: 4 }}>Senaste 200 registrerade verksamhetshändelserna i Pulstavlan.</p>
        </div>
        <button type="button" className="btn-primary" onClick={() => window.location.reload()}>
          Uppdatera
        </button>
      </div>

      {loading ? (
        <p>Laddar händelser...</p>
      ) : error ? (
        <p role="alert">{error}</p>
      ) : events.length === 0 ? (
        <p>Inga händelser har registrerats ännu.</p>
      ) : (
        <div style={{ overflowX: "auto", marginTop: 16 }}>
          <table style={{ width: "100%", borderCollapse: "collapse", textAlign: "left" }}>
            <thead>
              <tr>
                <th style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>Datum och tid</th>
                <th style={{ padding: "10px 12px" }}>Användare</th>
                <th style={{ padding: "10px 12px" }}>Händelse</th>
                <th style={{ padding: "10px 12px" }}>Objekt</th>
                <th style={{ padding: "10px 12px" }}>Detaljer</th>
              </tr>
            </thead>
            <tbody>
              {events.map((event) => (
                <tr key={event._id}>
                  <td style={{ padding: "10px 12px", borderTop: "1px solid var(--panel-border, #ddd)", whiteSpace: "nowrap" }}>
                    {formatDate(event.timestamp)}
                  </td>
                  <td style={{ padding: "10px 12px", borderTop: "1px solid var(--panel-border, #ddd)" }}>
                    <strong>{event.actor || "Okänd"}</strong>
                    {event.actorRole && (
                      <small style={{ display: "block", opacity: 0.65 }}>
                        {event.actorRole === "suAdmin" ? "Super Admin" : event.actorRole === "admin" ? "Admin" : event.actorRole === "user" ? "Användare" : event.actorRole === "public-loan" ? "Via lånesidan" : event.actorRole}
                      </small>
                    )}
                  </td>
                  <td style={{ padding: "10px 12px", borderTop: "1px solid var(--panel-border, #ddd)" }}>{event.action}</td>
                  <td style={{ padding: "10px 12px", borderTop: "1px solid var(--panel-border, #ddd)" }}>
                    <strong>{event.entityType || areaLabels[event.area] || event.area || "System"}</strong>
                    {(event.entityLabel || event.entityId) && (
                      <small style={{ display: "block", opacity: 0.7, overflowWrap: "anywhere" }}>
                        {event.entityLabel || event.entityId}
                      </small>
                    )}
                  </td>
                  <td style={{ padding: "10px 12px", borderTop: "1px solid var(--panel-border, #ddd)", overflowWrap: "anywhere" }}>
                    {Array.isArray(event.details) && event.details.length ? (
                      <ul style={{ margin: 0, paddingLeft: 18 }}>
                        {event.details.map((detail, index) => <li key={index}>{detail}</li>)}
                      </ul>
                    ) : (
                      <small>{event.endpoint}</small>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
