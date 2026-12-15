import { runAutomaticReconciliation } from "../reconciliation/autoReconciliationRunner";
import { toMeasurement } from "../reconciliation/workspaceMeterRows";
/**
 * Authoritative Automatic Processing Pipeline Engine
 * Orchestrates the full 8-step user journey for dual-file intake:
 * Upload successful -> Validating -> Processing -> Extracting -> Normalising -> Reconciling -> Analysing -> Complete
 *
 * Enforces safe stopping on ambiguity and strict non-invention of missing data.
 */

import { SecureIngestionGateway } from "../ingestion/secureIngestionGateway";
import { AmbiguityDetector } from "./ambiguityDetector";
import { DeterministicDiagnosticsEngine } from "../discrepancy/deterministicDiagnosticsEngine";
import { EnergyDataNormalizationEngine } from "../telemetry/energyDataNormalizationEngine";
import { TariffStorageService } from "../tariff/tariffStorageService";
import { InvoiceStorageService } from "../invoice/invoiceStorageService";
import { ReconciliationStorageService } from "../reconciliation/reconciliationStorageService";
import type {
  AutomatedPipelineInput,
  AutomatedPipelineResult,
  AutomatedPipelineProgressCallback,
  AutomatedPipelineStage,
  AmbiguityReport,
} from "./types";
import type { IngestionGatewayResult } from "../ingestion/types";
import { ROLE_PERMISSIONS_MAP, type UserSecurityContext } from "../security/types";

export class AutomaticProcessingPipeline {
  private static pausedRuns: Map<
    string,
    { input: AutomatedPipelineInput; partialResult: AutomatedPipelineResult }
  > = new Map();

