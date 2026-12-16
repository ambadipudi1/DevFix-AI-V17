import { config } from '../config/env';
import { metrics } from '../observability/metrics';
import { logger } from '../observability/logger';

export type ModelTarget = 'gemini' | 'staticAnalysis';

export interface RouteDecision {
  target: ModelTarget;
  reason: string;
  isFallback: boolean;
  unsupportedPreference?: string;
  engineModel: string;
}

export class ModelRouter {
  /**
   * Selects only engines that actually execute code-repair logic.
   * Defaults to deterministic static analysis when GEMINI_API_KEY is absent.
   * Rejects obsolete 'localTransformer' repair requests cleanly with explicit reason.
   */
  public static selectModel(
    _code: string,
    _language: string,
    preferredModel?: string,
    requestId: string = 'route_req',
    externalAiConsent: boolean = true
  ): RouteDecision {
    const normalizedPref = (preferredModel || '').trim();

    if (normalizedPref === 'localTransformer') {
      logger.info('model_route_decision', requestId, {
        decision: 'staticAnalysis',
        unsupportedPreference: 'localTransformer',
        reason: 'Experimental Transformer Lab is not a supported code-repair engine; routed to static analysis.',
      });
      metrics.recordAiRequest('staticFallback', 0);
      return {
        target: 'staticAnalysis',
        reason:
          'Unsupported engine preference "localTransformer": the Transformer Lab is educational only. Routed to deterministic Static Analyzer.',
        isFallback: true,
        unsupportedPreference: 'localTransformer',
        engineModel: 'static-analyzer-v1',
      };
    }

    if (normalizedPref === 'staticAnalysis' || externalAiConsent === false) {
      const reason =
        externalAiConsent === false
          ? 'External AI consent not granted; running local deterministic Static Analyzer.'
          : 'Selected by user configuration (Deterministic Static Analyzer)';
      logger.info('model_route_decision', requestId, {
        decision: 'staticAnalysis',
        reason,
      });
      metrics.recordAiRequest('staticFallback', 0);
      return {
        target: 'staticAnalysis',
        reason,
        isFallback: false,
        engineModel: 'static-analyzer-v1',
      };
    }

    if (config.hasGeminiKey) {
      logger.info('model_route_decision', requestId, {
        decision: 'gemini',
        model: config.geminiModel,
        reason: 'Gemini API configured',
      });
      metrics.recordAiRequest('gemini', 0);
      return {
        target: 'gemini',
        reason: `Gemini Multi-Agent System (${config.geminiModel})`,
        isFallback: false,
        engineModel: config.geminiModel,
      };
    }

    logger.info('model_route_decision', requestId, {
      decision: 'staticAnalysis',
      reason: 'Gemini API unconfigured; defaulting to deterministic static analysis',
    });
    metrics.recordAiRequest('staticFallback', 0);
    return {
      target: 'staticAnalysis',
      reason: 'GEMINI_API_KEY not configured; using deterministic Static Analyzer (no paid inference required).',
      isFallback: true,
      engineModel: 'static-analyzer-v1',
    };
  }
}
