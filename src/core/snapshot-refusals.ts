import type { GpuPart } from "../backends/types.ts";
import { PRODUCT } from "../brand.ts";

export function capacityReason(words: string): string {
  const reason = words.replace(/(?:^|\s)(?:Release|Use|Ask|Free|Lower|Raise|Widen|Change)\b[\s\S]*$/, "").trim();
  return reason ? /[.!?]$/.test(reason) ? reason : `${reason}.` : "There is no room now.";
}

function forkInstead(gpu: GpuPart): string {
  if (gpu === "none") return "";
  return gpu === "whole" ? "Fork it with gpu shared or none." : "Fork it with gpu none.";
}

function forkInsteadForAgent(gpu: GpuPart): string {
  if (gpu === "none") return "";
  return gpu === "whole" ? "A fork with gpu shared or none takes no whole card." : "A fork with gpu none takes no card.";
}

function forkRefusal(reason: string, instead: string): string {
  const sentence = reason.trim();
  return `Not forked: ${/[.!?]$/.test(sentence) ? sentence : `${sentence}.`} ${instead} ${PRODUCT} copied nothing.`;
}

export function forkRefusalWords(reason: string, gpu: GpuPart): string {
  return forkRefusal(reason, forkInstead(gpu));
}

export function forkRefusalWordsForAgent(reason: string, gpu: GpuPart): string {
  return forkRefusal(reason, forkInsteadForAgent(gpu));
}

export function forkCapacityWords(words: string, gpu: GpuPart): string {
  return forkRefusalWords(capacityReason(words), gpu);
}

export function forkCapacityWordsForAgent(words: string, gpu: GpuPart): string {
  return forkRefusalWordsForAgent(capacityReason(words), gpu);
}
