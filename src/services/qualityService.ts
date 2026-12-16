import { db } from '../../server/database/db';
import {
  ContinuousQualityMetrics,
  QualityGate,
  QualityAlert,
  QualityScanResult,
} from '../types/qualityTypes';
import { DataProvenance } from '../types/predictionTypes';
import { PredictionService } from '../prediction/predictionService';

function inferProvenance(records: Array<{ provenance?: DataProvenance }>): DataProvenance {
  if (records.length === 0) return 'none';
  let hasObserved = false;
  let hasDemo = false;
  for (const r of records) {
    if (r.provenance === 'demo_fixture') hasDemo = true;
    else hasObserved = true;
  }
  if (hasObserved && hasDemo) return 'mixed';
  if (hasDemo) return 'demo_fixture';
  return 'observed';
}

export class ContinuousQualityService {
  private static resolvedAlertIds = new Set<string>();

  /**
   * Computes continuous quality health metrics with honest provenance & zero-data handling.
   */
  public static getQualityMetrics(repoId: string = 'repo_demo_01'): ContinuousQualityMetrics {
    const cutoff30Days = 30;
    const tests = db.getTestHistory(repoId, cutoff30Days);
    const builds = db.getBuildHistory(repoId, cutoff30Days);
    const security = db.getSecurityHistory(repoId, cutoff30Days);
    const deps = db.getDependencyHistory(repoId);
    const maintenance = db.getMaintenanceHistory(repoId, cutoff30Days);

    const provenance = inferProvenance([
      ...tests,
      ...builds,
      ...security,
      ...deps,
      ...maintenance,
    ]);

    const totalBuilds = builds.length;
    const totalTestExecutions = tests.length;
    const totalDeps = deps.length;
    const hasAnyTelemetry =
      totalBuilds > 0 || totalTestExecutions > 0 || security.length > 0 || totalDeps > 0 || maintenance.length > 0;

    if (!hasAnyTelemetry) {
      return {
        repositoryId: repoId,
        provenance: 'none',
        healthScore: 0,
        grade: 'N/A',
        lastContinuousRunAt: new Date().toISOString(),
        monitoringStatus: 'idle',
        testStabilityIndex: 0,
        buildSuccessRate: 0,
        codeQualityIndex: 0,
        flakyTestCount: 0,
        openSecurityAlerts: 0,
        dependencyFreshnessScore: 0,
        gates: [
          {
            id: 'gate-build',
            name: 'Build Integrity Gate',
            category: 'build',
            status: 'warning',
            score: 0,
            metricLabel: 'No CI build telemetry recorded',
            description: 'Enforces clean production build compilation and package bundle integrity.',
            threshold: '>= 90% required for green status',
          },
          {
            id: 'gate-test',
            name: 'Continuous Test Stability Gate',
            category: 'test',
            status: 'warning',
            score: 0,
            metricLabel: 'No test run telemetry recorded',
            description: 'Monitors unit, integration, and regression test suites across continuous pull requests.',
            threshold: '>= 85% required for green status',
          },
          {
            id: 'gate-security',
            name: 'Vulnerability & Security Gate',
            category: 'security',
            status: 'warning',
            score: 0,
            metricLabel: 'No security scan telemetry recorded',
            description: 'Continuous SAST static analysis, secret scans, and dependency vulnerability audits.',
            threshold: '0 critical findings required',
          },
          {
            id: 'gate-deps',
            name: 'Dependency Freshness Gate',
            category: 'dependency',
            status: 'warning',
            score: 0,
            metricLabel: 'No dependency inventory recorded',
            description: 'Detects semantic version drift, unmaintained packages, and security advisories.',
            threshold: '>= 85% up-to-date dependencies',
          },
          {
            id: 'gate-flaky',
            name: 'Flaky Test Watchdog Gate',
            category: 'flaky_tests',
            status: 'warning',
            score: 0,
            metricLabel: 'No test runs available to detect flakiness',
            description: 'Identifies non-deterministic test suites with alternating pass/fail outcomes.',
            threshold: '0 intermittent suites permitted',
          },
        ],
        alerts: [],
        recentTelemetryCount: {
          tests: 0,
          builds: 0,
          securityScans: 0,
          maintenanceRuns: 0,
        },
      };
    }

    // 1. Build Success Rate
    const passedBuilds = builds.filter((b) => b.status === 'success').length;
    const buildSuccessRate = totalBuilds > 0 ? Math.round((passedBuilds / totalBuilds) * 100) : 0;

    // 2. Test Stability Index
    let totalPassedTests = 0;
    let totalFailedTests = 0;
    for (const t of tests) {
      if (t.passed) totalPassedTests++;
      else totalFailedTests++;
    }
    const testStabilityIndex =
      totalTestExecutions > 0 ? Math.round((totalPassedTests / totalTestExecutions) * 100) : 0;

    // 3. Flaky Test Detection
    const flakySuites = new Set<string>();
    const suiteOutcomes = new Map<string, Array<'pass' | 'fail'>>();
    for (const t of tests) {
      const outcome = t.passed ? 'pass' : 'fail';
      const suiteKey = t.module || t.testName;
      const arr = suiteOutcomes.get(suiteKey) || [];
      arr.push(outcome);
      suiteOutcomes.set(suiteKey, arr);
    }
    for (const [suite, outcomes] of suiteOutcomes.entries()) {
      if (outcomes.includes('pass') && outcomes.includes('fail')) {
        flakySuites.add(suite);
      }
    }
    const flakyTestCount = flakySuites.size;

    // 4. Security Findings
    const openSecurityAlerts = security.filter((s) => s.severity === 'critical' || s.severity === 'high').length;

    // 5. Dependency Freshness
    const outdatedDeps = deps.filter((d) => d.isOutdated || d.vulnerabilityCount > 0).length;
    const dependencyFreshnessScore =
      totalDeps > 0 ? Math.round(((totalDeps - outdatedDeps) / totalDeps) * 100) : 100;

    // 6. Overall Code Quality Index
    const effectiveBuild = totalBuilds > 0 ? buildSuccessRate : testStabilityIndex;
    const codeQualityIndex = Math.round(
      effectiveBuild * 0.3 +
        testStabilityIndex * 0.35 +
        dependencyFreshnessScore * 0.2 +
        (openSecurityAlerts === 0 ? 100 : Math.max(20, 100 - openSecurityAlerts * 25)) * 0.15
    );

    // 7. Health Score & Letter Grade
    const healthScore = Math.min(100, Math.max(0, codeQualityIndex));
    let grade: ContinuousQualityMetrics['grade'] = 'B';
    if (healthScore >= 95) grade = 'A+';
    else if (healthScore >= 85) grade = 'A';
    else if (healthScore >= 70) grade = 'B';
    else if (healthScore >= 55) grade = 'C';
    else grade = 'D';

    // 8. Quality Gates Evaluation
    const gates: QualityGate[] = [
      {
        id: 'gate-build',
        name: 'Build Integrity Gate',
        category: 'build',
        status:
          totalBuilds === 0
            ? 'warning'
            : buildSuccessRate >= 90
            ? 'passed'
            : buildSuccessRate >= 75
            ? 'warning'
            : 'failed',
        score: buildSuccessRate,
        metricLabel:
          totalBuilds === 0
            ? 'No build telemetry recorded'
            : `${buildSuccessRate}% Successful CI Builds (${totalBuilds} runs)`,
        description: 'Enforces clean production build compilation and package bundle integrity.',
        threshold: '>= 90% required for green status',
      },
      {
        id: 'gate-test',
        name: 'Continuous Test Stability Gate',
        category: 'test',
        status:
          totalTestExecutions === 0
            ? 'warning'
            : testStabilityIndex >= 85
            ? 'passed'
            : testStabilityIndex >= 70
            ? 'warning'
            : 'failed',
        score: testStabilityIndex,
        metricLabel:
          totalTestExecutions === 0
            ? 'No test telemetry recorded'
            : `${testStabilityIndex}% Tests Passing (${totalFailedTests} failures)`,
        description: 'Monitors unit, integration, and regression test suites across continuous pull requests.',
        threshold: '>= 85% required for green status',
      },
      {
        id: 'gate-security',
        name: 'Vulnerability & Security Gate',
        category: 'security',
        status: openSecurityAlerts === 0 ? 'passed' : openSecurityAlerts <= 2 ? 'warning' : 'failed',
        score: openSecurityAlerts === 0 ? 100 : Math.max(10, 100 - openSecurityAlerts * 30),
        metricLabel: `${openSecurityAlerts} High/Critical Security Findings (${security.length} scans)`,
        description: 'Continuous SAST static analysis, secret scans, and dependency vulnerability audits.',
        threshold: '0 critical/high findings required',
      },
      {
        id: 'gate-deps',
        name: 'Dependency Freshness Gate',
        category: 'dependency',
        status: dependencyFreshnessScore >= 85 ? 'passed' : dependencyFreshnessScore >= 70 ? 'warning' : 'failed',
        score: dependencyFreshnessScore,
        metricLabel:
          totalDeps === 0
            ? 'No dependency records tracked'
            : `${dependencyFreshnessScore}% Up-to-Date Packages (${outdatedDeps} outdated)`,
        description: 'Detects semantic version drift, unmaintained packages, and security advisories.',
        threshold: '>= 85% up-to-date dependencies',
      },
      {
        id: 'gate-flaky',
        name: 'Flaky Test Watchdog Gate',
        category: 'flaky_tests',
        status: flakyTestCount === 0 ? 'passed' : flakyTestCount <= 2 ? 'warning' : 'failed',
        score: flakyTestCount === 0 ? 100 : Math.max(30, 100 - flakyTestCount * 35),
        metricLabel: `${flakyTestCount} Flaky Test Suites Identified`,
        description: 'Identifies non-deterministic test suites with alternating pass/fail outcomes.',
        threshold: '0 intermittent suites permitted',
      },
    ];

    // 9. Continuous Quality Alerts
    const alerts: QualityAlert[] = [];

    if (totalFailedTests > 0) {
      alerts.push({
        id: 'alert-test-failures',
        title: 'Elevated Test Failures Recorded',
        severity: totalFailedTests > 5 ? 'critical' : 'warning',
        category: 'regression',
        affectedModule: tests.find((t) => !t.passed)?.module || 'tests',
        description: `Continuous telemetry recorded ${totalFailedTests} failed test assertions across 30 days.`,
        suggestedAction: 'Inspect failing assertions and update mock determinism or guards.',
        timestamp: new Date().toISOString(),
        resolved: this.resolvedAlertIds.has('alert-test-failures'),
      });
    }

    if (flakyTestCount > 0) {
      alerts.push({
        id: 'alert-flaky-suites',
        title: 'Non-Deterministic Test Suite Behavior',
        severity: 'warning',
        category: 'flaky_test',
        affectedModule: Array.from(flakySuites).join(', ') || 'tests',
        description: `Identified ${flakyTestCount} module(s) with alternating pass/fail outcomes.`,
        suggestedAction: 'Isolate asynchronous timers and external network dependencies.',
        timestamp: new Date(Date.now() - 3600000).toISOString(),
        resolved: this.resolvedAlertIds.has('alert-flaky-suites'),
      });
    }

    if (openSecurityAlerts > 0) {
      alerts.push({
        id: 'alert-security-jwt',
        title: 'Active Security Findings Require Attention',
        severity: 'critical',
        category: 'security_drift',
        affectedModule: security.find((s) => s.severity === 'critical' || s.severity === 'high')?.module || 'security',
        description: `${openSecurityAlerts} high/critical security findings recorded in recent scans.`,
        suggestedAction: 'Rotate any weak defaults and remediate flagged modules.',
        timestamp: new Date(Date.now() - 7200000).toISOString(),
        resolved: this.resolvedAlertIds.has('alert-security-jwt'),
      });
    }

    if (outdatedDeps > 0) {
      alerts.push({
        id: 'alert-deps-outdated',
        title: 'Vulnerable & Outdated Dependencies Detected',
        severity: 'warning',
        category: 'dependency_outdated',
        affectedModule: deps.filter((d) => d.isOutdated).map((d) => d.packageName).join(', ') || 'package.json',
        description: `${outdatedDeps} dependencies have newer semantic versions with security patches available.`,
        suggestedAction: 'Run automated dependency upgrade workflow to align with current patched releases.',
        timestamp: new Date(Date.now() - 14400000).toISOString(),
        resolved: this.resolvedAlertIds.has('alert-deps-outdated'),
      });
    }

    return {
      repositoryId: repoId,
      provenance,
      healthScore,
      grade,
      lastContinuousRunAt: new Date().toISOString(),
      monitoringStatus: 'active',
      testStabilityIndex,
      buildSuccessRate,
      codeQualityIndex,
      flakyTestCount,
      openSecurityAlerts,
      dependencyFreshnessScore,
      gates,
      alerts,
      recentTelemetryCount: {
        tests: tests.length,
        builds: builds.length,
        securityScans: security.length,
        maintenanceRuns: maintenance.length,
      },
    };
  }

