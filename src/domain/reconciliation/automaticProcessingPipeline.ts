import { runAutomaticReconciliation } from "./autoReconciliationRunner";
import { billingPeriodWindow } from "./billingPeriodWindow";
/**
 * ENERA AUTOMATIC PROCESSING PIPELINE (REQUIREMENTS 29, 30, 31)
 * =============================================================
 * End-to-end automated orchestration for invoice-telemetry reconciliation:
 *
 *   VALIDATED INVOICE
 *           ↓
 *       MATCH AMR (MatchingEngine: account, site, meter, billing period)
 *           ↓
 *   CREATE RECONCILIATION JOB (Deterministic Idempotency Check)
 *           ↓
 *        PROCESS (Deterministic Derived Determinants & Variances)
 *           ↓
 *      SAVE RESULTS (Zero duplicate financial results)
 *           ↓
 *     UPDATE DASHBOARD (Real-time Broadcast)
 *
 * GUARANTEES:
 * - Explicit multi-candidate matching: returns AMBIGUOUS_MATCH when >1 candidate matches.
 *   Strictly avoids arbitrary or random candidate selection.
 * - Deterministic idempotency: running the same reconciliation twice does not create duplicate
 *   financial ledger results or redundant database comparisons.
 * - Deliberate version transitions: creating a new calculation version produces a new run
 *   while leaving historical runs unchanged.
 */

import Decimal from "decimal.js-light";
import {
  DeterministicReconciliationEngine,
  type AuthoritativeReconciliationInput,
} from "./reconciliationEngine";
import type { AuthoritativeReconciliationPayload, ToleranceConfig } from "./types";
import { DEFAULT_TOLERANCE_CONFIG } from "./types";
import { TariffStorageService } from "@/domain/tariff/tariffStorageService";
import { TariffInterface } from "@/domain/tariff/tariffInterface";
import { PowerFactorEngine } from "./powerFactorEngine";
import { ReconciliationStorageService } from "./reconciliationStorageService";
import { RealtimeRefreshManager } from "@/domain/realtime/realtimeRefreshManager";
import { AuditLedgerService } from "@/domain/audit/auditLedgerService";
import {
  ReconciliationAuditModelBuilder,
  type ReconciliationAuditModel,
} from "./reconciliationAuditModel";
import {
  CALCULATION_ENGINE_V2,
  type CalculationEngineVersion,
} from "./calculationVersioningEngine";
import {
  ReconciliationExceptionFactory,
  type ReconciliationException,
} from "./reconciliationExceptions";
import { computeTotals } from "@/lib/reconciliation";
import { ALL_PRODUCTION_TARIFF_FIXTURES } from "@/domain/tariff/tariffFixtures";
import type { InvoiceData } from "@/lib/store";
import type { Measurement } from "@/lib/parseMeter";
import {
  MatchingEngine,
  type InvoiceMatchTarget,
  type AmrDatasetCandidate,
  type MatchingResult,
} from "./matchingEngine";
import {
  ReconciliationIdempotencyEngine,
  type DeterministicIdentitySource,
} from "./idempotencyEngine";
import {
  ReconciliationFailureHandler,
  type ReconciliationFailureRecord,
} from "./reconciliationFailureHandler";

export type AutomatedPipelineStatus =
  | "PENDING"
  | "PROCESSING"
  | "COMPLETED"
  | "COMPLETED_WITH_EXCEPTIONS"
  | "REVIEW_REQUIRED"
  | "AWAITING_AMR_DATA"
  | "AWAITING_INVOICE_VALIDATION"
  | "AWAITING_TARIFF"
  | "AMBIGUOUS_MATCH"
  | "FAILED";