  /**
   * Main entry point: Executes the entire 8-stage pipeline automatically without multiple button presses.
   */
  public static async execute(
    input: AutomatedPipelineInput,
    onProgress?: AutomatedPipelineProgressCallback,
  ): Promise<AutomatedPipelineResult> {
    const runId = `AUTO-PIPE-${Date.now()}-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;
    const startedAt = new Date().toISOString();
    const tenantId = input.tenantId || "DEFAULT_TENANT";
    const userId = input.userId || "user-system-admin";

    const notify = (
      stage: AutomatedPipelineStage,
      pct: number,
      msg: string,
      ambiguity?: AmbiguityReport,
    ) => {
      if (onProgress) onProgress(stage, pct, msg, ambiguity);
    };

    try {
      // =========================================================================
      // STAGE 1: UPLOAD_SUCCESSFUL
      // =========================================================================
      notify("UPLOAD_SUCCESSFUL", 12, "Upload successful: Invoice and Meter datasets received");

      // Convert pipeline files to native or mocked File/Blob structures for gateway
      const isInvoiceXlsx =
        input.invoiceFile.name.toLowerCase().endsWith(".xlsx") ||
        input.invoiceFile.name.toLowerCase().endsWith(".xls");
      const invoiceBlob = this.toFileObject(
        input.invoiceFile,
        isInvoiceXlsx
          ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          : "application/pdf",
      );
      const isMeterXlsx =
        input.meterFile.name.toLowerCase().endsWith(".xlsx") ||
        input.meterFile.name.toLowerCase().endsWith(".xls");
      const meterBlob = this.toFileObject(
        input.meterFile,
        isMeterXlsx
          ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          : "text/csv",
      );

      // =========================================================================
      // STAGE 2: VALIDATING
      // =========================================================================
      notify(
        "VALIDATING",
        25,
        "Validating file headers, MIME signatures, and security constraints",
      );

      // Process invoice file through SecureIngestionGateway
      const invoiceResult: IngestionGatewayResult = await SecureIngestionGateway.processUpload(
        invoiceBlob,
        input.invoiceFile.name,
        tenantId,
        userId,
      );

      // Process meter file through SecureIngestionGateway
      const meterResult: IngestionGatewayResult = await SecureIngestionGateway.processUpload(
        meterBlob,
        input.meterFile.name,
        tenantId,
        userId,
      );

      // =========================================================================
      // STAGE 3: PROCESSING
      // =========================================================================
      notify("PROCESSING", 40, "Processing file structures through layout adapters");

      if (!invoiceResult.success) {
        throw new Error(
          `Invoice processing failed: ${invoiceResult.batchJob?.quarantineReason || invoiceResult.errors?.[0]?.errorMessage || "Invalid format"}`,
        );
      }
      if (!meterResult.success) {
        throw new Error(
          `Meter processing failed: ${meterResult.batchJob?.quarantineReason || meterResult.errors?.[0]?.errorMessage || "Invalid format"}`,
        );
      }

      // =========================================================================
      // STAGE 4: EXTRACTING
      // =========================================================================
      notify("EXTRACTING", 55, "Extracting invoice determinants and meter interval readings");

      if (!invoiceResult.extractedInvoice) {
        throw new Error(
          `Extraction failed for invoice "${input.invoiceFile.name}": No invoice determinants could be parsed.`,
        );
      }
      const rawExtracted: any = invoiceResult.extractedInvoice;
      const extractedInvoice = {
        ...rawExtracted,
        meterNumber: rawExtracted.meterNumber || rawExtracted.meterSerial || "",
        billingStart: rawExtracted.billingStart || rawExtracted.billingPeriodStart || "",
        billingEnd: rawExtracted.billingEnd || rawExtracted.billingPeriodEnd || "",
        tariff: rawExtracted.tariff || rawExtracted.tariffName || "",
      };
      const rawIntervals = meterResult.intervals || [];

      // =========================================================================
      // STAGE 5: NORMALISING
      // =========================================================================
      notify("NORMALISING", 70, "Normalising units, Time-of-Use intervals, and determinants");

      // Canonical energy data normalisation (Stage 10 integration)
      const canonicalIntervals = rawIntervals.map((rec: any) => {
        if (rec.peak_kwh !== undefined && rec.kwh !== undefined) {
          return rec;
        }
        return EnergyDataNormalizationEngine.fromCanonicalTelemetryRecord(rec);
      });

      const peakKwh = canonicalIntervals.reduce(
        (sum: number, r: any) => sum + (r.peak_kwh || 0),
        0,
      );
      const standardKwh = canonicalIntervals.reduce(
        (sum: number, r: any) => sum + (r.standard_kwh || 0),
        0,
      );
      const offPeakKwh = canonicalIntervals.reduce(
        (sum: number, r: any) => sum + (r.off_peak_kwh || 0),
        0,
      );
      const totalKwh = canonicalIntervals.reduce((sum: number, r: any) => sum + (r.kwh || 0), 0);
      const maxDemandKva = canonicalIntervals.reduce(
        (max: number, r: any) => Math.max(max, r.kva || 0),
        0,
      );
      const totalKvarh = canonicalIntervals.reduce(
        (sum: number, r: any) => sum + (r.kvarh || 0),
        0,
      );
      const avgPf =
        canonicalIntervals.length > 0
          ? canonicalIntervals.reduce((sum: number, r: any) => sum + (r.power_factor || 1), 0) /
            canonicalIntervals.length
          : 0;

      const normalizedSummary = {
        canonicalIntervals,
        peakKwh,
        standardKwh,
        offPeakKwh,
        totalKwh,
        maxDemandKva,
        totalKvarh,
        averagePowerFactor: avgPf,
      };

      // Ambiguity Check: inspect for blocking ambiguities before calculations
      const ambiguity = AmbiguityDetector.detectAmbiguity(
        runId,
        extractedInvoice,
        canonicalIntervals,
        "NORMALISING",
        {
          overrideMeterId: input.overrideMeterId,
          overrideTariffCode: input.overrideTariffCode,
        },
      );

      if (ambiguity) {
        // STOP SAFELY. Show user what needs attention. Do not invent missing values.
        notify("STOPPED_FOR_AMBIGUITY", 70, `Processing paused: ${ambiguity.title}`, ambiguity);

        const pausedResult: AutomatedPipelineResult = {
          pipelineRunId: runId,
          status: "STOPPED_FOR_AMBIGUITY",
          currentStage: "STOPPED_FOR_AMBIGUITY",
          invoiceIngestion: invoiceResult,
          meterIngestion: meterResult,
          extractedInvoice,
          normalizedDeterminants: normalizedSummary,
          ambiguityReport: ambiguity,
          startedAt,
        };

        this.pausedRuns.set(runId, { input, partialResult: pausedResult });
        return pausedResult;
      }

      // =========================================================================
      // STAGE 6: RECONCILING
      // =========================================================================
      notify("RECONCILING", 85, "Reconciling billed determinants against interval source data");

      const referenceInvoiceId = extractedInvoice.invoiceNumber || `INV-${extractedInvoice.accountNumber || runId}`;
      const selectedMeter = input.overrideMeterId || extractedInvoice.meterNumber || "";
      const selectedTariff = input.overrideTariffCode || extractedInvoice.tariff;
      const reviewInvoice = {
        invoiceNumber: referenceInvoiceId,
        accountNumber: extractedInvoice.accountNumber,
        meterNumber: selectedMeter,
        tariffName: selectedTariff,
        voltage: extractedInvoice.voltage,
        nmd: extractedInvoice.notifiedMaximumDemand,
        billingPeriodStart: extractedInvoice.billingStart,
        billingPeriodEnd: extractedInvoice.billingEnd,
        peakKWh: extractedInvoice.peakKwh,
        standardKWh: extractedInvoice.standardKwh,
        offPeakKWh: extractedInvoice.offPeakKwh,
        totalKWh: extractedInvoice.totalKwh,
        maxDemandKVA: extractedInvoice.billedMaximumDemand ?? extractedInvoice.kva,
        reactiveTotal: extractedInvoice.kvarh,
        energyCharges: extractedInvoice.energyCharges,
        networkDemandCharge: extractedInvoice.demandCharges,
        transmissionNetworkCharge: extractedInvoice.networkCharges,
        serviceCharge: extractedInvoice.serviceCharges,
        ancillary: extractedInvoice.ancillaryCharges,
        vat: extractedInvoice.vat,
        totalInclVat: extractedInvoice.totalInvoice,
        requiresBilledInvoice: Boolean(extractedInvoice.monthlyPeriods?.length),
        reconciliationReviewRequired: invoiceResult.batchJob.state === "REVIEW_REQUIRED",
      };
      await TariffStorageService.hydrateFromLocal();
      const outcome = runAutomaticReconciliation(reviewInvoice, canonicalIntervals.map(toMeasurement));
      const reconPayload = outcome.payload ? { ...outcome.payload, tenant_id: tenantId, organisation_id: tenantId } : undefined;
      if (!reconPayload) {
        notify("COMPLETE", 100, outcome.message);
        return { pipelineRunId: runId, status: "COMPLETED", currentStage: "COMPLETE",
          invoiceIngestion: invoiceResult, meterIngestion: meterResult, extractedInvoice,
          normalizedDeterminants: normalizedSummary, startedAt, completedAt: new Date().toISOString() };
      }

      // Save primary invoice and reconciliation run into storage
      await InvoiceStorageService.saveInvoiceRecord({
        id: referenceInvoiceId,
        invoiceNumber: referenceInvoiceId,
        accountNumber: extractedInvoice.accountNumber,
        customerName: extractedInvoice.customerName,
        billingPeriod: extractedInvoice.billingPeriod,
        billingStart: extractedInvoice.billingStart,
        billingEnd: extractedInvoice.billingEnd,
        totalKwh: extractedInvoice.totalKwh,
        maxDemandKva: extractedInvoice.billedMaximumDemand,
        totalAmount: extractedInvoice.totalInvoice,
        tariffName: extractedInvoice.tariff,
        sourceFileName: input.invoiceFile.name,
        parentBatchRunId: runId,
        organisation_id: tenantId,
      });

      const secContext: UserSecurityContext = {
        userId,
        email: "admin@eskombalancer.co.za",
        organisationId: tenantId,
        role: "ORGANISATION_ADMIN",
        permissions: ROLE_PERMISSIONS_MAP.ORGANISATION_ADMIN,
      };

      if (outcome.settlementReady) await ReconciliationStorageService.saveRun(reconPayload, secContext);

      // =========================================================================
      // STAGE 7: ANALYSING
      // =========================================================================
      notify("ANALYSING", 95, "Analysing variance tolerances, root causes, and billing anomalies");

      const diagnosticInput = {
        reconciliationRun: reconPayload,
        telemetryRecords: canonicalIntervals,
        extractedInvoice,
      };

      const discrepancySummary = DeterministicDiagnosticsEngine.diagnose(diagnosticInput);

      // =========================================================================
      // STAGE 8: COMPLETE
      // =========================================================================
      notify("COMPLETE", 100, outcome.message);

      return {
        pipelineRunId: runId,
        status: "COMPLETED",
        currentStage: "COMPLETE",
        invoiceIngestion: invoiceResult,
        meterIngestion: meterResult,
        extractedInvoice,
        normalizedDeterminants: normalizedSummary,
        reconciliation: reconPayload,
        discrepancyAnalysis: discrepancySummary,
        startedAt,
        completedAt: new Date().toISOString(),
      };
    } catch (err: any) {
      notify("FAILED", 0, `Processing failed: ${err.message}`);
      return {
        pipelineRunId: runId,
        status: "FAILED",
        currentStage: "FAILED",
        startedAt,
        completedAt: new Date().toISOString(),
        error: err.message,
      };
    }
  }

  /**
   * Resumes a paused pipeline run once user has provided the required confirmation / disambiguation.
   */
  public static async resumeWithResolution(
    runId: string,
    resolutions: { overrideMeterId?: string; overrideTariffCode?: string },
    onProgress?: AutomatedPipelineProgressCallback,
  ): Promise<AutomatedPipelineResult> {
    const paused = this.pausedRuns.get(runId);
    if (!paused) {
      throw new Error(`No active paused run found with ID: ${runId}`);
    }

    const updatedInput: AutomatedPipelineInput = {
      ...paused.input,
      overrideMeterId: resolutions.overrideMeterId || paused.input.overrideMeterId,
      overrideTariffCode: resolutions.overrideTariffCode || paused.input.overrideTariffCode,
    };

    this.pausedRuns.delete(runId);
    return this.execute(updatedInput, onProgress);
  }

  /**
   * Helper: converts pipeline file input into a File or File-compatible Blob
   */
  private static toFileObject(fileInput: any, defaultMime: string): File {
    if (typeof File !== "undefined" && fileInput instanceof File) {
      return fileInput;
    }

    const content = fileInput.content || "";
    const name = fileInput.name || "unnamed_file";
    const mime = fileInput.type || defaultMime;

    if (typeof content === "string") {
      const blob = new Blob([content], { type: mime });
      return new File([blob], name, { type: mime });
    }

    const blob = new Blob([content], { type: mime });
    return new File([blob], name, { type: mime });
  }
  /**
   * Fallback invoice extractor for demo / isolated test environments
   */
  private static buildFallbackInvoice(filename: string) {
    return {
      accountNumber: "",
      meterNumber: "",
      tariff: "",
      billingPeriod: "",
      billingStart: "",
      billingEnd: "",
    };
  }
}
