import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';

function newestMtime(directory) {
  try {
    return readdirSync(directory).reduce(
      (latest, name) => Math.max(latest, statSync(join(directory, name)).mtimeMs),
      0,
    );
  } catch {
    return 0;
  }
}

export function inspectSession({ dataPath, clientId }) {
  const directory = join(resolve(dataPath), `session-${clientId}`);
  const exists = existsSync(directory);
  const lastUsedMs = Math.max(
    newestMtime(join(directory, 'Default', 'IndexedDB')),
    newestMtime(join(directory, 'Default', 'Local Storage', 'leveldb')),
  );
  return {
    directory,
    exists,
    hasLoginData: lastUsedMs > 0,
    lastUsed: lastUsedMs > 0 ? new Date(lastUsedMs) : null,
  };
}

/** Moves the session aside instead of deleting it, so it can be restored by hand. */
export function archiveSession({ dataPath, clientId }, { now = () => new Date() } = {}) {
  const { directory } = inspectSession({ dataPath, clientId });
  const archiveDirectory = join(resolve(dataPath), 'archive');
  mkdirSync(archiveDirectory, { recursive: true });
  const stamp = now().toISOString().replace(/[:.]/g, '-');
  const target = join(archiveDirectory, `session-${clientId}-${stamp}`);
  renameSync(directory, target);
  return target;
}

async function askWithReadline(question, { input, output }) {
  const rl = createInterface({ input, output });
  const controller = new AbortController();
  rl.on('SIGINT', () => controller.abort());
  try {
    return await rl.question(question, { signal: controller.signal });
  } catch (error) {
    if (error?.name === 'AbortError') return null;
    throw error;
  } finally {
    rl.close();
  }
}

function formatLastUsed(date, timeZone) {
  if (!date) return 'belum diketahui';
  try {
    return new Intl.DateTimeFormat('id-ID', {
      timeZone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(date).replace('.', ':');
  } catch {
    return date.toISOString();
  }
}

/**
 * Decides which WhatsApp account to use before the browser starts.
 * Returns { action: 'resume' | 'fresh' | 'new' | 'cancel' }.
 */
export async function chooseWhatsAppSession({
  dataPath,
  clientId,
  env = process.env,
  isInteractive = false,
  input = process.stdin,
  output = process.stdout,
  timeZone = env.FRIDAY_TIMEZONE || 'Asia/Jakarta',
  ask = (question) => askWithReadline(question, { input, output }),
  inspect = inspectSession,
  archive = archiveSession,
} = {}) {
  const target = { dataPath, clientId };
  const session = inspect(target);
  if (!session.exists || !session.hasLoginData) return { action: 'fresh', session };

  const preference = String(env.FRIDAY_WA_SESSION || 'ask').toLowerCase();
  if (preference === 'resume' || (preference !== 'new' && !isInteractive)) {
    return { action: 'resume', session };
  }
  if (preference === 'new') {
    return { action: 'new', session, archivedTo: archive(target) };
  }

  output.write([
    '',
    `  WhatsApp tersimpan · terakhir dipakai ${formatLastUsed(session.lastUsed, timeZone)}`,
    '  [1] Lanjut pakai WhatsApp ini  (Enter)',
    '  [2] Pakai WhatsApp baru        (sesi lama diarsipkan, lalu scan QR)',
    '  [3] Keluar',
    '',
  ].join('\n'));

  for (let attempt = 0; attempt < 5; attempt++) {
    const answer = await ask('  Pilih [1/2/3]: ');
    if (answer === null || answer === undefined) return { action: 'cancel', session };
    const choice = String(answer).trim().toLowerCase();

    if (choice === '' || choice === '1') return { action: 'resume', session };
    if (choice === '3' || choice === 'q') return { action: 'cancel', session };
    if (choice === '2') {
      const confirmation = await ask('  Sesi lama dipindah ke .wwebjs_auth/archive. Lanjut? [y/N]: ');
      if (/^(?:y|ya)$/i.test(String(confirmation ?? '').trim())) {
        return { action: 'new', session, archivedTo: archive(target) };
      }
      continue;
    }
    output.write('  Pilihan tidak dikenal.\n');
  }
  return { action: 'resume', session };
}
