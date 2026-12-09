const ANSI = Object.freeze({
  reset: '\x1b[0m', bold: '\x1b[1m', gray: '\x1b[90m', cyan: '\x1b[36m',
  blue: '\x1b[34m', green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', purple: '\x1b[35m',
});

function cleanPreview(value, maxLength) {
  const text = String(value || '')
    .replace(/[\u001B\u009B][[\]()#;?]*(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d\/#&.:=?%@~_]+)*)?\u0007|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g, '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function safeTimezone(timezone) {
  try {
    new Intl.DateTimeFormat('id-ID', { timeZone: timezone }).format();
    return timezone;
  } catch {
    return 'Asia/Jakarta';
  }
}

function localTime(now, timezone) {
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: timezone, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(now).replace(/\./g, ':');
}

function localDate(now, timezone) {
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: timezone, weekday: 'long', day: '2-digit', month: 'long', year: 'numeric',
  }).format(now).toLocaleUpperCase('id-ID');
}

const STAGE_LABELS = Object.freeze({
  video_download: 'unduh video',
  video_submission: 'kirim video',
  voice_media_download: 'unduh VN',
  voice_transcription: 'transkripsi VN',
  voice_generation: 'buat VN',
  voice_submission: 'kirim VN',
  image_media_download: 'unduh gambar',
  image_generation: 'buat gambar',
  image_submission: 'kirim gambar',
  sticker_processing: 'buat stiker',
  sticker_submission: 'kirim stiker',
  memory_command: 'perintah memori',
  command_router: 'perintah /',
  queue_processing: 'antrean',
});

const SILENT_STAGES = new Set([
  'message_processing_started', 'message_processing', 'identity_resolution',
  'conversation_context', 'message_routed', 'ai_provider_request',
  'ai_response_validation', 'queue_full_notice_submission',
]);

const TRACE_TTL_MS = 10 * 60 * 1000;

function seconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

function failureReason(fields) {
  if (fields.errorName === 'TimeoutError') return 'timeout, tidak menjawab';
  const labels = {
    429: 'kuota atau limit habis', 503: 'server sibuk', 500: 'server error',
    502: 'server error', 504: 'server error', 401: 'API key ditolak',
    403: 'akses ditolak', 404: 'model tidak ditemukan', 400: 'permintaan ditolak',
  };
  if (Number.isInteger(fields.httpStatus)) {
    return `HTTP ${fields.httpStatus}${labels[fields.httpStatus] ? ` (${labels[fields.httpStatus]})` : ''}`;
  }
  return fields.category || 'error';
}

/** Presents sanitized runtime events without becoming the observability source. */
export function createTerminalPresenter({
  mode = process.env.FRIDAY_LOG_MODE || 'human',
  stream = process.stdout,
  errorStream = process.stderr,
  now = () => new Date(),
  timezone = process.env.FRIDAY_TIMEZONE || 'Asia/Jakarta',
  previews = process.env.FRIDAY_MESSAGE_PREVIEWS === 'true',
  color = stream.isTTY && !process.env.NO_COLOR,
} = {}) {
  const safeMode = ['human', 'json', 'quiet'].includes(mode) ? mode : 'human';
  const activeTimezone = safeTimezone(timezone);
  const useColor = Boolean(color) && stream.isTTY !== false && !process.env.NO_COLOR && safeMode === 'human';
  const paint = (value, tone) => useColor ? `${ANSI[tone] || ''}${value}${ANSI.reset}` : value;
  const write = (line, { error = false } = {}) => {
    try { (error ? errorStream : stream).write(`${line}\n`); } catch { /* diagnostics must not break processing */ }
  };
  const timestamp = () => paint(`[${localTime(now(), activeTimezone)}]`, 'gray');
  const json = (event) => write(JSON.stringify(event));
  const traces = new Map();
  let lastAccepted = null;

  const tagOf = (correlationId) => (typeof correlationId === 'string' && correlationId
    ? `#${correlationId.replace(/[^A-Za-z0-9]/g, '').slice(0, 4)}`
    : '#----');

  function startTrace(correlationId) {
    const current = now().getTime();
    for (const [id, trace] of traces) {
      if (current - trace.startedAt > TRACE_TTL_MS) traces.delete(id);
    }
    traces.set(correlationId, { startedAt: current, model: null, inputTokens: null, outputTokens: null });
    lastAccepted = correlationId;
  }

  function line(correlationId, icon, tone, text, detail = '') {
    write(`${timestamp()} ${paint('│', 'gray')} ${paint(tagOf(correlationId), 'gray')} ${paint(icon, tone)} ${text}${detail ? ` ${paint(detail, 'gray')}` : ''}`,
      { error: tone === 'red' });
  }

  function closeTrace(correlationId, ok = true) {
    const trace = traces.get(correlationId);
    traces.delete(correlationId);
    if (!trace) return;
    const parts = [
      `selesai ${seconds(now().getTime() - trace.startedAt)}`,
      trace.model ? `model ${trace.model}` : '',
      Number.isFinite(trace.inputTokens) ? `token ${trace.inputTokens}→${trace.outputTokens ?? '?'}` : '',
    ].filter(Boolean).join(' · ');
    write(`${timestamp()} ${paint('└', ok ? 'green' : 'red')} ${paint(tagOf(correlationId), 'gray')} ${paint(parts, ok ? 'green' : 'red')}`);
  }

  function describe(stageName, fields, trace) {
    const model = fields.modelId || trace?.model || 'model';
    const ms = Number.isFinite(fields.durationMs) ? seconds(fields.durationMs) : '';
    switch (stageName) {
      case 'ai_provider_attempt':
        if (fields.outcome === 'started') {
          return ['›', 'purple', `menghubungi ${model}`, fields.attempt > 1 ? `percobaan ke-${fields.attempt}` : ''];
        }
        if (fields.outcome === 'completed') return ['✔', 'green', `${model} menjawab`, ms];
        return ['✖', 'yellow', `${model} gagal`, [ms, failureReason(fields)].filter(Boolean).join(' · ')];
      case 'ai_retry_scheduled':
        return ['↻', 'yellow', `mengulang ${model}`, ''];
      case 'ai_model_fallback':
        return ['⇄', 'yellow', `beralih ke ${fields.nextModelId || 'model cadangan'}`, ''];
      case 'ai_provider_response':
        return ['∑', 'purple', 'token',
          [
            Number.isFinite(fields.inputTokens) ? `input=${fields.inputTokens}` : '',
            Number.isFinite(fields.outputTokens) ? `output=${fields.outputTokens}` : '',
            Number.isFinite(fields.totalTokens) ? `total=${fields.totalTokens}` : '',
          ].filter(Boolean).join(' · ')];
      case 'ai_request':
        return fields.outcome === 'failed' ? ['✖', 'red', 'AI gagal menjawab', failureReason(fields)] : null;
      case 'reply_submission':
        if (fields.outcome === 'submitted') return ['✔', 'green', 'balasan terkirim', ''];
        if (fields.outcome === 'uncertain') {
          return ['~', 'yellow', 'pengiriman tidak terkonfirmasi', 'WhatsApp Web tidak memberi bukti kirim; tidak dikirim ulang'];
        }
        return fields.outcome === 'failed' ? ['✖', 'red', 'balasan gagal dikirim', failureReason(fields)] : null;
      case 'history_persistence':
        return fields.outcome === 'succeeded'
          ? ['✔', 'green', 'riwayat tersimpan', '']
          : ['✖', 'red', 'riwayat gagal disimpan', failureReason(fields)];
      case 'inbound_history_persistence':
        return fields.outcome === 'succeeded'
          ? ['✔', 'green', 'pesan pengguna tersimpan', '']
          : ['✖', 'red', 'pesan pengguna gagal disimpan', failureReason(fields)];
      case 'application_error':
        return ['✖', 'red', 'error', failureReason(fields)];
      default: {
        if (SILENT_STAGES.has(stageName) || fields.outcome === 'started') return null;
        const label = STAGE_LABELS[stageName] || stageName;
        if (fields.outcome === 'failed') return ['✖', 'red', `${label} gagal`, failureReason(fields)];
        if (fields.outcome === 'uncertain') return ['~', 'yellow', `${label} tidak terkonfirmasi`, ''];
        return ['✔', 'green', label, ms];
      }
    }
  }

  function stage(stageName, fields = {}) {
    const event = { timestamp: now().toISOString(), component: 'conversation', stage: stageName, ...fields };
    const critical = fields.outcome === 'failed' || fields.outcome === 'uncertain';
    if (safeMode === 'quiet' && !critical) return;
    if (safeMode === 'json') return json(event);

    const id = fields.correlationId;
    if (stageName === 'message_received') {
      if (fields.outcome === 'accepted') {
        if (id) startTrace(id);
        return;
      }
      return write(`${timestamp()} ${paint('✖', 'yellow')} pesan diabaikan ${paint(`· ${fields.rejectReason || fields.category || 'ditolak'}`, 'gray')}`);
    }

    const trace = traces.get(id);
    if (trace) {
      if (fields.modelId) trace.model = fields.modelId;
      if (stageName === 'ai_provider_response') {
        trace.inputTokens = fields.inputTokens;
        trace.outputTokens = fields.outputTokens;
      }
    }

    const described = describe(stageName, fields, trace);
    if (described) {
      const [icon, tone, text, detail] = described;
      line(id, icon, tone, text, detail);
    }

    const finished = stageName === 'history_persistence' ||
      (stageName === 'application_error' && fields.outcome === 'failed');
    if (finished) closeTrace(id, fields.outcome !== 'failed');
  }

  return Object.freeze({
    startup({ name = 'FRIDAY AI', version = 'unknown', model = 'unknown', models, nodeVersion = process.version } = {}) {
      if (safeMode === 'quiet') return;
      if (safeMode === 'json') {
        return json({
          timestamp: now().toISOString(),
          component: 'runtime',
          event: 'startup',
          name,
          version,
          model,
          nodeVersion,
          status: 'starting',
        });
      }
      const date = localDate(now(), activeTimezone);
      const chain = Array.isArray(models) && models.length > 1 ? models.join(' → ') : model;
      write(paint('╭──────────────────────────────────────────────────╮', 'cyan'));
      write(`${paint('│', 'cyan')}  ${paint(name, 'bold')} ${paint(`v${version}`, 'gray')}`);
      write(`${paint('│', 'cyan')}  ${paint(date, 'gray')}`);
      write(`${paint('│', 'cyan')}  Node ${nodeVersion}`);
      write(`${paint('│', 'cyan')}  Model  ${chain}`);
      write(`${paint('│', 'cyan')}  ${paint('Membaca log:', 'gray')} ${paint('┌', 'gray')} pesan masuk  ${paint('│ #id', 'gray')} langkah  ${paint('└', 'gray')} selesai`);
      write(`${paint('│', 'cyan')}  ${paint('✔ berhasil  ⇄ model cadangan  ↻ ulang  ~ tak terkonfirmasi  ✖ gagal', 'gray')}`);
      write(paint('╰──────────────────────────────────────────────────╯', 'cyan'));
    },
    status(label, tone = 'cyan', detail = '') {
      if (safeMode === 'quiet' && tone !== 'red') return;
      if (safeMode === 'json') return json({ timestamp: now().toISOString(), component: 'runtime', status: label, detail });
      write(`${timestamp()} ${paint('◆', tone)} ${paint(label, tone)}${detail ? ` ${paint(`— ${detail}`, 'gray')}` : ''}`);
    },
    incoming({ conversationType, messageType = 'chat', preview } = {}) {
      if (safeMode === 'quiet') return;
      if (safeMode === 'json') return json({ timestamp: now().toISOString(), component: 'conversation', event: 'incoming', conversationType, messageType, hasPreview: Boolean(preview) });
      const category = conversationType === 'group' ? 'GROUP MESSAGE' : 'PRIVATE MESSAGE';
      write(`${timestamp()} ${paint('┌', 'cyan')} ${paint(tagOf(lastAccepted), 'gray')} ${paint(category, 'cyan')} ${paint(`· ${messageType}`, 'gray')}`);
      if (previews && preview) write(`${paint('           │', 'gray')}         ${cleanPreview(preview, 160)}`);
    },
    stage,
    event(type, title, detail = '') {
      const tone = ({ success: 'green', warn: 'yellow', error: 'red', ai: 'purple', voice: 'blue' })[type] || 'cyan';
      if (safeMode === 'quiet' && type !== 'error') return;
      if (safeMode === 'json') return json({ timestamp: now().toISOString(), component: 'runtime', type, title, detail });
      // Delivery results already appear in the per-message trace.
      if (detail === 'WhatsApp') return;
      const icon = ({ success: '✔', warn: '⚠', error: '✖' })[type] || '●';
      write(`${timestamp()} ${paint(icon, tone)} ${paint(title, tone)}${detail ? ` ${paint(`— ${detail}`, 'gray')}` : ''}`, { error: type === 'error' });
    },
  });
}
