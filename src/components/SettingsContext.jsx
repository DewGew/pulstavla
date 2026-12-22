import { createContext, useContext, useEffect, useState } from "react";
import { API_URL } from "../config";
import { createApi } from "../api";
import { socket, connectSocket } from "../socket";

const SettingsContext = createContext(null);


export function SettingsProvider({ children }) {
  const [settings, setSettings] = useState(null);
  const [loading, setLoading] = useState(true);
	
	function logout() {
    localStorage.removeItem("user");
    localStorage.removeItem("token");
    // App äger användarstate och socket; meddela att sessionen har upphört.
    window.dispatchEvent(new Event("authExpired"));
    window.dispatchEvent(new Event("authChanged"));
  }

  const apiFetch = createApi(logout);

  useEffect(() => {
    const loadSettings = () => {
      const token = localStorage.getItem("token");
      if (!token) {
        setLoading(false);
        return;
      }

      setLoading(true);
      apiFetch("/settings")
        .then(res => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        })
        .then(data => {
          setSettings(data);
          setLoading(false);
        })
        .catch(() => setLoading(false));
    };

    loadSettings();
    window.addEventListener("authChanged", loadSettings);
    return () => window.removeEventListener("authChanged", loadSettings);
  }, []);

  useEffect(() => {
    function onSettingsUpdated({ key, value }) {
      setSettings(prev => ({
        ...prev,
        [key]: value,
      }));
    }

    connectSocket();
    window.addEventListener("authChanged", connectSocket);
    socket.on("settingsUpdated", onSettingsUpdated);

    return () => {
      window.removeEventListener("authChanged", connectSocket);
      socket.off("settingsUpdated", onSettingsUpdated);
    };
  }, []);

  return (
    <SettingsContext.Provider value={{ settings, loading }}>
      {children}
    </SettingsContext.Provider>
  );
}

export function useSettings() {
  const ctx = useContext(SettingsContext);
  if (!ctx) {
    throw new Error("useSettings måste användas inom SettingsProvider");
  }
  return ctx;
}

/* ---------------- LOGO (förladdas en gång, cachas som dataURL) ---------------- */
let logoDataUrl = null;
let logoAspect = 1; // höjd / bredd, uppdateras när bilden laddats

const logoImg = new Image();
logoImg.src = "/brand-logo";
logoImg.onload = () => {
  try {
    const canvas = document.createElement("canvas");
    canvas.width = logoImg.naturalWidth;
    canvas.height = logoImg.naturalHeight;
    canvas.getContext("2d").drawImage(logoImg, 0, 0);
    logoDataUrl = canvas.toDataURL("image/png");
    logoAspect = logoImg.naturalHeight / logoImg.naturalWidth;
  } catch (err) {
    console.warn("Kunde inte förladda logo.png:", err);
  }
};
logoImg.onerror = () => {
  console.warn("Kunde inte hitta /docs/logo.png");
};

export const addPDFHeader = (doc, title, settings) => {
  const branding = window.PulstavlaPDFBranding;
  if (!branding) throw new Error("PDF-hjälpfunktionerna kunde inte laddas.");
  return branding.addPDFHeader(doc, title, settings, {
    logoDataUrl,
    logoAspect,
  });
};

export const addPDFFooter = (doc, settings) => {
  const branding = window.PulstavlaPDFBranding;
  if (!branding) throw new Error("PDF-hjälpfunktionerna kunde inte laddas.");
  return branding.addPDFFooter(doc, settings);
};

export const getPDFLogo = () => new Promise((resolve) => {
  if (logoDataUrl || logoImg.complete) {
    resolve(logoDataUrl ? { dataUrl: logoDataUrl, aspect: logoAspect } : null);
    return;
  }
  logoImg.addEventListener("load", () => resolve(logoDataUrl ? { dataUrl: logoDataUrl, aspect: logoAspect } : null), { once: true });
  logoImg.addEventListener("error", () => resolve(null), { once: true });
});
