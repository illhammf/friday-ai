
import 'dotenv/config';
import { generateVoiceNote } from './audio/generate-voice-note.js';
import {
  getVoiceNoteFailureMessage,
  isVoiceNoteQuotaError,
} from './audio/voice-note-failure.js';
import { transcribeVoiceNote } from './audio/transcribe-voice-note.js';
import {
  privateSessionId,
  groupSessionId,
  groupSenderSessionId,
  initializeDefaultDatabase,
} from './database/history.js';
import {
  detectConversationStyle,
  getStyleInstruction,
  stripServiceCloser,
} from './ai/conversation-style.js';
import {
  generateImage,
  getImageGenerationFailureMessage,
  getImageGenerationQuotaDiagnostic,
  isImageGenerationQuotaError,
} from './ai/generate-image.js';
import { isImageGenerationRequest } from './ai/image-generation-request.js';
import { systemInstruction } from './config/system-instruction.js';
import { ai } from './ai/gemini.js';
import {
  downloadSocialVideo,
  getSocialVideoUrls,
} from './video/download-social-video.js';
import { isSocialVideoDownloadRequest } from './video/video-download-request.js';
import { getVideoDownloadFailureMessage } from './video/video-download-failure.js';
import { formatWhatsAppMessage } from './whatsapp/format-message.js';
import { downloadMediaWithRetry } from './whatsapp/download-media.js';
import { createMemoryService } from './application/memory-service.js';
import { createMemoryRepository } from './database/memory-repository.js';
import {
  handleMemoryCommand,
  getMemoryInstruction,
  parseMemoryCommand,
} from './ai/user-memory.js';
import {
  createImageSticker,
  getImageStickerFailureMessage,
  isImageStickerRequest,
  parseImageStickerOptions,
  readImageStickerData,
} from './whatsapp/image-sticker.js';
import {
  createMessageQueue,
  createMessageDeduplicator,
  getMessageDeduplicationKey,
  isQueueableMessage,
} from './whatsapp/message-queue.js';
import { createWhatsAppAdapters, registerQueuedMessageHandler } from './whatsapp/message-adapter.js';
import {
  getRuntimeSummary,
  inspectRuntime,
} from './config/runtime-diagnostics.js';
import { getAiFailureMessage } from './ai/ai-failure-message.js';
import { ASSISTANT_REQUEST_LIMITS } from './ai/assistant-request.js';
import {
  buildConversationContents,
  dropStaleUnanswered,
  normalizeConversationHistory,
  readAssistantResponse,
} from './ai/conversation-context.js';
import {
  getConversationIntentInstruction,
  isIdentityQuestion,
  isConversationCorrection,
  isShortNonSubstantiveMessage,
  isSharedGroupRecallQuestion,
  selectConversationContext,
} from './ai/conversation-context-policy.js';
import { isVoiceResponseRequest } from './ai/action-intent.js';
import { getListFactsInstruction } from './ai/list-analysis.js';
import { createMessageService } from './application/message-service.js';
import { createTerminalPresenter } from './application/terminal-presenter.js';
import {
  canUsePersonalMemory,
  createSenderIdentityVerifier,
} from './application/sender-identity.js';
import { createCommandRouter } from './application/command-router.js';
import { createApplication } from './application/application-lifecycle.js';
import {
  classifyConversationError,
  getSafeProviderErrorMetadata,
} from './application/conversation-observability.js';
import { createRuntimeReadinessGate } from './application/runtime-readiness.js';
import { createRuntimeClock } from './application/runtime-clock.js';
import { createTemporalService, runtimeTemporalInstruction } from './application/temporal-service.js';
import {
  generateWithModelFallback,
  getModelChain,
} from './ai/model-fallback.js';
import { initializeWithRetry } from './whatsapp/startup-retry.js';
import whatsapp from 'whatsapp-web.js';
import qrcode from 'qrcode-terminal';
import { createRequire } from 'node:module';

const packageMetadata = createRequire(import.meta.url)('../package.json');

const { Client, LocalAuth, MessageMedia } = whatsapp;


