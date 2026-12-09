/**
 * Turns the final assistant answer into text that is safe to synthesize.
 * Only leading status narration is removed; the explanation itself is never
 * filtered, so words such as "tunggu" remain valid inside an answer.
 */
export const MAX_SPEECH_CHARACTERS = 4000;

const ACKNOWLEDGEMENT = /^(?:(?:siap+|oke+|ok|baik(?:lah)?|tentu(?:\s+saja)?)(?:\s+(?:kak|ya+|dong))?[\s,.!:;\p{Extended_Pictographic}]*)+/iu;
const NARRATION = /^(?:(?:mohon\s+)?(?:di)?tunggu(?:\s+sebentar)?(?:\s+ya+)?|sebentar(?:\s+ya+)?|(?:(?:aku|saya|friday)\s+)?(?:(?:akan|sedang|lagi|mau)\s+)?(?:(?:me)?(?:mproses|nyiapkan|nyiapin)|proses|siapkan|siapin|buat(?:kan)?|bikin(?:kan|in)?|kirim(?:kan|in)?|generate)\b[^.!?\n]{0,40}\b(?:permintaan(?:mu|nya)?|vn(?:-?nya)?|voice\s*note(?:-?nya)?|audio(?:-?nya)?|pesan\s+suara(?:-?nya)?|jawaban(?:mu|nya)?)\b[^.!?\n]{0,30}|(?:ini|berikut)(?:\s+(?:adalah|dia))?\s+(?:vn|voice\s*note|audio|pesan\s+suara)(?:-?nya)?\b[^.!?:\n]{0,30})[\s.!?:,\p{Extended_Pictographic}]*$/iu;

function stripLeadingNarration(text) {
  let rest = text.trim();
  for (;;) {
    const withoutAck = rest.replace(ACKNOWLEDGEMENT, '');
    const sentence = withoutAck.match(/^[^.!?:\n]*(?:[.!?:]+|\n|$)[\s\p{Extended_Pictographic}]*/u)?.[0] ?? '';
    if (sentence && NARRATION.test(sentence.trim())) {
      rest = withoutAck.slice(sentence.length).trim();
      continue;
    }
    // A bare acknowledgement is kept when real content follows it.
    return withoutAck.trim() ? rest : '';
  }
}

function normalizeForSpeech(text) {
  return text
    .replace(/```[^\n`]*\n?([\s\S]*?)```/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)\s]+\)/g, '$1')
    .replace(/https?:\/\/(?:www\.)?([^\s/)]+)[^\s)]*/g, 'tautan $1')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]*/gm, '')
    .replace(/^[ \t]*(?:[-+*•]|>)[ \t]+/gm, '')
    .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')
    .replace(/(?<![\p{L}\p{N}])[*_~]([^*_~\n]+)[*_~](?![\p{L}\p{N}])/gu, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Returns '' when the answer holds no substance worth speaking. */
export function toSpeechText(answer) {
  return normalizeForSpeech(stripLeadingNarration(String(answer ?? '')));
}
