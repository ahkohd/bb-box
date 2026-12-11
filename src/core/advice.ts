export interface Advice {
  readonly name: string;
  readonly pattern: RegExp;
}

interface AdviceWords {
  readonly name: string;
  readonly words: string;
  readonly opensClause: boolean;
}

const CLAUSE = String.raw`(?:^\s*|[.!?:;,]\s+|\b(?:then|or|and|so)\s+)`;

const ADVICE_WORDS: readonly AdviceWords[] = [
  { name: "try again", opensClause: true, words: String.raw`(?:please )?try (?:it |this |that )?(?:again|once more)\b|retry\b(?! (?:count|limit|attempts?)\b)|try box_\w+ again|(?:call|run|resize|start|ask|observe) (?:[\w"{}-]+ ){0,6}again\b` },
  { name: "wait", opensClause: true, words: String.raw`wait\b(?!,)|check (?:its status|back|again) in\b|come back\b|try (?:it )?later\b` },
  { name: "ask someone", opensClause: false, words: String.raw`\b(?:ask|tell|check with) (?:the user|the person|a person|them|its owner|the owner)\b(?!')` },
  { name: "replace the box", opensClause: true, words: String.raw`release (?:it|one(?! of)|boxes|a box|the box|another|one of (?:them|your|the)|or stop|a [\w-]+ box)\b|(?:stop or )?release a box\b|acquire (?:a new|another)\b|make a new box\b` },
  { name: "copy out first", opensClause: false, words: String.raw`\bcopy (?:it |them )?out\b|\bwant to keep first\b|\b(?:copy|save|push) (?:anything|what) you want to keep\b` },
  { name: "when you are done", opensClause: false, words: String.raw`\bwhen you (?:are done|need|want)\b|\bif you (?:do not|mean it|still need)\b|\bno longer need\b` },
  { name: "change settings", opensClause: true, words: String.raw`(?:raise|lower|widen|change|adjust|list|put|turn|set) [^.;:]*\b(?:settings|ssh-pool-machines)\b|to allow more\b` },
  { name: "carry on", opensClause: true, words: String.raw`carry on\b|end your turn\b|leave (?:the device |the box |it )?alone\b` },
  { name: "do it first", opensClause: true, words: String.raw`(?:start|stop|release|delete|tar|call|copy) (?:[\w"-]+ ){1,4}?first\b` },
  { name: "do not", opensClause: true, words: String.raw`do not\b` },
  { name: "use another instead", opensClause: true, words: String.raw`(?:use|send|run|call) [^.;:,]{1,40}? instead\b` },
];

export const ADVICE: readonly Advice[] = ADVICE_WORDS.map(({ name, words, opensClause }) => ({ name, pattern: new RegExp(opensClause ? `${CLAUSE}(?:${words})` : words, "i") }));

const OPENS_WITH_ADVICE: readonly RegExp[] = ADVICE_WORDS.map(({ words, opensClause }) => new RegExp(opensClause ? `^(?:${words})` : `^[^.;:,]*?(?:${words})`, "i"));

const NEXT_STEP_VERBS = "ask|acquire|adjust|call|carry|change|check|come|copy|delete|end|free|install|keep|leave|list|lower|make|pick|push|put|raise|release|restore|resize|retry|run|set|start|stop|tell|try|turn|use|wait|widen";
const ALTERNATIVE = new RegExp(String.raw`,\s+(?:(?:or|and|then|so)\s+)?|;\s+|\s+(?:or|and|then)\s+(?=(?:${NEXT_STEP_VERBS})\b)`, "gi");
const CLAUSE_START = new RegExp(String.raw`:\s+|${ALTERNATIVE.source}`, "gi");
const POINTER = /^(?:ask for\b|acquire (?:a |an )?[\w-]+ box\b|keep (?:the|it)\b|leave [\w"]+ out\b|(?:box|computer)_\w+|bb box\b)/i;
const ABBREVIATION = /\b(?:e\.g|i\.e|etc|vs)\.$/i;
const SENTENCE_END = /(?<=[.!?])\s+(?=\S)/;
const TRAILING_JOIN = /(?:[\s,:;]|\b(?:so|or|and|then)\b)+$/i;
const LEADING_JOIN = /^(?:[\s,:;]|\b(?:so|or|and|then)\b)+/i;
const NOTHING_LEFT = "Refused.";

export function adviceIn(text: string): string[] {
  return ADVICE.filter((advice) => advice.pattern.test(text)).map((advice) => advice.name);
}

function clauseStarts(sentence: string): number[] {
  return [0, ...[...sentence.matchAll(CLAUSE_START)].map((match) => match.index + match[0].length)];
}

function opensWithAdvice(text: string): boolean {
  return OPENS_WITH_ADVICE.some((pattern) => pattern.test(text));
}

function adviceStart(sentence: string): number | null {
  const opening = clauseStarts(sentence).find((start) => opensWithAdvice(sentence.slice(start)));
  const within = ADVICE.map((advice) => advice.pattern.exec(sentence)?.index).filter((index): index is number => index !== undefined);
  const starts = [...(opening === undefined ? [] : [opening]), ...within];
  return starts.length ? Math.min(...starts) : null;
}

function capitalised(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function withStop(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function pointersAfter(advice: string): string[] {
  return advice
    .replace(LEADING_JOIN, "")
    .replace(/[.!?]$/, "")
    .split(ALTERNATIVE)
    .slice(1)
    .map((alternative) => alternative.trim())
    .filter((alternative) => POINTER.test(alternative) && !opensWithAdvice(alternative) && !adviceIn(alternative).length);
}

function factsOf(sentence: string): string[] {
  const at = adviceStart(sentence);
  if (at === null) return [sentence];
  const before = sentence.slice(0, at).replace(TRAILING_JOIN, "");
  const pointers = pointersAfter(sentence.slice(at));
  return [
    ...(/[A-Za-z]{2,}/.test(before) ? [withStop(before)] : []),
    ...(pointers.length ? [withStop(capitalised(pointers.join(", or ")))] : []),
  ];
}

function sentencesOf(line: string): string[] {
  return line.split(SENTENCE_END).reduce<string[]>((sentences, piece) => {
    const last = sentences.at(-1);
    if (last !== undefined && ABBREVIATION.test(last)) sentences[sentences.length - 1] = `${last} ${piece}`;
    else sentences.push(piece);
    return sentences;
  }, []);
}

function lineFacts(line: string): string {
  if (!line.trim()) return line;
  const lead = line.match(/^\s*/)![0];
  return `${lead}${sentencesOf(line.trim()).flatMap(factsOf).join(" ")}`;
}

export function factsOnly(text: string, nothingLeft = NOTHING_LEFT): string {
  const facts = text
    .split("\n")
    .map((line) => ({ line, facts: lineFacts(line) }))
    .filter(({ line, facts }) => facts.trim() || !line.trim())
    .map(({ facts }) => facts)
    .join("\n");
  return facts.trim() || !text.trim() ? facts : nothingLeft;
}
