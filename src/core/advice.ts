export interface Advice {
  readonly name: string;
  readonly pattern: RegExp;
}

const CLAUSE = String.raw`(?:^\s*|[.!?:;]\s+|,\s+(?:or|then|and)\s+|\b(?:then|or|and|so)\s+)`;

function imperative(words: string): RegExp {
  return new RegExp(`${CLAUSE}(?:${words})`, "i");
}

export const ADVICE: readonly Advice[] = [
  { name: "try again", pattern: imperative(String.raw`try (?:it |this |that )?again|retry\b|try box_\w+ again|(?:call|run|resize|start|ask) (?:[\w"{}-]+ ){0,6}again\b`) },
  { name: "wait", pattern: imperative(String.raw`wait\b|check (?:its status|back|again) in\b|come back\b|try (?:it )?later\b`) },
  { name: "ask someone", pattern: /\b(?:ask|tell) (?:the user|the person|them|its owner|the owner)\b/i },
  { name: "replace the box", pattern: imperative(String.raw`release (?:it|a box|another|one of your|or stop|a [\w-]+ box)\b|(?:stop or )?release a box\b|acquire (?:a new|another)\b|make a new box\b`) },
  { name: "copy out first", pattern: /\bcopy out\b|\bwant to keep\b/i },
  { name: "when you are done", pattern: /\bwhen you (?:are done|need|want)\b|\bif you (?:do not|mean it|still need)\b|\bno longer need\b/i },
  { name: "change settings", pattern: imperative(String.raw`(?:raise|lower|widen|change|adjust|list|put|turn|set) [^.;:]*\b(?:settings|ssh-pool-machines)\b|to allow more\b`) },
  { name: "carry on", pattern: imperative(String.raw`carry on\b|end your turn\b|leave (?:the device |the box |it )?alone\b`) },
];

const SENTENCE_END = /(?<=[.!?])\s+(?=[A-Z"`(])/;
const TRAILING_JOIN = /(?:[\s,:;]|\b(?:so|or|and|then)\b)+$/i;

export function adviceIn(text: string): string[] {
  return ADVICE.filter((advice) => advice.pattern.test(text)).map((advice) => advice.name);
}

function firstAdvice(sentence: string): number | null {
  const starts = ADVICE.map((advice) => advice.pattern.exec(sentence)?.index).filter((index): index is number => index !== undefined);
  return starts.length ? Math.min(...starts) : null;
}

function factOf(sentence: string): string | null {
  const at = firstAdvice(sentence);
  if (at === null) return sentence;
  const before = sentence.slice(0, at).replace(TRAILING_JOIN, "");
  return /[A-Za-z]{2,}/.test(before) ? `${before}.` : null;
}

function lineFacts(line: string): string {
  if (!line.trim()) return line;
  const lead = line.match(/^\s*/)![0];
  return line
    .trim()
    .split(SENTENCE_END)
    .map(factOf)
    .filter((sentence): sentence is string => sentence !== null)
    .join(" ")
    .replace(/^/, lead);
}

export function factsOnly(text: string): string {
  return text
    .split("\n")
    .map((line) => ({ line, facts: lineFacts(line) }))
    .filter(({ line, facts }) => facts.trim() || !line.trim())
    .map(({ facts }) => facts)
    .join("\n");
}
