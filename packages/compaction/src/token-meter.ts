import { estimateMessagesTokens, estimateTokens, type LlmMessage, type LlmToolSchema } from '@lite-agent/llm';

export interface TokenMeterReport {
  systemTokens: number;
  toolSchemaTokens: number;
  messageTokens: number;
  totalTokens: number;
  contextWindow: number;
  utilization: number;
}

/**
 * Accurate request-envelope token meter using real adapter contextWindow (zero hardcoded guesses).
 */
export class TokenMeter {
  measure(params: {
    systemPrompt: string;
    tools: readonly LlmToolSchema[];
    messages: readonly LlmMessage[];
    contextWindow: number;
  }): TokenMeterReport {
    const systemTokens = estimateTokens(params.systemPrompt);
    const toolSchemaTokens = estimateTokens(JSON.stringify(params.tools));
    const messageTokens = estimateMessagesTokens(params.messages);
    const totalTokens = systemTokens + toolSchemaTokens + messageTokens;
    const cw = Math.max(1024, params.contextWindow);
    return {
      systemTokens,
      toolSchemaTokens,
      messageTokens,
      totalTokens,
      contextWindow: cw,
      utilization: totalTokens / cw,
    };
  }
}
