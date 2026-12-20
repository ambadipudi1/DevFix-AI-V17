export type SupportedLanguage =
  | 'Python'
  | 'Java'
  | 'JavaScript'
  | 'TypeScript'
  | 'C'
  | 'C++'
  | 'SQL'
  | 'HTML'
  | 'CSS';

export type ErrorCategory =
  | 'Syntax Error'
  | 'Runtime Error'
  | 'Logical Error'
  | 'Type Error'
  | 'Null/Undefined Error'
  | 'API/Integration Error'
  | 'Database Error'
  | 'Configuration Error'
  | 'Security Issue'
  | 'Performance Issue'
  | 'Edge Case'
  | 'No Obvious Error';

export type DebugStatus = 'error_found' | 'warning' | 'no_error';
export type VerificationStatus = 'no_candidate' | 'unverified' | 'failed' | 'verified' | 'cancelled';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'applied';

export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low';
export type ConfidenceLevel = 'high' | 'medium' | 'low';
export type FindingCategory = 'syntax' | 'logical' | 'runtime' | 'quality' | 'security' | 'ambiguous';
export type EvidenceStatus =
  | 'confirmed_static_defect'
  | 'potential_runtime_risk'
  | 'suspected_logical_defect'
  | 'code_quality_recommendation'
  | 'insufficient_evidence';
export type AnalysisMethod =
  | 'ast_static'
  | 'ast_and_trace'
  | 'ai_assisted'
  | 'hybrid'
  | 'static_heuristic';

export interface DetailedRootCause {
  whatIsWrong: string;
  whereIsProblem: string;
  whyItHappens: string;
  conditions: string;
  expectedBehavior: string;
  proposedChangeSummary: string;
  howToTest: string;
  symptomVsRootCause: string;
}

export interface StructuredFinding {
  findingId: string;
  language: string;
  filePath: string;
  startLine: number;
  endLine: number;
  startColumn: number;
  endColumn: number;
  functionName: string | null;
  className: string | null;
  category: FindingCategory;
  severity: FindingSeverity;
  errorType: string;
  evidenceStatus: EvidenceStatus;
  description: string;
  rootCause: DetailedRootCause;
  evidence: string[];
  confidenceLevel: ConfidenceLevel;
  confidenceExplanation: string;
  suggestedRepair: string;
  analysisMethod: AnalysisMethod;
  repairable: boolean;
  clarificationNeeded?: string;
}

export interface StackTraceFrame {
  filePath: string;
  line: number;
  functionName: string | null;
  matchesSubmittedSource: boolean;
  sourceLineText?: string;
}

export interface StackTraceReference {
  errorType: string | null;
  errorMessage: string;
  frames: StackTraceFrame[];
}

export interface ChangedLineEntry {
  lineNumber: number;
  type: 'add' | 'remove' | 'modify';
  content: string;
}

export interface CandidatePatch {
  candidateId: string;
  workflowId: string;
  attemptNumber: number;
  findingIds: string[];
  originalSourceHash: string;
  candidateSourceHash: string;
  originalCode: string;
  proposedCode: string;
  unifiedDiff: string;
  changedLines: ChangedLineEntry[];
  explanation: string;
  expectedBehavior: string;
  potentialRisks: string[];
  generationMethod: 'deterministic_ast' | 'ai_assisted' | 'hybrid' | 'none';
  validationStatus: 'valid' | 'rejected' | 'no_change';
  validationReasons: string[];
  verificationStatus: VerificationStatus;
  clarificationRequested?: string;
}

export interface DebugProblem {
  title: string;
  description: string;
  severity: 'high' | 'medium' | 'low';
  line?: number | null;
  findingId?: string;
  detailedSeverity?: FindingSeverity;
  startLine?: number;
  endLine?: number;
  startColumn?: number;
  endColumn?: number;
  functionName?: string | null;
  className?: string | null;
  category?: FindingCategory;
  errorType?: string;
  evidenceStatus?: EvidenceStatus;
  evidence?: string[];
  confidenceLevel?: ConfidenceLevel;
  confidenceExplanation?: string;
  suggestedRepair?: string;
  analysisMethod?: AnalysisMethod;
  repairable?: boolean;
}

