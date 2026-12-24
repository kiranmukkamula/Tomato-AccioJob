'use strict';

const logger = require('../../utils/logger');

const DEFAULT_LLM_TIMEOUT_MS = 6000;

async function generateGroundedAnswerWithLlm({
  question,
  toolOutputs,
  apiKey,
  apiUrl = process.env.LLM_API_URL || 'https://api.openai.com/v1/chat/completions',
  model = process.env.LLM_MODEL || 'gpt-4o-mini',
  timeoutMs = DEFAULT_LLM_TIMEOUT_MS,
  fetchFn = global.fetch,
}) {
  if (!apiKey || typeof fetchFn !== 'function') {
    return { usedLlm: false, reason: 'NO_API_KEY' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(apiUrl, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 220,
        messages: [
          {
            role: 'system',
            content:
              'You are Tomato customer support. Answer strictly using the provided JSON tool outputs from PostgreSQL. Never invent statuses, rider assignments, coordinates, payment details, or ETAs. If information is missing, explicitly state it is unavailable.',
          },
          {
            role: 'user',
            content: JSON.stringify({ question, tool_outputs: toolOutputs }),
          },
        ],
      }),
    });

    if (!response.ok) {
      logger.warn('Support LLM API returned non-OK status; using deterministic fallback', {
        status: response.status,
      });
      return { usedLlm: false, reason: `HTTP_${response.status}` };
    }

    const payload = await response.json();
    const text =
      payload &&
      payload.choices &&
      payload.choices[0] &&
      payload.choices[0].message &&
      typeof payload.choices[0].message.content === 'string'
        ? payload.choices[0].message.content.trim()
        : '';

    if (!text) {
      return { usedLlm: false, reason: 'EMPTY_RESPONSE' };
    }

    return { usedLlm: true, answer: text };
  } catch (error) {
    logger.warn('Support LLM request failed; using deterministic fallback', {
      error: error.message,
    });
    return { usedLlm: false, reason: 'REQUEST_FAILED' };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { generateGroundedAnswerWithLlm };
