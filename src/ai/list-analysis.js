/**
 * Deterministic counting for lists and URLs in text Friday actually received.
 * The result is passed to the model as facts so it does not estimate counts.
 */
const URL_PATTERN = /https?:\/\/[^\s<>()"'`]*/gi;
const NUMBERED_LINE = /^\s*(\d{1,3})\s*[.)](?!\d)\s*(.*)$/;
const CUT_OFF = /(?:…|\.{3})\s*$|\b(?:read more|baca selengkapnya)\b\s*$/i;
const COUNT_WORDS = /\b(?:berapa|jumlah(?:nya)?|total(?:nya)?|hitung(?:in|kan)?|how many|count)\b/i;
const LIST_WORDS = /\b(?:link|url|tautan|repo(?:sitory|sitori)?|list|daftar|entri|github|nama)(?:nya)?\b/i;

function isCompleteUrl(url) {
  if (/(?:…|\.{3})$/.test(url)) return false;
  return /^https?:\/\/[^\s/.]+(?:\.[^\s/.]+)+(?:[/?#]|$)/i.test(url) &&
    !/^https?:\/\/(?:www\.)?github\.com\/?$/i.test(url);
}

const extractUrls = (text) => (text.match(URL_PATTERN) || [])
  .map((url) => url.replace(/[,;:!?]+$|(?<!\.\.)\.$/, ''));

export function analyzeList(text) {
  const source = String(text || '').trim();
  const lines = source.split(/\r?\n/);
  const numbered = [];
  for (const line of lines) {
    const match = line.match(NUMBERED_LINE);
    if (match) numbered.push({ number: Number(match[1]), text: match[2] });
    else if (numbered.length && line.trim()) numbered.at(-1).text += `\n${line}`;
  }
  const allUrls = extractUrls(source);
  const isNumbered = numbered.length >= 2;
  const entries = isNumbered
    ? numbered.filter((entry) => entry.text.trim())
    : allUrls.map((url) => ({ text: url }));
  const urls = isNumbered ? entries.flatMap((entry) => extractUrls(entry.text)) : allUrls;
  const complete = urls.filter(isCompleteUrl);
  // Missing links only count as incomplete when the list is mostly a link list.
  const linkList = entries.filter((entry) => extractUrls(entry.text).length).length * 2 > entries.length;
  const incompleteEntries = entries.filter((entry) => {
    const found = extractUrls(entry.text);
    if (CUT_OFF.test(entry.text)) return true;
    return found.length ? !found.some(isCompleteUrl) : linkList;
  }).length;

  return {
    entries: entries.length,
    emptyEntries: isNumbered ? numbered.length - entries.length : 0,
    completeUrls: complete.length,
    uniqueUrls: new Set(complete.map((url) => url.replace(/\/+$/, '').toLowerCase())).size,
    incompleteEntries,
    truncated: CUT_OFF.test(source) ||
      (linkList && extractUrls(entries.at(-1)?.text || '').every((url) => !isCompleteUrl(url))),
    numberingGaps: isNumbered &&
      numbered.some((entry, index) => index > 0 && entry.number !== numbered[index - 1].number + 1),
  };
}

const hasList = (text) => {
  const result = analyzeList(text);
  return result.entries >= 2;
};

/** Returns '' unless the question asks to count a list found in received text. */
export function getListFactsInstruction(question, history = []) {
  const text = String(question || '');
  if (!COUNT_WORDS.test(text) || !LIST_WORDS.test(text)) return '';
  const source = hasList(text)
    ? text
    : [...history].reverse()
      .filter((message) => message?.role === 'user')
      .map((message) => (message.parts || []).map((part) => part?.text || '').join('\n'))
      .find(hasList);
  if (!source) {
    return 'DAFTAR: tidak ada daftar dalam teks yang kamu terima. Jangan menyebut angka; minta pengguna mengirim ulang daftarnya.';
  }
  const result = analyzeList(source);
  return [
    'HASIL HITUNG APLIKASI atas teks daftar yang benar-benar diterima (gunakan angka ini, jangan hitung ulang atau menebak):',
    `entri terlihat=${result.entries}; URL lengkap=${result.completeUrls}; URL lengkap unik=${result.uniqueUrls}; entri tidak lengkap=${result.incompleteEntries}; entri kosong=${result.emptyEntries}.`,
    result.truncated || result.incompleteEntries || result.numberingGaps
      ? 'Daftar tampak terpotong atau tidak utuh: katakan angka di atas hanya yang terlihat dan total keseluruhan belum bisa dipastikan.'
      : 'Angka ini hanya berlaku untuk teks yang diterima.',
    'URL tersebut hanya dibaca, tidak dibuka atau diperiksa.',
  ].join('\n');
}