export type Problem = DebugProblem;

export interface DebugExample {
  input: string;
  expectedOutput: string;
}

export interface ExecutionAttemptLog {
  attempt: number;
  code: string;
  stdout: string;
  stderr: string;
  exitCode?: number;
  success: boolean;
  executionTime?: number;
}

export type ExecutionVerificationStatus = 'passed' | 'failed' | 'skipped' | 'unavailable';
export type VerificationKind = 'smoke' | 'assertion' | 'none';

export interface ExecutionResult {
  attempted: boolean;
  success: boolean;
  unavailable?: boolean;
  status?: ExecutionVerificationStatus;
  verificationKind?: VerificationKind;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  executionTime?: number;
  attempts?: number;
  reason?: string;
  history?: ExecutionAttemptLog[];
}

export interface MCPActivityEvent {
  id: string;
  timestamp: string;
  requesterAgent: string;
  tool: string;
  action: 'requested' | 'received' | 'completed' | 'failed';
  message: string;
  details?: string;
  durationMs?: number;
}

export interface MCPToolInfo {
  name: string;
  description: string;
  status: 'Connected' | 'Ready';
}

export interface DebuggingResult {
  language: SupportedLanguage | string;
  status: DebugStatus;
  verificationStatus?: VerificationStatus;
  summary: string;
  errorTypes: (ErrorCategory | string)[];
  problems: DebugProblem[];
  correctedCode: string;
  changes: string[];
  execution?: ExecutionResult;
  example: DebugExample;
  learningTip: string;
  // Engine routing and timing metadata
  modelTarget?: 'gemini' | 'staticAnalysis' | string;
  engineUsed?: string;
  routingReason?: string;
  unsupportedPreference?: string;
  elapsedMs?: number;
  // Phase C2 structured output & patch details
  analysisMode?: 'static_ast' | 'ai_assisted' | 'hybrid' | 'static_heuristic';
  structuredFindings?: StructuredFinding[];
  candidatePatch?: CandidatePatch;
  // Phase C3 Deterministic Verification & Review Audit Report
  verificationReport?: DeterministicVerificationReport;
  // Multi-Agent Stage 3 & 4 extensions
  analysis?: AnalysisResult;
  fix?: FixResult;
  test?: TestResult;
  review?: ReviewResult;
  attempts?: number;
  agentTimeline?: AgentStep[];
  mcpActivity?: MCPActivityEvent[];
  mcpToolsUsed?: string[];
  mcpStatus?: 'Connected' | 'Disconnected';
  // Phase C1 Shared Workflow State tracking
  workflowId?: string;
  workflowState?: WorkflowState;
}

// Stage 3 & 4 Multi-Agent Structured Communication
export interface AnalysisResult {
  status: string;
  summary: string;
  errorTypes: string[];
  problems: Problem[];
  recommendations: string[];
  uncertainty?: string;
  language?: string;
  analysisMode?: 'static_ast' | 'ai_assisted' | 'hybrid' | 'static_heuristic';
  structuredFindings?: StructuredFinding[];
  stackTraceAnalysis?: StackTraceReference | null;
  astSummary?: {
    parser: string;
    functions: string[];
    classes: string[];
    imports: string[];
    syntaxValid: boolean;
    truncated?: boolean;
    analysisTimedOut?: boolean;
  };
  clarificationQuestions?: string[];
}

export interface FixResult {
  correctedCode: string;
  changes: string[];
  explanation: string;
  candidatePatch?: CandidatePatch;
  generationMethod?: 'deterministic_ast' | 'ai_assisted' | 'hybrid' | 'none';
  noCandidateReason?: string;
  clarificationRequested?: string;
}

