export interface Advice {
  readonly name: string;
  readonly pattern: RegExp;
}

interface AdviceWords {
  readonly name: string;
  readonly words: string;
  readonly opensClause: boolean;
}

const CLAUSE = String.raw`(?:^\s*|[.!?:;,]\s+|\{\}\s+|\b(?:then|or|and|so)\s+)`;

const ADVICE_WORDS: readonly AdviceWords[] = [
  { name: "try again", opensClause: true, words: String.raw`(?:please )?try (?:it |this |that )?(?:again|once more)\b|retry\b(?! (?:count|limit|attempts?)\b)|try box_\w+ again|(?:call|run|resize|restore|start|ask|observe|type) (?!tries\b)(?:[\w"{}-]+ ){0,6}again\b` },
  { name: "wait", opensClause: true, words: String.raw`wait\b(?!,)|check (?:its status|back|again) in\b|come back\b|try (?:it )?later\b` },
  { name: "ask someone", opensClause: false, words: String.raw`\b(?:ask|tell|check with) (?:the user|the person|a person|them|its owner|the owner|(?:the|its|a) (?:[\w']+ )?operator)\b(?!')` },
  { name: "replace the box", opensClause: true, words: String.raw`release (?:it|one(?! of)|boxes|a box|the box|another|one of (?:them|your|the)|or stop|a [\w-]+ box)\b|(?:stop or )?release a box\b|acquire (?:a new|another)\b|make a new box\b` },
  { name: "copy out first", opensClause: false, words: String.raw`\bcopy (?:it |them )?out\b|\bwant to keep first\b|\b(?:copy|save|push) (?:anything|what) you want to keep\b` },
  { name: "when you are done", opensClause: false, words: String.raw`\b(?:when|as soon as) you (?:are done|need|want)\b|\bif you (?:do not|mean it|still need)\b|\bno longer need\b` },
  { name: "change settings", opensClause: true, words: String.raw`(?:raise|lower|widen|change|adjust|list|put|turn|set) [^.;:]*\b(?:settings|ssh-pool-machines)\b|to allow more\b` },
  { name: "carry on", opensClause: true, words: String.raw`carry on\b|end your turn\b|leave (?:the device |the box |it )?alone\b` },
  { name: "do it first", opensClause: true, words: String.raw`(?:start|stop|release|delete|tar|call|copy|save|free|click) (?:[\w"\x60:-]+ ){1,4}?first\b|\x60[^\x60]+\x60 first\b(?=,|\s+then\b)` },
  { name: "do not", opensClause: true, words: String.raw`do (?:not\b(?! have\b)|what\b)` },
  { name: "restart it", opensClause: true, words: String.raw`stop and start\b` },
  { name: "do it this way", opensClause: true, words: String.raw`prefer\b(?!-)|redirect\b(?! loops?\b)|take (?:a new|one|another)\b|check (?:the|that)\b|choose\b|use \x60?\w+\x60? (?:when|to)\b|use your\b|(?:read|open) [^.;:,]{1,40}? with \x60?(?:box|computer)_\w+\b` },
  { name: "ask for it", opensClause: true, words: String.raw`ask (?:for|with)\b|acquire (?:a |an )?[\w-]+ box\b|leave (?:[\w"]+ out\b|out (?:both )?\x60)|keep (?:the|it|its)\b|(?:give|fork) (?:it|\x60[^\x60]+\x60) with\b|set (?:it )?(?:true|false)\b` },
  { name: "use another instead", opensClause: true, words: String.raw`(?:use|send|run|call) [^.;:,]{1,40}? instead\b` },
];

export const ADVICE: readonly Advice[] = ADVICE_WORDS.map(({ name, words, opensClause }) => ({ name, pattern: new RegExp(opensClause ? `${CLAUSE}(?:${words})` : words, "i") }));

const OPENS_WITH_ADVICE: readonly RegExp[] = ADVICE_WORDS.map(({ words, opensClause }) => new RegExp(opensClause ? `^(?:${words})` : `^[^.;:,]*?(?:${words})`, "i"));

const NEXT_STEP_VERBS = "ask|acquire|adjust|call|carry|change|check|come|copy|delete|end|free|install|keep|leave|list|lower|make|pick|push|put|raise|release|restore|resize|retry|run|set|start|stop|tell|try|turn|use|wait|widen";
const ALTERNATIVE = new RegExp(String.raw`,\s+(?:(?:or|and|then|so)\s+)?|;\s+|\s+(?:or|and|then)\s+(?=(?:${NEXT_STEP_VERBS})\b)`, "gi");
const CLAUSE_START = new RegExp(String.raw`:\s+|${ALTERNATIVE.source}`, "gi");
const ABBREVIATION = /\b(?:e\.g|i\.e|etc|vs)\.$/i;
const SENTENCE_END = /(?<=[.!?])\s+(?=\S)/;
const TRAILING_JOIN = /(?:[\s,:;]|\b(?:so|or|and|then)\b)+$/i;
const LEADING_JOIN = /^(?:[\s,:;]|\b(?:so|or|and|then)\b)+/i;
const NOTHING_LEFT = "Refused.";
const OPENING_CLAUSE = /(?:^|[:;]\s*)(?:to|if|when|once|unless)\b[^,;:.]*$/i;
const ALTERNATIVE_WITH_JOIN = new RegExp(`(${ALTERNATIVE.source})`, "gi");
const JOIN_WORD = /\b(?:or|and|then)\b/i;
const NAMED_POINTER = /^(?:(?:box|computer)_\w+|bb box\b)/;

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

function sentenceStart(text: string): string {
  return NAMED_POINTER.test(text) ? text : text.charAt(0).toUpperCase() + text.slice(1);
}

function withStop(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

interface KeptPointer {
  readonly join: string;
  readonly pointer: string;
}

function joined(kept: readonly KeptPointer[]): string {
  return kept
    .map(({ join, pointer }, at) => {
      if (at === 0) return pointer;
      if (JOIN_WORD.test(join)) return `${join}${pointer}`;
      return `${at === kept.length - 1 ? ", or " : ", "}${pointer}`;
    })
    .join("");
}

function pointersAfter(advice: string): string {
  const parts = advice.replace(LEADING_JOIN, "").replace(/[.!?]$/, "").split(ALTERNATIVE_WITH_JOIN);
  const kept: KeptPointer[] = [];
  for (let at = 2; at < parts.length; at += 2) {
    const pointer = parts[at]!.trim();
    if (NAMED_POINTER.test(pointer) && !opensWithAdvice(pointer) && !adviceIn(pointer).length) kept.push({ join: parts[at - 1]!, pointer });
  }
  return joined(kept);
}

function withoutOpeningClause(before: string): string {
  return before.replace(TRAILING_JOIN, "").replace(OPENING_CLAUSE, "").replace(TRAILING_JOIN, "");
}

function factsOf(sentence: string): string[] {
  const at = adviceStart(sentence);
  if (at === null) return [sentence];
  const before = withoutOpeningClause(sentence.slice(0, at));
  const pointers = pointersAfter(sentence.slice(at));
  return [
    ...(/[A-Za-z]{2,}/.test(before) ? [withStop(before)] : []),
    ...(pointers ? [withStop(sentenceStart(pointers))] : []),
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
