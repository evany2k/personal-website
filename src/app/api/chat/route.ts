import {
  streamText,
  toUIMessageStream,
  createUIMessageStream,
  createUIMessageStreamResponse,
  ModelMessage,
  UIMessageStreamWriter,
} from 'ai';
import { google } from '@ai-sdk/google';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { EVAN_PERSONA_PROMPT } from '@/lib/persona';
import { logChatToDatabase } from '@/lib/chatLogger';
import { checkRateLimit } from '@/lib/rateLimit';
import { after } from 'next/server';
import { headers } from 'next/headers';
import { geminiModel, fallbackGeminiModel, openRouterModel } from '@/lib/models';
import { siteConfig } from '@/data/siteConfig';
import {
  MAX_MESSAGE_LENGTH,
  MAX_HISTORY_MESSAGES,
  MAX_HISTORY_LENGTH,
  MAX_OUTPUT_TOKENS,
} from '@/lib/chatLimits';

export const maxDuration = 45;

function errorResponse(error: string, status: number, headers?: HeadersInit) {
  return Response.json({ error }, { status, headers });
}

type ChatTurn = { role: 'user' | 'assistant'; content: string };

/**
 * Converts the untrusted request body into plain-text user/assistant turns.
 * Anything else (system messages, files, tool calls) is dropped.
 */
function parseChatTurns(body: unknown): ChatTurn[] {
  const messages = (body as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return [];

  return messages.flatMap((message): ChatTurn[] => {
    const role = message?.role;
    if ((role !== 'user' && role !== 'assistant') || !Array.isArray(message.parts)) return [];

    const content = (message.parts as Array<{ type?: unknown; text?: unknown } | null>)
      .map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : ''))
      .join('')
      .trim();
    return content ? [{ role, content }] : [];
  });
}

/** Keeps the most recent turns that fit within the history limits, starting from a user turn. */
function trimHistory(turns: ChatTurn[]): ChatTurn[] {
  const recent = turns.slice(-MAX_HISTORY_MESSAGES);
  let totalLength = recent.reduce((sum, turn) => sum + turn.content.length, 0);

  while (recent.length > 1 && (totalLength > MAX_HISTORY_LENGTH || recent[0].role !== 'user')) {
    totalLength -= recent[0].content.length;
    recent.shift();
  }
  return recent;
}

/**
 * Reusable helper to attempt streaming from a given LLM model.
 * If the model throws an exception OR yields an error chunk before text is produced (e.g. 404 model not found, 429 quota),
 * it returns false so the caller can cleanly fall back to the next candidate model.
 */
async function tryStreamModel({
  model,
  modelName,
  providerName,
  messages,
  writer,
  abortSignal,
}: {
  model: Parameters<typeof streamText>[0]['model'];
  modelName: string;
  providerName: string;
  messages: ModelMessage[];
  writer: UIMessageStreamWriter;
  abortSignal: AbortSignal;
}): Promise<boolean> {
  console.log(`[Chat Pipeline] Attempting generation with model: ${modelName} (${providerName})...`);
  try {
    // Extract the latest user query from the message history for logging
    const lastUserMessage = [...messages].reverse().find((m) => m.role === 'user');
    const userPromptText =
      typeof lastUserMessage?.content === 'string'
        ? lastUserMessage.content
        : Array.isArray(lastUserMessage?.content)
          ? lastUserMessage.content
            .map((c) => ('text' in c ? c.text : ''))
            .join(' ')
          : 'User query';

    // Guarantee background DB insertion in serverless environments
    const logReply = (assistantResponse: string) =>
      after(() =>
        logChatToDatabase({
          userMessage: userPromptText,
          assistantResponse,
          modelName,
          provider: providerName,
          conversationLength: messages.length,
        })
      );
    let streamedText = '';

    const result = streamText({
      model,
      messages,
      instructions: EVAN_PERSONA_PROMPT,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      // Stops the model when the visitor presses Stop or leaves the page
      abortSignal,
      onEnd: ({ text }) => logReply(text),
      onAbort: () => {
        if (streamedText) logReply(streamedText);
      },
    });

    const uiStream = toUIMessageStream({
      stream: result.stream,
      messageMetadata: () => ({
        model: modelName,
        provider: providerName,
      }),
    });

    const reader = uiStream.getReader();
    let hasStreamedText = false;
    const initialBufferedChunks: any[] = [];

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      // Check if provider returned an error chunk before any text was generated
      if (value.type === 'error') {
        console.warn(
          `Model ${modelName} (${providerName}) yielded error chunk:`,
          value.errorText
        );
        if (!hasStreamedText) {
          // Fail early without sending broken error chunks to the client so fallback model can take over
          return false;
        }
      }

      if (value.type === 'text-delta' && value.delta) {
        hasStreamedText = true;
        streamedText += value.delta;
      }

      // If we haven't confirmed text yet and this is a start/metadata chunk, buffer it
      if (!hasStreamedText && (value.type === 'start' || value.type === 'message-metadata')) {
        initialBufferedChunks.push(value);
        continue;
      }

      // Once first text arrives, flush buffered start chunks if any
      if (initialBufferedChunks.length > 0) {
        for (const chunk of initialBufferedChunks) {
          writer.write(chunk);
        }
        initialBufferedChunks.length = 0;
      }

      writer.write(value);
    }

    return hasStreamedText;
  } catch (error: any) {
    console.warn(
      `Stream attempt failed for ${modelName} (${providerName}):`,
      error?.message || error
    );
    return false;
  }
}