// Phase C3: Automatic Test Discovery, Test Generation, Static Validation, and Verification Engine
export type TestFrameworkKind =
  | 'pytest'
  | 'unittest'
  | 'vitest'
  | 'jest'
  | 'node_test'
  | 'custom_script'
  | 'inline_assertion';

export interface DiscoveredTestArtifact {
  filePath: string;
  framework: TestFrameworkKind;
  language: string;
  command: string;
  reason: string;
}

export interface TestDiscoveryReport {
  mode: 'repository' | 'snippet';
  workspacePath?: string;
  detectedFrameworks: string[];
  recommendedCommand: string | null;
  discoveredFiles: DiscoveredTestArtifact[];
  inlineAssertionCount: number;
  inlineAssertions: string[];
  notes: string[];
}

export interface GeneratedTestCase {
  id: string;
  title: string;
  category: 'regression' | 'edge_case';
  targetFindingId?: string;
  targetFunction?: string | null;
  inputDescription: string;
  expectedOutcome: string;
  assertionCode: string;
  executable: boolean;
}

export interface GeneratedTestSuite {
  language: string;
  targetFunction: string | null;
  regressionTests: GeneratedTestCase[];
  edgeCaseTests: GeneratedTestCase[];
  runnableScript: string;
  executableCount: number;
  notes: string[];
}

export interface StaticCandidateValidationCheck {
  id:
    | 'syntax_validity'
    | 'defect_resolution'
    | 'no_regressions_introduced'
    | 'no_silent_suppression'
    | 'api_signature_preserved'
    | 'candidate_non_empty'
    | 'not_duplicate';
  label: string;
  passed: boolean;
  details: string;
}

export interface StaticCandidateValidationReport {
  passed: boolean;
  syntaxValid: boolean;
  resolvedFindingIds: string[];
  remainingFindingsCount: number;
  remainingBlockingDefects: number;
  newlyIntroducedFindingsCount: number;
  checks: StaticCandidateValidationCheck[];
  summary: string;
}

export type VerificationClassification =
  | 'static_assessment'
  | 'smoke_execution'
  | 'behavioral_verification'
  | 'regression_verification'
  | 'insufficient_evidence'
  | 'failed_verification'
  | 'no_candidate'
  | 'cancelled';

export interface VerificationEvidenceInput {
  cancelled?: boolean;
  noCandidate?: boolean;
  hasValidNonEmptyCandidate: boolean;
  staticValidationPassed?: boolean;
  candidateModified?: boolean;
  originalSourceHash?: string;
  expectedOriginalSourceHash?: string;
  candidateSourceHash?: string;
  expectedCandidateSourceHash?: string;
  workflowId?: string;
  expectedWorkflowId?: string;
  executionAttempted: boolean;
  executionUnavailable?: boolean;
  executionProvider?: string;
  trustedExecutionProvider?: boolean;
  baselineReproduced: boolean;
  candidateRuntimeSuccess: boolean;
  verificationKind?: VerificationKind;
  behavioralTestsPassed: boolean;
  regressionTestsPassed: boolean;
  totalTests: number | null | undefined;
  passedTests: number | null | undefined;
  failedTests: number | null | undefined;
  skippedTests: number | null | undefined;
  regressionsDetected?: number;
  baselineTestDefinitionHash?: string;
  candidateTestDefinitionHash?: string;
  testDefinitionsConsistent?: boolean;
  untrustedSentinelForged?: boolean;
  requireReviewerApproval?: boolean;
  reviewerApproved?: boolean;
  reviewerRejected?: boolean;
}

export interface VerificationDecisionResult {
  verificationStatus: VerificationStatus;
  classification: VerificationClassification;
  eligibleForVerified: boolean;
  reviewerDisposition: 'approved' | 'unverified' | 'insufficient_evidence' | 'rejected';
  reviewerApproved: boolean;
  failedRequirements: string[];
  satisfiedRequirements: string[];
  reason: string;
}

