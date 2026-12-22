(function (global) {
  "use strict";

  function addPDFHeader(doc, title, settings, branding) {
    settings = settings || {};
    branding = branding || {};
    const pageWidth = doc.internal.pageSize.getWidth();
    const logoDataUrl = branding.logoDataUrl || null;
    const logoAspect = branding.logoAspect || 1;
    const logoWidth = 32;
    const logoHeight = logoWidth * logoAspect;
    const textStartX = logoDataUrl ? 15 + logoWidth + 5 : 15;

    if (logoDataUrl) {
      try {
        doc.addImage(logoDataUrl, "PNG", 15, 8, logoWidth, logoHeight);
      } catch (error) {
        console.warn("Kunde inte rita logotyp i PDF:", error);
      }
    }

    doc.setFont("helvetica", "bold");
    doc.setFontSize(14);
    doc.text(settings.company || "Företagsnamn", textStartX, 15);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(11);
    doc.text(title, textStartX, 22);
    doc.setFontSize(8);
    doc.text(new Date().toLocaleDateString("sv-SE"), pageWidth - 15, 15, { align: "right" });
  }

  function addPDFFooter(doc, settings) {
    settings = settings || {};
    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();

    doc.setFont("helvetica", "normal");
    doc.setFontSize(7);
    doc.text(settings.company || "Företagsnamn", 15, pageHeight - 15);
    doc.text(
      settings.address || "Företagsvägen 1, SE-123 45 STORSTADEN, Sverige",
      15,
      pageHeight - 11
    );
    doc.text(
      settings.email || "+46 123 123 45  |  info@företaget.com",
      pageWidth - 15,
      pageHeight - 11,
      { align: "right" }
    );
  }

  global.PulstavlaPDFBranding = { addPDFHeader, addPDFFooter };
})(window);