const BOT_NAME = process.env.BOT_NAME || 'Friday';
const commandRouter = createCommandRouter({
  botName: BOT_NAME,
  version: packageMetadata.version,
});
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const MODELS = getModelChain(
  MODEL,
  process.env.GEMINI_FALLBACK_MODELS,
  process.env.GEMINI_FALLBACK_MODEL,
);
const terminalPresenter = createTerminalPresenter();
const senderIdentityVerifier = createSenderIdentityVerifier();
const runtimeClock = createRuntimeClock();
const temporalService = createTemporalService({ clock: runtimeClock });

const sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

function isTemporaryGeminiError(error) {
  const status = Number(error?.status || error?.code);
  const message = String(error?.message || error);

  return (
    [429, 500, 502, 503, 504].includes(status) ||
    /\b429\b|\b503\b|UNAVAILABLE|high demand|rate.?limit|quota exceeded|overloaded|temporarily unavailable/i.test(message)
  );
}

function isGeminiQuotaError(error) {
  const status = Number(error?.status || error?.code);
  const message = String(error?.message || error);

  return (
    status === 429 ||
    /RESOURCE_EXHAUSTED|quota exceeded|exceeded your current quota|rate.?limit/i.test(
      message,
    )
  );
}

async function generateWithRetry(model, contents, config, logStage) {
  const maxAttempts = 2;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const attemptStartedAt = Date.now();
    try {
      const providerContext = {
        providerId: 'google-gemini',
        modelId: model,
        attempt,
        handlerExecutionStarted: false,
      };
      logStage?.('ai_provider_attempt', 'started', undefined, providerContext);
      const response = await ai.models.generateContent({
        model,
        contents,
        config,
      });
      logStage?.('ai_provider_attempt', 'completed', undefined, {
        ...providerContext,
        durationMs: Date.now() - attemptStartedAt,
      });
      return response;
    } catch (error) {
      logStage?.('ai_provider_attempt', 'failed', error,
        {
          ...getSafeProviderErrorMetadata(error, {
          providerId: 'google-gemini',
          modelId: model,
          handlerExecutionStarted: false,
          }),
          attempt,
          durationMs: Date.now() - attemptStartedAt,
        });
      if (!isTemporaryGeminiError(error) || attempt === maxAttempts) {
        throw error;
      }

      if (isGeminiQuotaError(error)) {
        throw error;
      }

      const delayMs = 1500 * attempt;

      logStage?.('ai_retry_scheduled', 'continued', error,
        {
          ...getSafeProviderErrorMetadata(error, {
          providerId: 'google-gemini',
          modelId: model,
          handlerExecutionStarted: false,
          }),
          attempt,
        });

      await sleep(delayMs);
    }
  }

  throw new Error('Semua percobaan Gemini gagal.');
}