export interface DeterministicVerificationReport {
  workflowId?: string;
  workflowAttempt: number;
  language: string;
  originalSourceHash?: string;
  candidateSourceHash?: string;
  overallVerdict: VerificationStatus;
  classification?: VerificationClassification;
  verificationDecision?: VerificationDecisionResult;
  staticValidation: StaticCandidateValidationReport;
  testDiscovery: TestDiscoveryReport;
  generatedTests: GeneratedTestSuite;
  runtimeExecution: {
    attempted: boolean;
    passed: boolean;
    unavailable: boolean;
    verificationKind: VerificationKind;
    exitCode?: number;
    stdout: string;
    stderr: string;
    executionTimeMs?: number;
    reason?: string;
    assertionSuiteExecuted?: boolean;
    assertionSuitePassed?: boolean;
    regressionTestsPassed?: boolean;
    baselineAttempted?: boolean;
    baselineReproduced?: boolean;
    totalTests?: number | null;
    passedTests?: number | null;
    failedTests?: number | null;
    skippedTests?: number | null;
    executionProvider?: string;
    trustedExecutionProvider?: boolean;
    baselineTestDefinitionHash?: string;
    candidateTestDefinitionHash?: string;
    testDefinitionsConsistent?: boolean;
    untrustedSentinelForged?: boolean;
  };
  generatedAt: string;
}

export interface ReviewAuditCheck {
  id: string;
  label: string;
  status: 'pass' | 'fail' | 'warn' | 'unverified';
  details: string;
}

export interface TestResult {
  attempted: boolean;
  success: boolean;
  unavailable?: boolean;
  status?: ExecutionVerificationStatus;
  verificationKind?: VerificationKind;
  stdout: string;
  stderr: string;
  exitCode?: number;
  executionTime?: number;
  timedOut?: boolean;
  attempt: number;
  attempts?: number;
  reason?: string;
  workflowId?: string;
  originalSourceHash?: string;
  candidateSourceHash?: string;
  executionProvider?: string;
  trustedExecutionProvider?: boolean;
  baselineReproduced?: boolean;
  behavioralTestsPassed?: boolean;
  regressionTestsPassed?: boolean;
  totalTests?: number | null;
  passedTests?: number | null;
  failedTests?: number | null;
  skippedTests?: number | null;
  baselineTestDefinitionHash?: string;
  candidateTestDefinitionHash?: string;
  testDefinitionsConsistent?: boolean;
  untrustedSentinelForged?: boolean;
  staticValidation?: StaticCandidateValidationReport;
  generatedTests?: GeneratedTestSuite;
  discoveredTests?: TestDiscoveryReport;
  verificationReport?: DeterministicVerificationReport;
}

export interface ReviewResult {
  approved: boolean;
  changeRequested?: boolean;
  disposition?: 'approved' | 'unverified' | 'insufficient_evidence' | 'rejected';
  verificationStatus?: VerificationStatus;
  verificationClassification?: VerificationClassification;
  failedVerificationRequirements?: string[];
  summary: string;
  remainingIssues: string[];
  recommendations: string[];
  auditChecklist?: ReviewAuditCheck[];
  independentAssessment?: string;
  riskLevel?: 'low' | 'medium' | 'high';
  diffSummary?: {
    addedLines: number;
    removedLines: number;
    changedEntries: number;
  };
}

export type AgentName = 'Manager' | 'Analyzer' | 'Fixer' | 'Tester' | 'Reviewer';
export type AgentStatus = 'Waiting' | 'Working' | 'Completed' | 'Failed';

export interface AgentStep {
  id: string;
  agent: AgentName;
  status: AgentStatus;
  timestamp: string;
  summary?: string;
  details?: string;
  cycle?: number;
}

// Phase C1: Genuine Shared Multi-Agent Workflow State
export type WorkflowStage =
  | 'init'
  | 'analyze'
  | 'fix'
  | 'test'
  | 'review'
  | 'manager_decide'
  | 'completed'
  | 'cancelled'
  | 'failed';

export interface WorkflowRootCause {
  summary: string;
  errorTypes: string[];
  affectedLines: Array<number | null>;
  recommendations: string[];
  uncertainty?: string;
  detailedRootCauses?: DetailedRootCause[];
}

