import { useEffect, useState } from "react";
import { apiFetch } from "../api";
import "./WelcomePopup.css";

function firstName(user) {
  const name = String(user?.name || user?.username || "").trim();
  return name.split(/\s+/)[0] || "där";
}

function todayString() {
  const date = new Date();
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export default function WelcomePopup({ user, showMeasuringTools, onClose, onNavigate }) {
  const [summary, setSummary] = useState(null);

  useEffect(() => {
    let active = true;
    const loadSummary = async () => {
      const headers = { Authorization: `Bearer ${localStorage.getItem("token") || ""}` };
      const requests = [
        apiFetch("/notifications/unread-count", { headers })
          .then(async (response) => response.ok ? Number((await response.json()).count) || 0 : 0)
          .catch(() => 0),
        apiFetch("/activities", { headers })
          .then(async (response) => response.ok ? response.json() : [])
          .catch(() => []),
        showMeasuringTools
          ? apiFetch("/measuring-tools", { headers })
              .then(async (response) => response.ok ? response.json() : [])
              .catch(() => [])
          : Promise.resolve([]),
      ];

      const [unread, activities, tools] = await Promise.all(requests);
      if (!active) return;

      const identities = [user?.name, user?.username]
        .map((value) => String(value || "").trim().toLocaleLowerCase("sv"))
        .filter(Boolean);
      const assignedActivities = (Array.isArray(activities) ? activities : []).filter((activity) => {
        const responsible = String(activity?.responsible || "").trim().toLocaleLowerCase("sv");
        return !activity?.done && responsible && identities.includes(responsible);
      }).length;

      const today = todayString();
      const toolsToReturn = (Array.isArray(tools) ? tools : []).filter((tool) => {
        const loan = tool?.activeLoan;
        return loan && String(loan.borrowerId || "") === String(user?._id || "") &&
          loan.dueDate && String(loan.dueDate).slice(0, 10) <= today;
      }).length;

      setSummary({ unread, assignedActivities, toolsToReturn });
    };

    loadSummary();
    return () => { active = false; };
  }, [user, showMeasuringTools]);

  const hasItems = Boolean(summary && (summary.unread || summary.assignedActivities || summary.toolsToReturn));

  return (
    <div className="welcome-popup-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="welcome-popup" role="dialog" aria-modal="true" aria-labelledby="welcome-popup-title">
        <button className="welcome-popup-close" type="button" onClick={onClose} aria-label="Stäng">×</button>
        <div className="welcome-popup-icon" aria-hidden="true">☀</div>
        <p className="welcome-popup-eyebrow">PULSTAVLAN · PERSONLIG ÖVERSIKT</p>
        <h2 id="welcome-popup-title">Hej {firstName(user)}!</h2>
        <p className="welcome-popup-intro">Här är det som väntar på dig idag.</p>

        {!summary ? (
          <p className="welcome-popup-loading">Hämtar din översikt…</p>
        ) : hasItems ? (
          <div className="welcome-popup-items">
            {summary.unread > 0 && (
              <button type="button" className="welcome-popup-item" onClick={() => onNavigate("notifications")}>
                <span className="welcome-popup-item-icon">✉</span>
                <span><strong>{summary.unread} olästa {summary.unread === 1 ? "meddelande" : "meddelanden"}</strong><small>Öppna din inkorg</small></span>
                <span className="welcome-popup-arrow">›</span>
              </button>
            )}
            {summary.assignedActivities > 0 && (
              <button type="button" className="welcome-popup-item" onClick={() => onNavigate("activities")}>
                <span className="welcome-popup-item-icon">☑</span>
                <span><strong>{summary.assignedActivities} öppna {summary.assignedActivities === 1 ? "aktivitet" : "aktiviteter"}</strong><small>Du är ansvarig</small></span>
                <span className="welcome-popup-arrow">›</span>
              </button>
            )}
            {summary.toolsToReturn > 0 && (
              <button type="button" className="welcome-popup-item" onClick={() => onNavigate("measuringTools")}>
                <span className="welcome-popup-item-icon">⌕</span>
                <span><strong>{summary.toolsToReturn} mätverktyg ska återlämnas</strong><small>Återlämning idag eller försenad</small></span>
                <span className="welcome-popup-arrow">›</span>
              </button>
            )}
          </div>
        ) : (
          <div className="welcome-popup-empty">
            <span aria-hidden="true">✓</span>
            <strong>Du ligger i fas!</strong>
            <p>Du har inga olästa meddelanden eller öppna uppgifter som väntar.</p>
          </div>
        )}

        <button className="welcome-popup-primary" type="button" onClick={onClose}>Fortsätt till Pulstavlan</button>
      </section>
    </div>
  );
}
