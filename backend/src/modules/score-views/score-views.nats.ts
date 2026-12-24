export const AI_SCORE_VIEW_PARSE_SUBJECT = 'ai.score_view.parse.v1';
export const AI_SCORE_VIEW_PING_SUBJECT = 'ai.score_view.parse.v1.ping';
export const AI_SCORE_VIEW_QUEUE_GROUP = 'ai_score_view_workers';

export type AiScoreViewParseNatsRequest = {
  query: string;
  systemPrompt: string;
  promptVersion: string;
  /** 'text' (default for DSL) omits Ollama JSON grammar forcing; 'json' keeps legacy JSON mode. */
  responseFormat?: 'text' | 'json';
};

export type AiScoreViewParseNatsResponse =
  | {
      ok: true;
      rawText?: string;
      rawJson?: Record<string, unknown>;
      model: string;
      workerId: string;
      wallMs: number;
      promptMs: number;
      evalMs: number;
      evalTok: number;
    }
  | {
      ok: false;
      code: 'busy' | 'invalid_json' | 'ollama_error' | 'bad_request';
      error: string;
      workerId?: string;
    };

export type AiScoreViewPingResponse = {
  ok: true;
  workerId: string;
  model: string;
  activeJobs: number;
  queuedJobs: number;
  concurrency: number;
  maxQueue: number;
  processedCount: number;
  errorCount: number;
  timestamp: string;
};