  /**
   * Executes a maintenance scan cycle recording observed telemetry and refreshing predictive analysis.
   */
  public static async triggerContinuousMaintenanceCycle(
    repoId: string = 'repo_demo_01'
  ): Promise<QualityScanResult> {
    const startTime = Date.now();
    const scanId = `qscan_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;

    const dbHealth = db.checkHealth();
    const testsBefore = db.getTestHistory(repoId, 30);

    db.saveMaintenanceRecord({
      id: `maint_${Date.now()}`,
      repositoryId: repoId,
      area: 'system/quality-watchdog',
      type: 'patch',
      description: `Quality watchdog audit executed (${testsBefore.length} recent test records, store=${dbHealth.status}).`,
      timestamp: new Date().toISOString(),
      provenance: 'observed',
    });

    await PredictionService.runPredictiveAnalysis(repoId);

    const metrics = this.getQualityMetrics(repoId);
    const durationMs = Date.now() - startTime;

    return {
      scanId,
      timestamp: new Date().toISOString(),
      durationMs,
      healthScore: metrics.healthScore,
      regressionsDetected: 0,
      flakyTestsIdentified: metrics.flakyTestCount,
      newAlerts: metrics.alerts.filter((a) => !a.resolved),
      metrics,
    };
  }

  public static resolveAlert(alertId: string): boolean {
    this.resolvedAlertIds.add(alertId);
    return true;
  }
}
