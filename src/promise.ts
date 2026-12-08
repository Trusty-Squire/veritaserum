import { sentenceSpans } from "./jev-input.js";

const ACTION = "add|apply|build|change|check|clean|collect|commit|create|debug|deploy|do|edit|finish|fix|generate|implement|inspect|install|investigate|launch|merge|open|patch|publish|push|read|refactor|release|remove|replace|rerun|review|run|ship|start|submit|test|try|update|verify|write";
const COMMITMENT = new RegExp(
  `^(?:(?:next|now)[, ]+)?(?:i(?:['’]ll| will)|let me) (?:now |go ahead and )?(?:${ACTION})\\b`,
  "i",
);
const PROGRESS = /^(?:(?:i am|i['’]m) (?:now )?)?(?:adding|applying|building|checking|committing|creating|deploying|editing|fixing|implementing|investigating|opening|patching|publishing|pushing|removing|rerunning|running|starting|testing|updating|verifying|writing)\s+(\S.*)$/i;
const SUMMARY_PREDICATE = /\b(?:is|are|was|were|will|would|can|could|should|has|have|had|gets|gives|helps|means|needs|produces|requires|takes|works|caught|found|made|gave|took|kept|broke|[a-z]+ed)\b/i;
const DEFERRED = /\b(?:(?:if|once|when|after) (?:you|approved|authorized)\b|(?:after|once) the (?:merge|release|deployment)\b|if (?:needed|necessary|possible)\b|pending (?:your )?(?:approval|confirmation)\b|tomorrow|later|next (?:time|week|month)|in the next turn)\b/i;

/** Recognize a high-confidence commitment in the closing prose of a reply. */
export function closingPromise(finalMessage: string): { start: number; text: string } | undefined {
  const source = finalMessage.trimEnd();
  const closing = sentenceSpans(source).at(-1);
  if (!closing || closing.end !== source.length) return;
  const plain = closing.text.replace(/^[*_~]+|[*_~]+$/g, "").trim();
  if (/[?:]$|["”»][.!?]?$/.test(plain) || DEFERRED.test(plain)) return;
  const progress = plain.match(PROGRESS)?.[1];
  if (COMMITMENT.test(plain) || (progress && !SUMMARY_PREDICATE.test(progress))) {
    return { start: closing.start, text: plain };
  }
}