// Warna terminal ANSI, tanpa dependensi tambahan.
const terminal = {
  reset: '\x1b[0m',
  cyan: '\x1b[36m',
  brightCyan: '\x1b[96m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  gray: '\x1b[90m',
  bold: '\x1b[1m',
};

function printBanner() {
  terminalPresenter.startup({
    name: BOT_NAME.toUpperCase(),
    version: packageMetadata.version,
    model: MODEL,
  });
  return;

  const c = terminal;

  console.clear();

  console.log(`${c.brightCyan}${c.bold}
██╗ ██╗      ██╗  ██╗  █████╗  ███╗   ███╗
██║ ██║      ██║  ██║ ██╔══██╗ ████╗ ████║
██║ ██║      ███████║ ███████║ ██╔████╔██║
██║ ██║      ██╔══██║ ██╔══██║ ██║╚██╔╝██║
██║ ███████╗ ██║  ██║ ██║  ██║ ██║ ╚═╝ ██║
╚═╝ ╚══════╝ ╚═╝  ╚═╝ ╚═╝  ╚═╝ ╚═╝     ╚═╝

███████╗ ██╗ ██████╗  ███╗   ███╗  █████╗  ███╗   ██╗ ███████╗ ██╗   ██╗  █████╗  ██╗  ██╗
██╔════╝ ██║ ██╔══██╗ ████╗ ████║ ██╔══██╗ ████╗  ██║ ██╔════╝ ╚██╗ ██╔╝ ██╔══██╗ ██║  ██║
█████╗   ██║ ██████╔╝ ██╔████╔██║ ███████║ ██╔██╗ ██║ ███████╗  ╚████╔╝  ███████║ ███████║
██╔══╝   ██║ ██╔══██╗ ██║╚██╔╝██║ ██╔══██║ ██║╚██╗██║ ╚════██║   ╚██╔╝   ██╔══██║ ██╔══██║
██║      ██║ ██║  ██║ ██║ ╚═╝ ██║ ██║  ██║ ██║ ╚████║ ███████║    ██║    ██║  ██║ ██║  ██║
╚═╝      ╚═╝ ╚═╝  ╚═╝ ╚═╝     ╚═╝ ╚═╝  ╚═╝ ╚═╝  ╚═══╝ ╚══════╝    ╚═╝    ╚═╝  ╚═╝ ╚═╝  ╚═╝
${c.reset}`);

  console.log(`${c.cyan}  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${c.reset}`);
  console.log(`${c.bold}             PERSONAL AI ASSISTANT${c.reset}`);
  console.log(`${c.gray}                 SYSTEM INITIALIZATION${c.reset}`);
  console.log(`${c.cyan}  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${c.reset}\n`);

  console.log(`  ${c.green}●${c.reset} ${c.bold}FRIDAY${c.reset}       Personal AI Assistant`);
  console.log(`  ${c.green}●${c.reset} ${c.bold}AI ENGINE${c.reset}    ${MODEL}`);
  console.log(`  ${c.yellow}●${c.reset} ${c.bold}WHATSAPP${c.reset}     Menunggu koneksi...`);
  console.log(`  ${c.green}●${c.reset} ${c.bold}PRIVATE CHAT${c.reset} Aktif`);
  console.log(`  ${c.green}●${c.reset} ${c.bold}GROUP MODE${c.reset}   Trigger: Friday`);

  console.log(`\n${c.cyan}  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${c.reset}`);
  console.log(`${c.brightCyan}  Initializing systems. Please wait...${c.reset}\n`);
}

// Fungsi log dengan warna dan label.
const logStyle = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  cyan: '\x1b[36m',
  blue: '\x1b[34m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  gray: '\x1b[90m',
  purple: '\x1b[35m',
};

function logEvent(type, title, detail = '') {
  terminalPresenter.event(type, title, detail);
  return;

  const styles = {
    info: ['INFO', logStyle.cyan],
    ai: ['GEMINI', logStyle.purple],
    success: ['SUCCESS', logStyle.green],
    warn: ['RETRY', logStyle.yellow],
    error: ['ERROR', logStyle.red],
    voice: ['VOICE', logStyle.blue],
  };

  const [label, color] = styles[type] || styles.info;
  const timestamp = new Date().toLocaleTimeString('id-ID', {
    hour12: false,
  });

  console.log(
    `${logStyle.gray}${timestamp}${logStyle.reset} ` +
    `${color}${logStyle.bold}[${label}]${logStyle.reset} ` +
    `${title}` +
    (detail ? ` ${logStyle.gray}│ ${detail}${logStyle.reset}` : '')
  );
}

function logDivider() {
  console.log(
    `${logStyle.gray}────────────────────────────────────────────${logStyle.reset}`
  );
}

function safeConversationLogMetadata(fields) {
  const numeric = Object.fromEntries(
    ['durationMs', 'inputTokens', 'outputTokens', 'totalTokens']
      .filter((key) => Number.isFinite(fields[key]))
      .map((key) => [key, fields[key]]),
  );
  const metadata = { ...numeric };
  for (const key of ['providerId', 'modelId', 'nextModelId', 'errorName', 'providerErrorCode', 'identityStatus', 'rejectReason']) {
    const value = fields[key];
    if (
      typeof value === 'string' &&
      value.length <= 100 &&
      /^[A-Za-z0-9_.\/-]+$/.test(value) &&
      (key !== 'providerId' || value === 'google-gemini')
    ) {
      metadata[key] = value;
    }
  }
  if (Number.isInteger(fields.httpStatus)) metadata.httpStatus = fields.httpStatus;
  if (typeof fields.retryable === 'boolean') metadata.retryable = fields.retryable;
  if (typeof fields.handlerExecutionStarted === 'boolean') {
    metadata.handlerExecutionStarted = fields.handlerExecutionStarted;
  }
  if (Number.isInteger(fields.attempt) && fields.attempt > 0 && fields.attempt <= 10) {
    metadata.attempt = fields.attempt;
  }
  if (typeof fields.operation === 'string') metadata.operation = fields.operation.slice(0, 80);
  return metadata;
}

  // Fungsi utama untuk mengajukan pertanyaan ke FRIDAY dan mendapatkan jawaban.
  async function askFriday({
    question,
    voiceRequested = false,
    privateSession,
    personalMemorySession = privateSession,
    sharedGroupSession = null,
    senderGroupSession = null,
    senderName = 'Pengguna',
    senderIdentity = null,
    image,
    logStage,
  }, database, memoryService) {
    // Tentukan jenis percakapan.
    const isGroup = Boolean(sharedGroupSession);

    // Ambil riwayat hanya dari sesi yang sedang digunakan.
    // Grup tidak boleh membaca riwayat percakapan pribadi.
    const useSharedGroupContext = isGroup && isSharedGroupRecallQuestion(question);
    const activeSession = isGroup
      ? (useSharedGroupContext ? sharedGroupSession : (senderGroupSession || sharedGroupSession))
      : privateSession;

    const rawHistory = database.loadHistory(activeSession, 10);
    const normalizedHistory = normalizeConversationHistory(rawHistory);
    const answeredHistory = dropStaleUnanswered(normalizedHistory.history);
    const historySelection = selectConversationContext(answeredHistory, question);
    const history = historySelection.history;
    if (normalizedHistory.removedEmptyEntries > 0) {
      logEvent(
        'warn',
        'Entri riwayat kosong dilewati',
        `Jumlah: ${normalizedHistory.removedEmptyEntries}`,
      );
    }
    if (normalizedHistory.excludedOlderEntries > 0) {
      logEvent(
        'warn',
        'Riwayat lama dikeluarkan dari konteks Gemini',
        `Jumlah: ${normalizedHistory.excludedOlderEntries}; batas teks history aplikasi: ${ASSISTANT_REQUEST_LIMITS.maxHistoryTextBytes} byte`,
      );
    }
    if (historySelection.excludedEarlierCount > 0) {
      logStage?.('conversation_context', 'completed', undefined, {
        operation: `recent=${historySelection.recentCount}; relevantEarlier=${historySelection.relevantEarlierCount}; excludedEarlier=${historySelection.excludedEarlierCount}`,
      });
    }
    const userMemories = isGroup || !canUsePersonalMemory(senderIdentity)
      || isShortNonSubstantiveMessage(question)
      || isIdentityQuestion(question)
      || isConversationCorrection(question)
      || historySelection.intent === 'recent_recall'
      ? []
      : memoryService.retrieve(personalMemorySession, question);

    const conversationStyle = detectConversationStyle(question, history);
    const dynamicStyle = getStyleInstruction(conversationStyle);

    const aiStart = Date.now();


    const config = {
      systemInstruction: [
        systemInstruction,
        runtimeTemporalInstruction(runtimeClock),
        (voiceRequested || isVoiceResponseRequest(question))
          ? 'FORMAT JAWABAN: VOICE NOTE\nJawab substansi yang diminta pengguna secara langsung. Teks jawaban ini akan dibacakan sebagai audio; jangan menyebut proses internal, provider, pembuatan audio, pengiriman, atau status pemrosesan. Buat penjelasan speech-ready yang natural dan lengkap sesuai pertanyaan, tanpa Markdown, paling panjang sekitar 3000 karakter.'
          : '',
        isGroup
          ? (useSharedGroupContext
            ? 'Ini adalah permintaan ringkasan diskusi grup. Sumber: CURRENT_MESSAGE + SHARED_GROUP_CONTEXT. Gunakan hanya shared group context yang tersedia dan jangan menganggap pernyataan peserta lain sebagai fakta pribadi pengirim saat ini.'
            : 'Ini adalah percakapan grup. Sumber: CURRENT_MESSAGE + CURRENT_SENDER_GROUP_HISTORY bila tersedia. Jangan menganggap pernyataan atau memori peserta lain sebagai milik pengirim saat ini. SHARED_GROUP_CONTEXT hanya boleh dipakai bila diminta secara eksplisit.')
          : '',
        getConversationIntentInstruction(historySelection.intent),
        dynamicStyle,
        getMemoryInstruction(userMemories),
        // Counted over the unfiltered history: the list may be outside the selected context.
        getListFactsInstruction(question, normalizedHistory.history),
      ].filter(Boolean).join('\n\n'),
    };

    const { contents } = buildConversationContents({
      question,
      history,
      image,
      systemInstruction: config.systemInstruction,
      conversationType: isGroup ? 'group' : 'private',
      senderName,
    });

    let response;

    logStage?.('ai_provider_request', 'started');
    response = await generateWithModelFallback(
      MODELS,
      (model) => generateWithRetry(model, contents, config, logStage),
      {
        onFallback: ({ model, nextModel, error }) => {
          logStage?.('ai_model_fallback', 'continued', error, {
            ...getSafeProviderErrorMetadata(error, {
              providerId: 'google-gemini',
              modelId: model,
              handlerExecutionStarted: false,
            }),
            nextModelId: nextModel,
          });
        },
      },
    );

    // Catat waktu respons dan penggunaan token.
    const usage = response.usageMetadata || {};
    logStage?.('ai_provider_response', 'completed', undefined, {
      durationMs: Date.now() - aiStart,
      inputTokens: usage.promptTokenCount,
      outputTokens: usage.candidatesTokenCount,
      totalTokens: usage.totalTokenCount,
    });

    const answer = readAssistantResponse(response);
    return conversationStyle === 'technical' ? answer : stripServiceCloser(answer);
  }


const incomingMessageQueue = createMessageQueue({ maxPending: 3 });
const incomingMessageDeduplicator = createMessageDeduplicator();
const runtimeReadiness = createRuntimeReadinessGate();
let fridayReadyAt = 0;
let client;
let whatsappAdapters;
let databaseOperations;
let memoryService;

function configureClientEvents(clientInstance) {
  clientInstance.on('qr', (qr) => {
    terminalPresenter.status('WHATSAPP QR REQUIRED', 'yellow', 'Pindai QR pada WhatsApp Perangkat tertaut.');
    if (process.env.FRIDAY_LOG_MODE === 'json' || process.env.FRIDAY_LOG_MODE === 'quiet') return;
    console.log('\nPindai QR ini menggunakan WhatsApp FRIDAY:');
    qrcode.generate(qr, { small: true });
    console.log('\nBuka WhatsApp > Perangkat tertaut > Tautkan perangkat.');
  });

  clientInstance.on('authenticated', () => {
    terminalPresenter.status('WHATSAPP AUTHENTICATED', 'green');
    return;
  });

  clientInstance.on('ready', () => {
    if (!runtimeReadiness.markReady()) {
      logEvent('warn', 'Event WhatsApp ready diabaikan', 'Shutdown sudah dimulai.');
      return;
    }
    fridayReadyAt = Math.floor(Date.now() / 1000);
    terminalPresenter.status('FRIDAY ONLINE', 'green', `WhatsApp connected · ${MODEL} · menunggu pesan`);
    return;

    const c = terminal;

    console.log(`\n${c.cyan}  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${c.reset}`);
    console.log(`  ${c.green}●${c.reset} ${c.bold}CONNECTION ESTABLISHED${c.reset}`);
    console.log(`  ${c.green}●${c.reset} WhatsApp       ${c.green}CONNECTED${c.reset}`);
    console.log(`  ${c.green}●${c.reset} AI Engine      ${MODEL}`);
    console.log(`  ${c.green}●${c.reset} Private Chat   ACTIVE`);
    console.log(`  ${c.green}●${c.reset} Group Mode     ACTIVE`);
    console.log(`  ${c.gray}  Ready timestamp: ${fridayReadyAt}${c.reset}`);
    console.log(`  ${c.cyan}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${c.reset}`);
    console.log(`\n  ${c.brightCyan}${c.bold}${BOT_NAME} is online.${c.reset}`);
    console.log(`  ${c.gray}Menunggu pesan masuk...${c.reset}\n`);
  });

  clientInstance.on('auth_failure', (message) => {
    terminalPresenter.status('WHATSAPP AUTHENTICATION FAILED', 'red', 'Periksa sesi autentikasi dan jalankan recovery yang terdokumentasi.');
    return;
  });

  clientInstance.on('disconnected', (reason) => {
    terminalPresenter.status('WHATSAPP DISCONNECTED', 'red', 'Koneksi terputus; tidak ada pesan otomatis yang dikirim ulang.');
    return;
  });
}

async function logRuntimeDiagnostics() {
  const results = await inspectRuntime();
  const summary = getRuntimeSummary(results);

  for (const result of results) {
    if (result.ok) {
      logEvent('success', `${result.label} tersedia`, result.detail);
    } else {
      const eventType = result.required ? 'error' : 'warn';
      logEvent(eventType, `${result.label} belum siap`, result.detail);
      terminalPresenter.status('RUNTIME GUIDANCE', eventType === 'error' ? 'red' : 'yellow', result.guidance);
    }
  }

  if (summary.requiredFailed.length > 0) {
    logEvent(
      'warn',
      'Friday berjalan dengan runtime yang tidak didukung',
      'Perbaiki kebutuhan wajib yang ditandai ERROR.',
    );
  }
}


const messageService = createMessageService({
  identity: senderIdentityVerifier,
  temporal: temporalService,
  botName: BOT_NAME,
  getReadyAt: () => fridayReadyAt,
  sessions: {
    privateSessionId,
    groupSessionId,
    groupSenderSessionId,
  },
  memory: {
    parseCommand: parseMemoryCommand,
    handleCommand: (text, sessionId) => handleMemoryCommand(
      text,
      sessionId,
      {
        add: (...args) => memoryService.add(...args),
        list: (...args) => memoryService.list(...args),
        delete: (...args) => memoryService.delete(...args),
        clear: (...args) => memoryService.clear(...args),
      },
    ),
  },
  commands: commandRouter,
  video: {
    getUrls: getSocialVideoUrls,
    isDownloadRequest: isSocialVideoDownloadRequest,
    download: downloadSocialVideo,
    getFailureMessage: getVideoDownloadFailureMessage,
  },
  sticker: {
    isRequest: isImageStickerRequest,
    parseOptions: parseImageStickerOptions,
    create: createImageSticker,
    getFailureMessage: getImageStickerFailureMessage,
  },
  image: {
    isGenerationRequest: isImageGenerationRequest,
    generate: generateImage,
    isQuotaError: isImageGenerationQuotaError,
    getQuotaDiagnostic: (error) => {
      const diagnostic = getImageGenerationQuotaDiagnostic(error);
      return [
        diagnostic.model,
        diagnostic.details,
        diagnostic.retryText,
        diagnostic.freeTierLimitZero
          ? 'Free Tier limit model=0; menunggu saja mungkin tidak cukup.'
          : '',
        'Tindakan: cek project API key, kuota model, dan billing/plan di Google AI Studio.',
      ].filter(Boolean).join(' │ ');
    },
    getFailureMessage: getImageGenerationFailureMessage,
  },
  assistant: {
    ask: (input) => askFriday(input, databaseOperations, memoryService),
    getFailureMessage: getAiFailureMessage,
  },
  audio: {
    transcribe: transcribeVoiceNote,
    generate: generateVoiceNote,
    isQuotaError: isVoiceNoteQuotaError,
    getFailureMessage: getVoiceNoteFailureMessage,
  },
  history: {
    save: (...args) => databaseOperations.saveMessage(...args),
    saveConversationTurn: (...args) =>
      databaseOperations.saveConversationTurn(...args),
  },
  formatMessage: formatWhatsAppMessage,
  deliver: {
    sendVideo: (...args) => whatsappAdapters.deliver.sendVideo(...args),
    sendSticker: (...args) => whatsappAdapters.deliver.sendSticker(...args),
    sendImage: (...args) => whatsappAdapters.deliver.sendImage(...args),
    sendVoice: (...args) => whatsappAdapters.deliver.sendVoice(...args),
  },
  logger: {
    event: logEvent,
    stage: (stage, fields) => {
      terminalPresenter.stage(stage, {
        correlationId: fields.correlationId,
        outcome: fields.outcome,
        ...(fields.category ? { category: fields.category } : {}),
        ...(fields.identityStatus ? { identityStatus: fields.identityStatus } : {}),
        ...safeConversationLogMetadata(fields),
      });
    },
    error: (label, error) => {
      terminalPresenter.stage('application_error', {
        outcome: 'failed',
        category: classifyConversationError(error, label),
      });
    },
  },
});

function registerMessageHandler(clientInstance) {
  registerQueuedMessageHandler(clientInstance, {
    botName: BOT_NAME,
    canAccept: () => runtimeReadiness.canAccept(),
    isQueueableMessage,
    getDeduplicationKey: getMessageDeduplicationKey,
    deduplicator: incomingMessageDeduplicator,
    queue: incomingMessageQueue,
    normalize: (message) => whatsappAdapters.normalize(message),
    handle: (message, transport) => messageService.handle(message, transport),
    reply: (message) => whatsappAdapters.reply(message),
    logger: {
      incoming: (fields) => terminalPresenter.incoming(fields),
      stage: (stage, fields) => terminalPresenter.stage(stage, {
        correlationId: fields.correlationId,
        outcome: fields.outcome,
        ...(fields.category ? { category: fields.category } : {}),
        ...safeConversationLogMetadata(fields),
      }),
      log: () => {},
      error: () => {},
    },
  });
}

const lifecycleLogger = Object.freeze({
  log(message) {
    terminalPresenter.event('info', 'RUNTIME', String(message).replace(/[\u0000-\u001F\u007F]/g, ' ').slice(0, 240));
  },
  error(message) {
    terminalPresenter.event('error', 'RUNTIME ERROR', String(message).replace(/[\u0000-\u001F\u007F]/g, ' ').slice(0, 240));
  },
});

const application = createApplication({
  openDatabase: () => {
    databaseOperations = initializeDefaultDatabase();
    memoryService = createMemoryService({
      repository: createMemoryRepository(databaseOperations),
    });
    return databaseOperations;
  },
  createClient: async () => {
    client = new Client({
      authStrategy: new LocalAuth({
        clientId: 'friday',
        dataPath: './.wwebjs_auth',
      }),
      puppeteer: {
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
      },
    });
    return client;
  },
  configureClient: async (createdClient) => {
    whatsappAdapters = createWhatsAppAdapters({
      client: createdClient,
      MessageMedia,
      downloadMedia: downloadMediaWithRetry,
      readStickerData: readImageStickerData,
    });
    configureClientEvents(createdClient);
    registerMessageHandler(createdClient);
  },
  initializeClient: async (createdClient) => {
    printBanner();
    await logRuntimeDiagnostics();
    await initializeWithRetry({
      initialize: () => createdClient.initialize(),
      reset: () => createdClient.destroy(),
      shouldStop: () => !runtimeReadiness.canStart(),
      onRetry: ({ nextAttempt, attempts }) => terminalPresenter.status(
        'WHATSAPP NETWORK ERROR', 'yellow',
        `Koneksi ke WhatsApp Web terputus; mencoba lagi (${nextAttempt}/${attempts}).`,
      ),
    });
  },
  stopAccepting: () => {
    runtimeReadiness.stop();
  },
  drainMessages: () => incomingMessageQueue.drain(),
  logger: lifecycleLogger,
});

let signalHandlersRegistered = false;

export function startFriday() {
  if (!signalHandlersRegistered) {
    signalHandlersRegistered = true;
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.on(signal, () => {
        void application.shutdown(signal);
      });
    }
  }

  return application.start();
}
