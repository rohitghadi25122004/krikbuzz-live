/** Browser speech, in and out. The recognition API has no types in lib.dom, so only what we use is described. */
interface RecognitionEvent { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }
interface Recognition {
  lang: string; interimResults: boolean; continuous: boolean; maxAlternatives: number;
  onresult: ((e: RecognitionEvent) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void; abort(): void; stop(): void;
}
type RecognitionCtor = new () => Recognition;

function recognitionCtor(): RecognitionCtor | null {
  const g = globalThis as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return g.SpeechRecognition ?? g.webkitSpeechRecognition ?? null;
}
export function canListen(): boolean { return recognitionCtor() !== null; }
export function canSpeak(): boolean { return 'speechSynthesis' in globalThis && 'SpeechSynthesisUtterance' in globalThis; }

/** Null means nothing worth telling the fan (they stopped it themselves). */
export function voiceErrorText(code: string): string | null {
  switch (code) {
    case 'aborted': return null;
    case 'not-allowed':
    case 'service-not-allowed': return 'The microphone is blocked for this site. Allow it in your browser settings, or type your question.';
    case 'no-speech': return 'We did not hear anything. Tap the microphone and try again.';
    case 'audio-capture': return 'No microphone was found. You can type your question instead.';
    case 'network': return 'Voice needs a connection right now. Try again, or type your question.';
    default: return 'Voice did not work that time. Try again, or type your question.';
  }
}

export interface ListenHandlers {
  onText(text: string): void;
  /** Called exactly once. `text` is empty if nothing was heard or it was cancelled. */
  onDone(text: string, error: string | null): void;
}
export interface Listener { /** Finish now and use what was heard. */ stop(): void; /** Drop it. */ cancel(): void }

export function listen(h: ListenHandlers): Listener | null {
  const Ctor = recognitionCtor();
  if (!Ctor) return null;
  const rec = new Ctor();
  rec.lang = 'en-IN'; rec.interimResults = true; rec.continuous = false; rec.maxAlternatives = 1;
  let heard = '';
  let error: string | null = null;
  let done = false;
  const finish = (text: string) => { if (!done) { done = true; h.onDone(text, error); } };
  rec.onresult = (e) => {
    if (done) return;
    heard = Array.from(e.results, (r) => r[0]?.transcript ?? '').join('').trim();
    h.onText(heard);
  };
  rec.onerror = (e) => { error = voiceErrorText(e.error); if (e.error !== 'no-speech') heard = ''; };
  rec.onend = () => finish(heard);
  try { rec.start(); } catch { error = voiceErrorText('unknown'); finish(''); }
  return { stop: () => rec.stop(), cancel: () => { finish(''); rec.abort(); } };
}

export function stopSpeaking(): void { if (canSpeak()) speechSynthesis.cancel(); }
export function speak(text: string): void {
  if (!canSpeak()) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'en-IN';
  speechSynthesis.speak(u);
}
/** iOS only lets a page speak later if it first spoke during a tap. */
export function unlockSpeech(): void {
  if (!canSpeak()) return;
  const u = new SpeechSynthesisUtterance(' ');
  u.volume = 0;
  speechSynthesis.speak(u);
}