export interface CandidatePatchRecord {
  attempt: number;
  candidateSourceHash: string;
  correctedCode: string;
  changes: string[];
  explanation: string;
  deduplicated: boolean;
  createdAt: string;
  candidatePatch?: CandidatePatch;
}

export interface TestEvidenceRecord {
  attempt: number;
  workflowId?: string;
  originalSourceHash?: string;
  candidateSourceHash: string;
  attempted: boolean;
  success: boolean;
  unavailable: boolean;
  status: ExecutionVerificationStatus;
  verificationKind: VerificationKind;
  stdout: string;
  stderr: string;
  exitCode?: number;
  executionTime?: number;
  timedOut?: boolean;
  reason?: string;
  timestamp: string;
  staticValidationPassed?: boolean;
  generatedTestCount?: number;
  discoveredTestCount?: number;
  executionProvider?: string;
  trustedExecutionProvider?: boolean;
  baselineReproduced?: boolean;
  behavioralTestsPassed?: boolean;
  regressionTestsPassed?: boolean;
  totalTests?: number | null;
  passedTests?: number | null;
  failedTests?: number | null;
  skippedTests?: number | null;
  baselineTestDefinitionHash?: string;
  candidateTestDefinitionHash?: string;
  testDefinitionsConsistent?: boolean;
  untrustedSentinelForged?: boolean;
  verificationReport?: DeterministicVerificationReport;
}

export interface WorkflowExecutionLogEntry {
  id: string;
  timestamp: string;
  agent: AgentName;
  stage: WorkflowStage;
  event: string;
  message: string;
  attempt?: number;
  durationMs?: number;
  metadata?: Record<string, unknown>;
}

export interface WorkflowErrorEntry {
  timestamp: string;
  agent: AgentName;
  stage: WorkflowStage;
  code: string;
  message: string;
  recoverable: boolean;
}

export interface WorkflowCancellationStatus {
  cancelled: boolean;
  reason?: string;
  cancelledAt?: string;
  cancelledByAgent?: AgentName;
}

export interface WorkflowState {
  workflowId: string;
  requestId: string;
  userId?: string;
  repositoryId?: string;
  programmingLanguage: string;
  currentAgent: AgentName;
  currentStage: WorkflowStage;
  originalSourceHash: string;
  candidateSourceHash: string;
  findings: AnalysisResult | null;
  rootCause: WorkflowRootCause | null;
  candidatePatches: CandidatePatchRecord[];
  testEvidence: TestEvidenceRecord[];
  reviewDecision: ReviewResult | null;
  attemptCount: number;
  maxAttempts: number;
  executionLogs: WorkflowExecutionLogEntry[];
  verificationStatus: VerificationStatus;
  errors: WorkflowErrorEntry[];
  cancellationStatus: WorkflowCancellationStatus;
  startedAt: string;
  completedAt: string | null;
}

export interface MultiAgentDebugSession {
  id: string;
  timestamp: string;
  language: SupportedLanguage;
  originalCode: string;
  description?: string;
  analysis: AnalysisResult;
  fix: FixResult;
  test: TestResult;
  review: ReviewResult;
  attempts: number;
  agentTimeline: AgentStep[];
  debuggingResult: DebuggingResult;
  mcpActivity?: MCPActivityEvent[];
  mcpToolsUsed?: string[];
}

export type DebugSession =
  | MultiAgentDebugSession
  | {
      id: string;
      timestamp: string;
      language: SupportedLanguage;
      code: string;
      description?: string;
      debuggingResult: DebuggingResult;
    };

export interface FollowUpMessage {
  id: string;
  role: 'user' | 'model';
  content: string;
  timestamp: string;
}

export interface CodeExampleSnippet {
  id: string;
  title: string;
  category: 'Syntax Error' | 'Runtime Error' | 'Logical Error' | 'Correct Code' | 'Edge Case';
  language: SupportedLanguage;
  description: string;
  code: string;
  userPrompt?: string;
}