export interface AutomatedProcessingJobResult {
  jobId: string;
  reconciliationId: string;
  status: AutomatedPipelineStatus;
  message: string;
  invoiceId: string;
  meterId: string;
  billingPeriod: { start: string; end: string };
  telemetryIntervalsProcessed: number;
  calculatedValues: {
    peakKwh: string;
    standardKwh: string;
    offPeakKwh: string;
    totalKwh: string;
    maximumDemandKva: string;
    reactiveEnergyKvarh: string;
    vectorPowerFactor: string;
    calculatedTotalZar: string;
  };
  reconciliationPayload: AuthoritativeReconciliationPayload | null;
  auditModel: ReconciliationAuditModel | null;
  exceptions: ReconciliationException[];
  dashboardNotified: boolean;
  persisted: boolean;
  isIdempotentReplay?: boolean;
  matchingResult?: MatchingResult | null;
}

export class AutomaticProcessingPipeline {
  /**
   * Execute the full 6-stage automated reconciliation lifecycle
   */
  public static async execute(params: {
    invoice: Partial<InvoiceData> | null | undefined;
    telemetryRows?: Measurement[] | null | undefined;
    amrCandidates?: AmrDatasetCandidate[] | null | undefined;
    selectedCandidateId?: string;
    calculationEngineVersion?: CalculationEngineVersion;
    forceNewCalculationVersion?: boolean;
    tolerance?: ToleranceConfig;
    organisationId?: string;
    userId?: string;
  }): Promise<AutomatedProcessingJobResult> {
    const {
      invoice,
      telemetryRows,
      amrCandidates,
      selectedCandidateId,
      calculationEngineVersion = CALCULATION_ENGINE_V2,
      forceNewCalculationVersion = false,
      tolerance = DEFAULT_TOLERANCE_CONFIG,
      organisationId = "DEFAULT_TENANT",
      userId = "SYSTEM_AUTOMATION",
    } = params;

    const timestamp = new Date().toISOString();
    const jobId = `JOB-AUTO-RECON-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;

    // ------------------------------------------------------------------------
    // STAGE 1: VALIDATED INVOICE
    // ------------------------------------------------------------------------
    if (!invoice || !(invoice.invoiceNumber || invoice.invoiceNo)) {
      return this.buildAwaitingResult({
        jobId,
        status: "AWAITING_INVOICE_VALIDATION",
        message: "Pipeline is waiting for an invoice to be uploaded and validated.",
        invoiceId: "UNSPECIFIED",
        meterId: "UNSPECIFIED",
      });
    }

    const invoiceId = (invoice.invoiceNumber || invoice.invoiceNo || "").trim();
    const meterId = (invoice.meterNumber || invoice.premiseId || "MTR-UNKNOWN").trim();
    const bStart = invoice.billingPeriodStart || "";
    const bEnd = invoice.billingPeriodEnd || "";

    // ------------------------------------------------------------------------
    // STAGE 2: MATCH AMR (REQUIREMENT 30)
    // ------------------------------------------------------------------------
    let matchingResult: MatchingResult | null = null;
    let activeIntervals: Measurement[] = (telemetryRows || []).slice();

    if (amrCandidates && amrCandidates.length > 0) {
      const matchTarget: InvoiceMatchTarget = {
        invoiceId,
        invoiceNumber: invoiceId,
        accountNumber: invoice.accountNumber || "",
        siteId: (invoice as any).siteName || invoice.premiseId || undefined,
        meterNumber: meterId,
        billingPeriodStart: bStart,
        billingPeriodEnd: bEnd,
        tenantId: organisationId,
      };

      matchingResult = MatchingEngine.matchInvoiceToAmrCandidates(matchTarget, amrCandidates);

      // Rule: If multiple candidates match, AMBIGUOUS_MATCH. Do NOT select one randomly.
      if (matchingResult.decision === "AMBIGUOUS_MATCH" && !selectedCandidateId) {
        return {
          ...this.buildAwaitingResult({
            jobId,
            status: "AMBIGUOUS_MATCH",
            message: matchingResult.explanation,
            invoiceId,
            meterId,
            billingPeriod: { start: bStart, end: bEnd },
          }),
          matchingResult,
        };
      }

      if (
        matchingResult.decision === "NO_MATCH" &&
        (!telemetryRows || telemetryRows.length === 0)
      ) {
        return {
          ...this.buildAwaitingResult({
            jobId,
            status: "AWAITING_AMR_DATA",
            message: matchingResult.explanation,
            invoiceId,
            meterId,
            billingPeriod: { start: bStart, end: bEnd },
          }),
          matchingResult,
        };
      }

      // If user selected an explicit candidate or an exact unambiguous match was found
      const selected = selectedCandidateId
        ? amrCandidates.find((c) => c.datasetId === selectedCandidateId) ||
          matchingResult.matchedCandidate
        : matchingResult.matchedCandidate;

      if (selected && activeIntervals.length === 0 && selected.metadata?.intervals) {
        activeIntervals = selected.metadata.intervals;
      }
    }

    if (activeIntervals.length === 0) {
      return {
        ...this.buildAwaitingResult({
          jobId,
          status: "AWAITING_AMR_DATA",
          message: `No AMR interval telemetry records matched for meter '${meterId}' during period ${bStart} - ${bEnd}.`,
          invoiceId,
          meterId,
          billingPeriod: { start: bStart, end: bEnd },
        }),
        matchingResult,
      };
    }

    await TariffStorageService.hydrateFromLocal();
    const outcome = runAutomaticReconciliation(invoice, activeIntervals, tolerance);
    if (!outcome.payload || !outcome.rows || !outcome.totals) {
      return {
        ...this.buildAwaitingResult({
          jobId,
          status: outcome.status === "AWAITING_TARIFF" ? "AWAITING_TARIFF" :
            outcome.status === "AWAITING_METER_DATA" ? "AWAITING_AMR_DATA" :
            outcome.status === "FAILED" ? "FAILED" : "AWAITING_INVOICE_VALIDATION",
          message: outcome.message, invoiceId, meterId, billingPeriod: { start: bStart, end: bEnd },
        }),
        matchingResult,
      };
    }
    const intervalsToProcess = outcome.rows;
    const totalIntervals = intervalsToProcess.length;
    const tariffVerId = outcome.payload.tariff_version_id;

    // ------------------------------------------------------------------------
    // STAGE 3: CREATE RECONCILIATION JOB & IDEMPOTENCY CHECK (REQUIREMENT 31)
    // ------------------------------------------------------------------------
    const amrChecksum =
      await ReconciliationIdempotencyEngine.computeTelemetryChecksum(intervalsToProcess);
    const identitySource: DeterministicIdentitySource = {
      tenantId: organisationId,
      invoiceId,
      meterId,
      billingPeriodStart: bStart,
      billingPeriodEnd: bEnd,
      amrSourceChecksum: amrChecksum,
      tariffVersionId: tariffVerId,
      calculationEngineVersion,
      toleranceProfileName: (tolerance as any).profile_name || "DEFAULT_PROFILE",
    };

    const deterministicRunId =
      await ReconciliationIdempotencyEngine.generateDeterministicRunId(identitySource);

    // IDEMPOTENCY EVALUATION:
    // If the same reconciliation runs twice under the same calculation version, reuse results!
    const existingRun = ReconciliationStorageService.getRun(deterministicRunId);
    if (existingRun && !forceNewCalculationVersion) {
      return {
        jobId,
        reconciliationId: deterministicRunId,
        status: existingRun.status === "COMPLETED" ? "COMPLETED" : "REVIEW_REQUIRED",
        message: `Idempotent replay: Deterministic reconciliation run '${deterministicRunId}' already exists under calculation version '${calculationEngineVersion}'. Reused existing results without duplicate financial ledger entries.`,
        invoiceId,
        meterId,
        billingPeriod: { start: bStart, end: bEnd },
        telemetryIntervalsProcessed: totalIntervals,
        calculatedValues: {
          peakKwh: (
            existingRun.determinant_comparisons?.find((c: any) => c.determinant_code === "PEAK_KWH")
              ?.calculated_value || 0
          ).toString(),
          standardKwh: (
            existingRun.determinant_comparisons?.find(
              (c: any) => c.determinant_code === "STANDARD_KWH",
            )?.calculated_value || 0
          ).toString(),
          offPeakKwh: (
            existingRun.determinant_comparisons?.find(
              (c: any) => c.determinant_code === "OFF_PEAK_KWH",
            )?.calculated_value || 0
          ).toString(),
          totalKwh: (
            existingRun.determinant_comparisons?.find(
              (c: any) => c.determinant_code === "TOTAL_KWH",
            )?.calculated_value || 0
          ).toString(),
          maximumDemandKva: (
            existingRun.determinant_comparisons?.find(
              (c: any) => c.determinant_code === "MAXIMUM_DEMAND_KVA",
            )?.calculated_value || 0
          ).toString(),
          reactiveEnergyKvarh: (
            existingRun.determinant_comparisons?.find(
              (c: any) => c.determinant_code === "REACTIVE_ENERGY_KVARH",
            )?.calculated_value || 0
          ).toString(),
          vectorPowerFactor: "1.0000",
          calculatedTotalZar: (existingRun.calculated_total_zar || 0).toString(),
        },
        reconciliationPayload: existingRun,
        auditModel: null,
        exceptions: [],
        dashboardNotified: false,
        persisted: true,
        isIdempotentReplay: true,
        matchingResult,
      };
    }

    try {
      void AuditLedgerService.logEvent(
        "RECONCILIATION_STARTED",
        "reconciliation_job",
        jobId,
        {
          jobId,
          runId: deterministicRunId,
          invoiceId,
          meterId,
          organisationId,
          calculationEngineVersion,
          matchedIntervalCount: totalIntervals,
        },
        userId,
      );
    } catch {
      /* non-blocking */
    }

    // ------------------------------------------------------------------------
    // STAGE 4: PROCESS (Deterministic Derived Values & Variance Calculation)
    // ------------------------------------------------------------------------
    let reconciliationPayload: AuthoritativeReconciliationPayload;
    let totals: any;
    let totalReactiveKvarh = new Decimal(0);
    let derivedVectorPf = new Decimal(1);
    let calculatedTotalZar = "0.00";
    const exceptions: ReconciliationException[] = [];

    try {
      totals = outcome.totals;
      const reactive = outcome.payload.determinant_comparisons.find((item) => item.determinant_code === "REACTIVE_ENERGY_KVARH");
      totalReactiveKvarh = reactive?.calculated_value ?? new Decimal(0);
      derivedVectorPf = PowerFactorEngine.calculatePowerFactor({ kWh: totals.totalKWh, kVArh: totalReactiveKvarh }).calculated_pf;
      reconciliationPayload = {
        ...outcome.payload,
        run_id: deterministicRunId,
        tenant_id: organisationId,
        organisation_id: organisationId,
        calculation_engine_version: calculationEngineVersion,
        status: outcome.settlementReady ? outcome.payload.status : "REVIEW_REQUIRED",
      };

      const energyDiff = new Decimal(totals.totalKWh).minus(invoice.totalKWh || 0);
      if (!energyDiff.isZero()) {
        exceptions.push(
          ReconciliationExceptionFactory.energyVariance({
            component_code: "TOTAL_ACTIVE_ENERGY",
            billed_kwh: invoice.totalKWh || 0,
            amr_kwh: totals.totalKWh,
            expected_kwh: totals.totalKWh,
            absolute_variance: energyDiff.abs().toNumber(),
            percentage_variance: invoice.totalKWh
              ? energyDiff.abs().div(invoice.totalKWh).mul(100).toNumber()
              : null,
          }),
        );
      }

      calculatedTotalZar = reconciliationPayload.calculated_total_zar.toFixed(2);
    } catch (calcError: any) {
      // REQUIREMENT 39: If reconciliation fails, FAILED must be stored.
      // Capture: error code, stage, message, run ID, timestamp.
      // Do not silently return zero. A calculation failure must NEVER appear as Variance = R0.
      const failureRecord = ReconciliationFailureHandler.createFailureRecord({
        runId: deterministicRunId,
        organisationId,
        stage: "CHARGE_CALCULATION",
        errorCode: "ERR_CALCULATION_ENGINE_CRASH",
        message: calcError?.message || "Reconciliation calculation failed.",
        invoiceId,
        meterId,
        billingPeriodStart: bStart,
        billingPeriodEnd: bEnd,
        billedTotalZar: invoice.totalInclVat || invoice.invoiceTotal || 0,
        error: calcError,
      });

      await ReconciliationStorageService.saveFailedRun(failureRecord);

      return {
        jobId,
        reconciliationId: deterministicRunId,
        status: "FAILED",
        message: `Reconciliation FAILED at stage 'CHARGE_CALCULATION': ${calcError?.message || "Calculation failure"}. Error code: ERR_CALCULATION_ENGINE_CRASH.`,
        invoiceId,
        meterId,
        billingPeriod: { start: bStart, end: bEnd },
        telemetryIntervalsProcessed: totalIntervals,
        calculatedValues: {
          peakKwh: "CALCULATION_FAILED",
          standardKwh: "CALCULATION_FAILED",
          offPeakKwh: "CALCULATION_FAILED",
          totalKwh: "CALCULATION_FAILED",
          maximumDemandKva: "CALCULATION_FAILED",
          reactiveEnergyKvarh: "CALCULATION_FAILED",
          vectorPowerFactor: "CALCULATION_FAILED",
          calculatedTotalZar: "CALCULATION_FAILED",
        },
        reconciliationPayload: failureRecord as any,
        auditModel: null,
        exceptions: [],
        dashboardNotified: false,
        persisted: true,
        matchingResult,
      };
    }

    // ------------------------------------------------------------------------
    // STAGE 5: SAVE RESULTS (REQUIREMENT 31)
    // ------------------------------------------------------------------------
    await ReconciliationStorageService.saveRun(reconciliationPayload);

    // Build complete Requirement 26 Audit Model
    const auditModel = ReconciliationAuditModelBuilder.create({
      reconciliation_id: reconciliationPayload.run_id,
      reconciliation_run_id: jobId,
      organisation_id: organisationId,
      created_at: timestamp,
      completed_at: new Date().toISOString(),
      reconciliation_status: outcome.settlementReady ? "COMPLETED" : "REVIEW_REQUIRED",
      invoice: {
        invoice_id: invoiceId,
        invoice_number: invoiceId,
        account_number: invoice.accountNumber || "UNKNOWN",
        invoice_date: invoice.billingDate || bEnd || timestamp.slice(0, 10),
        billed_total_zar: (invoice.totalInclVat || invoice.invoiceTotal || 0).toString(),
        currency: "ZAR",
      },
      meter: {
        meter_id: meterId,
        meter_number: meterId,
        meter_multiplier: 1.0,
        site_id: invoice.premiseId || "DEFAULT_SITE",
      },
      amr_file: {
        amr_file_id: `AMR-${Date.now()}`,
        amr_file_name: "amr_telemetry.csv",
        amr_file_hash_sha256: amrChecksum,
        ingested_at: timestamp,
        interval_count: totalIntervals,
        interval_length_minutes: 30,
        coverage_percentage: outcome.measuredCoveragePct ?? 0,
      },
      billing_period: {
        start_date: bStart,
        end_date: bEnd,
        duration_days: Math.max(1, Math.round((Date.parse(bEnd) - Date.parse(bStart)) / 86_400_000 + 1)),
        season: reconciliationPayload.pricing?.season === "high" ? "HIGH_SEASON" : "LOW_SEASON",
        timezone: "Africa/Johannesburg",
      },
      tariff_version: {
        tariff_id: tariffVerId,
        tariff_code: reconciliationPayload.pricing?.tariff_code ?? tariffVerId,
        tariff_version: reconciliationPayload.pricing?.tariff_version ?? tariffVerId,
        effective_from: outcome.tariffEffectiveFrom ?? bStart,
      },
      calculation_version: {
        calculation_engine_version: calculationEngineVersion,
      },
      tolerance: {
        profile_name: (tolerance as any).profile_name || "DEFAULT_PROFILE",
        thresholds: {
          energy_quantity: { percentage: "0.50", max_kwh: "100.00" },
          demand: { percentage: "1.00", max_kva: "10.00" },
          reactive_energy: { percentage: "2.00", max_kvarh: "50.00" },
          financial_amount: { percentage: "0.50", max_zar: "50.00" },
          financial_percentage: { max_percentage: "0.50" },
        },
        evaluation_mode: "STRICT_ALL_PASS",
      },
      assumptions: [
        {
          id: "ASM-AUTO-01",
          category: "CALENDAR",
          description: "Automated Eskom TOU calendar mapping applied without manual interpolation.",
          applied_at: timestamp,
        },
      ],
      exceptions,
      approval: {
        status: "AUTO_APPROVED",
        approver_name: "Enera Automatic Processing Pipeline",
        approved_at: new Date().toISOString(),
      },
    });

    // ------------------------------------------------------------------------
    // STAGE 6: UPDATE DASHBOARD
    // ------------------------------------------------------------------------
    RealtimeRefreshManager.notifyProcessingComplete({
      entityType: "reconciliation",
      organisationId,
      metadata: {
        runId: reconciliationPayload.run_id,
        invoiceId,
        calculatedTotalZar,
      },
      timestamp: new Date().toISOString(),
    });

    return {
      jobId,
      reconciliationId: reconciliationPayload.run_id,
      status: !outcome.settlementReady ? "REVIEW_REQUIRED" : exceptions.length > 0 ? "COMPLETED_WITH_EXCEPTIONS" : "COMPLETED",
      message: outcome.message,
      invoiceId,
      meterId,
      billingPeriod: { start: bStart, end: bEnd },
      telemetryIntervalsProcessed: totalIntervals,
      calculatedValues: {
        peakKwh: totals.peakKWh.toFixed(2),
        standardKwh: totals.standardKWh.toFixed(2),
        offPeakKwh: totals.offPeakKWh.toFixed(2),
        totalKwh: totals.totalKWh.toFixed(2),
        maximumDemandKva: totals.maxDemandKVA.toFixed(2),
        reactiveEnergyKvarh: totalReactiveKvarh.toFixed(2),
        vectorPowerFactor: derivedVectorPf.toFixed(4),
        calculatedTotalZar,
      },
      reconciliationPayload,
      auditModel,
      exceptions,
      dashboardNotified: true,
      persisted: true,
      isIdempotentReplay: false,
      matchingResult,
    };
  }

  private static buildAwaitingResult(params: {
    jobId: string;
    runId?: string;
    status: AutomatedPipelineStatus;
    message: string;
    invoiceId: string;
    meterId: string;
    billingPeriod?: { start: string; end: string };
  }): AutomatedProcessingJobResult {
    const isFailed = params.status === "FAILED";
    return {
      jobId: params.jobId,
      reconciliationId: params.runId || "UNASSIGNED",
      status: params.status,
      message: params.message,
      invoiceId: params.invoiceId,
      meterId: params.meterId,
      billingPeriod: params.billingPeriod || { start: "", end: "" },
      telemetryIntervalsProcessed: 0,
      calculatedValues: {
        peakKwh: isFailed ? "CALCULATION_FAILED" : "0.00",
        standardKwh: isFailed ? "CALCULATION_FAILED" : "0.00",
        offPeakKwh: isFailed ? "CALCULATION_FAILED" : "0.00",
        totalKwh: isFailed ? "CALCULATION_FAILED" : "0.00",
        maximumDemandKva: isFailed ? "CALCULATION_FAILED" : "0.00",
        reactiveEnergyKvarh: isFailed ? "CALCULATION_FAILED" : "0.00",
        vectorPowerFactor: isFailed ? "CALCULATION_FAILED" : "1.0000",
        calculatedTotalZar: isFailed ? "CALCULATION_FAILED" : "0.00",
      },
      reconciliationPayload: null,
      auditModel: null,
      exceptions: [],
      dashboardNotified: false,
      persisted: false,
    };
  }
}