export async function POST(req: Request) {
  try {
    // --- Rate Limiting ---
    const headersList = await headers();
    const ip =
      headersList.get('x-forwarded-for')?.split(',')[0].trim() ||
      headersList.get('x-real-ip') ||
      'unknown';
    const rateLimitResult = checkRateLimit(ip);
    if (!rateLimitResult.allowed) {
      const retryAfterSeconds = Math.ceil(rateLimitResult.retryAfterMs / 1000);
      return errorResponse(
        `Too many requests. Please wait ${retryAfterSeconds} seconds before sending another message.`,
        429,
        { 'Retry-After': String(retryAfterSeconds) }
      );
    }

    const turns = parseChatTurns(await req.json().catch(() => null));
    const latestTurn = turns.at(-1);

    if (latestTurn?.role !== 'user') {
      return errorResponse('Please enter a message.', 400);
    }
    if (latestTurn.content.length > MAX_MESSAGE_LENGTH) {
      return errorResponse(
        `Your message is too long. Please keep it under ${MAX_MESSAGE_LENGTH} characters.`,
        400
      );
    }

    const modelMessages = trimHistory(turns);

    const googleKey =
      process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
      process.env.GEMINI_API_KEY;
    const openRouterKey = process.env.OPENROUTER_API_KEY;

    // If neither key is configured, stream a friendly setup guidance message
    if (!googleKey && !openRouterKey) {
      return createUIMessageStreamResponse({
        stream: createUIMessageStream({
          execute: ({ writer }) => {
            const id = 'setup-msg';
            writer.write({
              type: 'message-metadata',
              messageMetadata: {
                model: 'Setup Mode',
                provider: 'System',
              },
            });
            writer.write({ type: 'text-start', id });
            writer.write({
              type: 'text-delta',
              id,
              delta:
                "👋 Hi! I'm Evan's AI Avatar. The chatbot is currently unavailable. \n\nIn the meantime, feel free to browse the [/about](/about), [/resume](/resume), and [/projects](/projects) pages to learn all about Evan's work!",
            });
            writer.write({ type: 'text-end', id });
          },
        }),
      });
    }

    const openrouter = openRouterKey
      ? createOpenRouter({ apiKey: openRouterKey })
      : null;

    const stream = createUIMessageStream({
      execute: async ({ writer }) => {
        // Priority list of fallback candidates
        const candidates = [
          // 1. Primary Google Gemini model
          googleKey && geminiModel
            ? {
              model: google(geminiModel),
              modelName: geminiModel,
              providerName: 'Google Gemini',
            }
            : null,

          // 2. Secondary Google Gemini / Gemma fallback model
          googleKey && fallbackGeminiModel
            ? {
              model: google(fallbackGeminiModel),
              modelName: fallbackGeminiModel,
              providerName: 'Google Gemini',
            }
            : null,

          // 3. Tertiary OpenRouter fallback model
          openrouter && openRouterModel
            ? {
              model: openrouter(openRouterModel),
              modelName: openRouterModel,
              providerName: 'OpenRouter Free',
            }
            : null,
        ].filter(Boolean) as Array<{
          model: Parameters<typeof streamText>[0]['model'];
          modelName: string;
          providerName: string;
        }>;

        // Try candidates in order; stop at the first successful stream
        for (const candidate of candidates) {
          const succeeded = await tryStreamModel({
            model: candidate.model,
            modelName: candidate.modelName,
            providerName: candidate.providerName,
            messages: modelMessages,
            writer,
            abortSignal: req.signal,
          });

          // Don't fall back to another model once the visitor has stopped the reply
          if (succeeded || req.signal.aborted) {
            return;
          }
        }

        // 4. Failure scenario if all candidate models failed
        const id = 'error-msg';
        writer.write({
          type: 'message-metadata',
          messageMetadata: {
            model: 'Connection Notice',
            provider: 'System',
          },
        });
        writer.write({ type: 'text-start', id });
        writer.write({
          type: 'text-delta',
          id,
          delta:
            `I'm currently unable to reach the AI language services due to a temporary network or rate limit issue. Feel free to ask again in a moment, or contact Evan directly at [${siteConfig.email}](mailto:${siteConfig.email}).`,
        });
        writer.write({ type: 'text-end', id });
      },
    });

    return createUIMessageStreamResponse({ stream });
  } catch (error) {
    // Log the details, but never send internal error messages to the visitor
    console.error('Unhandled chat route error:', error);
    return errorResponse('Something went wrong. Please try again in a moment.', 500);
  }
}
