import { jsPDF } from "jspdf";
import { describe, expect, it } from "vitest";
import { PdfjsLoader } from "@/domain/intelligence/pdfjsLoader";
import { LayeredExtractor } from "@/domain/invoice/layeredExtractor";
import { extractInvoiceFromPdf } from "@/lib/pdfInvoice";

describe("Full-document invoice extraction", () => {
  it("reads digital and scanned pages, reports unreadable pages, and continues after them", async () => {
    const pdf = new jsPDF();
    pdf.text(["ESKOM TAX INVOICE", "Account Number: 7856509001", "Billing Period: 2026-01-01 to 2026-01-31"], 15, 20);
    const seed = await PdfjsLoader.loadDocumentWithTimeout(new Uint8Array(pdf.output("arraybuffer")));
    const surface = seed.canvasFactory.create(1450, 1450);
    try {
      const ctx = surface.context;
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, 1450, 1450);
      ctx.fillStyle = "black";
      ctx.font = "bold 68px Arial";
      ctx.fillText("ESKOM TAX INVOICE", 80, 180);
      ctx.font = "48px Arial";
      ctx.fillText("Billed Maximum Demand: 765 kVA", 80, 340);
      ctx.fillText("Account Number: 7856509001", 80, 430);
      pdf.addPage();
      pdf.text("ESKOM CONTINUATION", 15, 15);
      pdf.addImage(new Uint8Array(surface.canvas.toBuffer("image/png")), "PNG", 15, 25, 180, 180);
    } finally {
      seed.canvasFactory.destroy(surface);
      await seed.loadingTask.destroy();
    }
    pdf.addPage(); // Unreadable page must not prevent extraction from the next page.
    pdf.addPage();
    pdf.text(["ESKOM TAX INVOICE", "Total Amount Due: R 9,876.54", "Total kWh: 45000", "Simultaneous Max Demand(2026/01/24@12:30:00): 678 kVA"], 15, 20);
    const input = new File([pdf.output("arraybuffer")], "mixed-invoice.pdf", { type: "application/pdf" });

    const result = await extractInvoiceFromPdf(input);
    expect(result.pages.map(({ pageNumber, method }) => [pageNumber, method])).toEqual([
      [1, "embedded-text"], [2, "ocr"], [3, "unreadable"], [4, "embedded-text"],
    ]);
    expect(result.pages[1].text).toContain("765");
    expect(result.pages[2].needsReview).toBe(true);
    expect(result.invoice.extraction?.needsReview).toBe(true);
    expect(result.invoice.totalInclVat).toBe(9876.54);
    expect(result.invoice.totalKWh).toBe(45000);
    expect(result.invoice.maxDemandKVA).toBe(765);
    expect(result.invoice.simMaxDemand).toBe(678);
    const layered = await LayeredExtractor.extractDocument({
      filename: input.name,
      pageTexts: result.pages.map((page) => page.text),
      pageConfidences: result.pages.map((page) => page.confidence / 100),
      sha256Hash: "invoice-fixture",
      isScanned: true,
    });
    expect(layered.metadata.page_count).toBe(4);
    expect(layered.total_invoice_amount.source_page).toBe(4);
    expect(layered.total_invoice_amount.value).toBe(9876.54);
    expect(layered.maximum_demand.value).toBe(765);
    expect(layered.maximum_demand.source_page).toBe(2);
    expect(layered.total_invoice_amount.confidence_score).toBeLessThanOrEqual(1);
  });
});
