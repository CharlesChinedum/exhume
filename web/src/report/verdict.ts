import type { SeanceReport } from "../../../engine/src/seance/types.ts";

export type VerdictTone = "good" | "bad" | "neutral";
export type VerdictSegment = { text: string } | { code: string };
export type VerdictLine = VerdictSegment[];

/** The plain entry fields the verdict needs. Pass plain data only (the panel is a client component). */
export interface VerdictEntry {
  name: string;
  causeOfDeath: string;
  plantedBugDemonstration: boolean;
}

export interface Verdict {
  tone: VerdictTone;
  headline: string;
  detail: VerdictLine[];
}

// Fixed locale so the server and the client render the same text.
const NUMBER = new Intl.NumberFormat("en-US");
const n = (v: number): string => NUMBER.format(v);

const t = (text: string): VerdictSegment => ({ text });
const c = (code: string): VerdictSegment => ({ code });

type PortBug = SeanceReport["portBugs"][number];
type Phrase = { text: string } | { code: string };

const toBig = (v: unknown): bigint | undefined => {
  try {
    return typeof v === "string" && v !== "" ? BigInt(v) : undefined;
  } catch {
    return undefined;
  }
};

/** True only when legacy and port values for this state field are both readable and the port's is higher. */
function portIsHigher(bug: PortBug, field: string): boolean {
  const key = field.slice("state.".length);
  const legacy = toBig(bug.legacy?.stateFields?.[key]);
  const port = toBig(bug.port?.stateFields?.[key]);
  return legacy !== undefined && port !== undefined && port > legacy;
}

/** Plain-words phrases for the differing fields, de-duplicated, in first-seen order. */
function fieldPhrases(bug: PortBug): Phrase[] {
  const fields = bug.differingFields;
  if (!Array.isArray(fields)) return [];
  const out: Phrase[] = [];
  const seen = new Set<string>();
  const add = (p: Phrase): void => {
    const k = "code" in p ? `code:${p.code}` : p.text;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(p);
    }
  };
  const allowances = fields.filter((f) => f.startsWith("state.allowance("));
  for (const f of fields) {
    if (f.startsWith("state.allowance(")) {
      add(t(allowances.some((a) => portIsHigher(bug, a)) ? "the allowance is not reduced" : "the allowance differs"));
    } else if (f.startsWith("state.balance(")) add(t("a balance differs"));
    else if (f === "state.totalSupply") add(t("the total supply differs"));
    else if (f === "state.owner") add(t("the owner differs"));
    else if (f === "state.paused") add(t("the paused flag differs"));
    else add(c(f));
  }
  return out;
}

function describeDifference(phrases: Phrase[], count: number): VerdictSegment[] {
  if (phrases.length === 0) return [t(` behaves differently from the original, in ${n(count)} calls.`)];
  const segs: VerdictSegment[] = [t(" behaves differently from the original: ")];
  phrases.forEach((p, i) => {
    if (i > 0) segs.push(t(", "));
    segs.push(p);
  });
  segs.push(t(`, in ${n(count)} calls.`));
  return segs;
}

/** Joins segments into one string, wrapping code segments in backticks. For tests. */
export function verdictLineText(line: VerdictLine): string {
  return line.map((s) => ("code" in s ? `\`${s.code}\`` : s.text)).join("");
}

/**
 * Builds the verdict from report fields only.
 * Fallbacks (never throws): a non-zero count with an empty findings list drops the function name
 * from the sentence; a port bug without `differingFields` (or with an empty list) drops the
 * field phrases. Known `state.*` keys are worded in plain language; unknown keys stay as code.
 */
export function verdictFor(report: SeanceReport, entry?: VerdictEntry): Verdict {
  const portBugCount = report.counts["port-bug"];
  const exorcisedCount = report.counts.exorcised;
  const bug = report.portBugs[0];
  const exorcism = report.exorcisms[0];

  if (portBugCount > 0) {
    const phrases = bug === undefined ? [] : fieldPhrases(bug);
    const first: VerdictLine =
      bug === undefined
        ? [t(`The port behaves differently from the original in ${n(portBugCount)} calls.`)]
        : [c(bug.function), ...describeDifference(phrases, portBugCount)];
    const detail: VerdictLine[] = [first];
    if (exorcisedCount > 0) {
      detail.push(
        exorcism === undefined
          ? [t(`The overflow is still stopped by 0.8 (${n(exorcisedCount)} calls).`)]
          : [
              t("The overflow in "),
              c(exorcism.function),
              t(` is still stopped by 0.8 (${n(exorcisedCount)} calls).`),
            ],
      );
    }
    return { tone: "bad", headline: "Verdict: the séance caught a bug in the port.", detail };
  }

  if (exorcisedCount > 0) {
    const killed =
      entry !== undefined && !entry.plantedBugDemonstration
        ? ` that killed ${entry.name.replace(/ \(.*\)$/, "")}`
        : "";
    const first: VerdictLine =
      exorcism === undefined
        ? [t(`The original overflow was reproduced, and the port reverts on every attempt (${n(exorcisedCount)} calls).`)]
        : [
            t("The original overflow in "),
            c(exorcism.function),
            t(` was reproduced, and the port reverts on every attempt (${n(exorcisedCount)} calls).`),
          ];
    return {
      tone: "good",
      headline: `Verdict: the 0.8 port stops the overflow${killed}.`,
      detail: [first, [t("No other behaviour changed (0 port bugs).")]],
    };
  }

  return {
    tone: "neutral",
    headline: "Verdict: no difference found; the port behaves like the original.",
    detail: [[t(`${n(report.totalCalls)} calls compared.`)]],
  };
}
