import React from "react";

export default function ConfirmDialog({
  open,
  title = "Bekräfta åtgärd",
  message,
  confirmLabel = "Bekräfta",
  cancelLabel = "Avbryt",
  onConfirm,
  onCancel,
}) {
  if (!open) return null;

  return (
    <div
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel?.();
      }}
      style={{
        position: "fixed", inset: 0, zIndex: 20000, display: "grid",
        placeItems: "center", padding: 20, background: "rgba(0,0,0,.58)",
      }}
    >
      <section
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="pulstavlan-confirm-title"
        style={{
          width: "min(460px, 100%)", padding: 24, borderRadius: 12,
          background: "var(--panel, #fff)", color: "var(--text, #222)",
          boxShadow: "0 16px 48px rgba(0,0,0,.28)",
        }}
      >
        <h2 id="pulstavlan-confirm-title" style={{ margin: "0 0 12px" }}>{title}</h2>
        <p style={{ margin: "0 0 22px", whiteSpace: "pre-line" }}>{message}</p>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, flexWrap: "wrap" }}>
          <button type="button" className="btn-secondary" onClick={onCancel}>{cancelLabel}</button>
          <button type="button" className="btn-danger" onClick={onConfirm}>{confirmLabel}</button>
        </div>
      </section>
    </div>
  );
}
