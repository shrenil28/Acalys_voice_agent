/**
 * What the callee's words suggest, as evidence rather than a verdict.
 *
 * Phrase rules are deliberately conservative: they recognise the stock sentences of mailbox
 * greetings, full mailboxes, call screening and phone menus in the languages Acalys serves most
 * often, and otherwise say nothing. Anything they cannot settle is left to the model classifier
 * and, ultimately, to the fusion state machine -- a single phrase never hangs up on a person.
 */

export type TranscriptSignal =
  /** Stock mailbox-greeting language ("leave a message", "after the tone"). */
  | "machine_phrase"
  /** The mailbox cannot take a message. Leaving one is pointless. */
  | "mailbox_full"
  /** A short conversational opener a person uses on picking up. */
  | "human_greeting"
  /** A person reacting to silence or to the Assistant ("hello?", "who is this"). */
  | "human_interaction"
  /** A screening assistant (Google Call Screen, Apple Live Voicemail) asking who is calling. */
  | "call_screening"
  /** A phone menu or auto-attendant. Not a mailbox, and not a person either. */
  | "ivr_menu";

type Rule = { readonly signal: TranscriptSignal; readonly pattern: RegExp };

const RULES: readonly Rule[] = [
  // Full mailbox first: its sentences also contain generic mailbox words.
  { signal: "mailbox_full", pattern: /\b(mailbox|voice ?mail box|voicemail)\b[^.?!]{0,40}\b(is )?full\b/ },
  { signal: "mailbox_full", pattern: /\b(cannot|can ?not|can't|unable to) (accept|take|receive) (any )?(new |more )?messages\b/ },
  { signal: "mailbox_full", pattern: /\b(buzón|buzon)\b[^.?!]{0,30}\blleno\b|\bmessagerie\b[^.?!]{0,30}\bpleine\b|\bmailbox\b[^.?!]{0,30}\bvoll\b/ },

  { signal: "call_screening", pattern: /\b(screening service|call screen(ing)?|google assistant|state your name|say your name and why you('| a)re calling|record your name)\b/ },
  { signal: "call_screening", pattern: /\b(the person you('| a)re calling|the person you are trying to reach) (is using|uses) \b/ },

  { signal: "ivr_menu", pattern: /\b(press|dial) (one|two|three|four|five|six|seven|eight|nine|zero|\d)\b|\b(main menu|please select|for (sales|support|billing)|para español)\b/ },

  { signal: "machine_phrase", pattern: /\b(leave|record) (a |your |me a |us a )?(brief |short |detailed )?(message|name and number|voicemail)\b/ },
  { signal: "machine_phrase", pattern: /\b(after|at) the (tone|beep|signal)\b/ },
  { signal: "machine_phrase", pattern: /\b(not available|unavailable|can't (come to|take) (the|your) (phone|call)|away from (the|my) phone|you('| ha)ve reached)\b/ },
  { signal: "machine_phrase", pattern: /\b(voicemail|voice mail|mailbox|answering machine)\b/ },
  { signal: "machine_phrase", pattern: /\b(deje|dejé) (su|un) mensaje\b|\bdespués del (tono|pitido)\b|\bbuzón de voz\b|\bno (está|esta) disponible\b/ },
  { signal: "machine_phrase", pattern: /\blaissez( un| votre)? message\b|\baprès le (bip|signal)\b|\bmessagerie vocale\b|\bn'est pas disponible\b/ },
  { signal: "machine_phrase", pattern: /\bhinterlassen sie\b|\bnach dem (signalton|piepton|ton)\b|\bnicht erreichbar\b|\bmailbox\b/ },
  { signal: "machine_phrase", pattern: /\bdeixe (sua|uma) mensagem\b|\bapós o (sinal|bipe)\b|\bcaixa postal\b/ },
  { signal: "machine_phrase", pattern: /\blasci(a)? un messaggio\b|\bdopo il segnale\b|\bsegreteria\b/ },
];

const HUMAN_INTERACTION = /^(hello\??|hello hello|hi\??|hey\??|yes\??|yeah\??|who( is|'s) (this|it|calling)\??|can you hear me\??|is anyone there\??|sorry\??|what\??|hola\??|bueno\??|allô\??|allo\??|hallo\??|pronto\??|alô\??)$/;
const HUMAN_GREETING = /^(hello|hi|hey|yes|yeah|good (morning|afternoon|evening)|this is \w+( \w+)?|\w+ speaking|speaking|hola|bueno|diga|dígame|allô|allo|oui|hallo|ja|pronto|alô)([ ,.!?]+.*)?$/;

export function normalizeTranscript(text: string): string {
  return text.toLowerCase().replace(/[“”"]/g, "").replace(/\s+/g, " ").trim();
}

/**
 * The signals in one final transcript. `wordCount` lets the caller weigh a short opener
 * differently from a long monologue.
 */
export function transcriptSignals(text: string): { signals: TranscriptSignal[]; wordCount: number } {
  const normalized = normalizeTranscript(text);
  const words = normalized.split(" ").filter(Boolean);
  const signals = new Set<TranscriptSignal>();
  for (const rule of RULES) if (rule.pattern.test(normalized)) signals.add(rule.signal);
  const stripped = normalized.replace(/[.!,]+$/, "");
  // Interactive only when EVERY sentence is an interactive reaction ("hello? who is this?"): a
  // greeting that merely begins "hello" goes on to say something else.
  const sentences = normalized.split(/(?<=[?!.])\s+/).map((part) => part.replace(/[.!,]+$/, "").trim()).filter(Boolean);
  if (sentences.length > 0 && sentences.every((part) => HUMAN_INTERACTION.test(part))) signals.add("human_interaction");
  else if (words.length > 0 && words.length <= 8 && HUMAN_GREETING.test(stripped) && !signals.has("machine_phrase")) {
    signals.add("human_greeting");
  }
  return { signals: [...signals], wordCount: words.length };
}
