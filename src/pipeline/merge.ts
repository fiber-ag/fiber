import type pg from 'pg';
import { STANCES, TARGETS, checkPrediction } from '../claim.ts';
import type { Certainty, ClaimStance, EntityId, EntityType, Prediction, Target } from '../claim.ts';
import { isGrounded } from '../extract.ts';
import { addEdge } from '../graph.ts';
import { CLAIM_KINDS, earlierKey, type ArgumentsDraft, type EpisodeInput, type EvidenceDraft, type LinkDraft } from './arguments.ts';

export type ReadyClaim = {
  key: string;
  statement: string;
  stance: ClaimStance | null;
  certainty: Certainty;
  condition: string | null;
  target: Target | null;
  prediction: Prediction | null;
  kind: 'prediction' | 'fact' | 'opinion';
  first_said_at: Date;
  about: EntityId[];
  evidence: (EvidenceDraft & { span_id: string; speaker_source?: 'title' | 'transcript' | 'author' | null })[];
};

type Turn = EpisodeInput['spans'][number];

// The turn a quote is filed on. Speech-to-text cuts a turn at a length, not at a sentence, so a quote cited on one turn
// may sit in the turn of the same voice just before or after it, or run across the cut between the two. Such a quote is
// filed on the turn that holds it, or on the cited turn when it runs across. Articles are never joined: their spans are
// paragraphs. The turn that closed the window before (`before`) may hold the start of a quote, never the whole of it.
function quotedTurn(quote: string, cited: Turn, input: EpisodeInput, order: Turn[]): Turn | null {
  if (isGrounded(quote, '', cited.text)) return cited;
  if (input.episode.kind !== 'stream') return null;
  const i = order.indexOf(cited);
  const same = (t: Turn | undefined): t is Turn => t !== undefined && (t.voice_label ?? null) === (cited.voice_label ?? null);
  const [prev, next] = [order[i - 1], order[i + 1]];
  for (const t of [prev, next]) if (same(t) && isGrounded(quote, '', t.text)) return t;
  if (same(prev) && isGrounded(quote, '', `${prev.text} ${cited.text}`)) return cited;
  if (same(next) && isGrounded(quote, '', `${cited.text} ${next.text}`)) return cited;
  const before = input.earlier?.turn;
  if (i === 0 && before && (before.voice_label ?? null) === (cited.voice_label ?? null) && isGrounded(quote, '', `${before.text} ${cited.text}`)) return cited;
  return null;
}

// The boundary between the model's answer and the graph: each broken part is dropped with a reason. The one repair is
// where a quote is filed (see quotedTurn): the words were said, only the turn number was off.
export function mergeArguments(draft: ArgumentsDraft, input: EpisodeInput): { claims: ReadyClaim[]; links: LinkDraft[]; dropped: string[] } {
  const dropped: string[] = [];
  const spans = new Map(input.spans.map((s) => [s.ord, s]));
  const types = new Map<EntityId, EntityType>(input.candidates.map((c) => [c.id, c.type]));
  const names = new Map<EntityId, string>(input.candidates.map((c) => [c.id, c.name]));
  const tradable = new Set(input.candidates.filter((c) => c.tradable).map((c) => c.id));
  const claims: ReadyClaim[] = [];
  const order = [...input.spans].sort((a, b) => a.ord - b.ord);
  const earlier = new Set((input.earlier?.claims ?? []).map((c) => earlierKey(c.id)));

  for (const c of draft.claims) {
    const evidence: ReadyClaim['evidence'] = [];
    for (let ev of c.evidence) {
      const cited = spans.get(ev.span);
      const span = cited && (quotedTurn(ev.quote, cited, input, order) ?? undefined);
      if (span && span !== cited) ev = { ...ev, span: span.ord };
      let speaker = ev.speaker.entity_id as EntityId | null;
      // A coin or a topic never speaks: the evidence loses only the speaker id, like a bad stance loses only the lean.
      // Primary evidence then falls back to the turn's verified voice, so the attribution checks below still apply.
      if (speaker !== null && !['person', 'org'].includes(types.get(speaker) ?? '')) {
        dropped.push(`speaker ${speaker} is not a candidate person or org`);
        speaker = ev.attribution === 'primary' ? (span?.person_id as EntityId | null | undefined) ?? null : null;
        // The voice replaces the rejected attribution whole: its name and role described someone else.
        ev = { ...ev, speaker: speaker === null ? { ...ev.speaker, entity_id: null } : { entity_id: speaker, name: names.get(speaker) ?? null, role: null } };
      }
      if (!cited) dropped.push(`span ${ev.span} not in episode`);
      else if (!span) dropped.push(`quote not in span ${ev.span}`);
      else if (ev.attribution === 'primary' && speaker !== null && span.person_id && speaker !== span.person_id) dropped.push(`speaker ${speaker} is not the voice of span ${ev.span}`);
      else {
        const source = speaker === null ? null
          : speaker === input.episode.title_speaker?.id ? 'title'
          : speaker === span.person_id ? (speaker === input.episode.author?.id ? 'author' : 'transcript')
          : null;
        evidence.push({ ...ev, span_id: span.id, speaker_source: source });
      }
    }
    const about = c.about.filter((id) => types.has(id));
    if (about.length === 0) { dropped.push(`claim ${c.key}: no entity`); continue; }
    if (evidence.length === 0) { dropped.push(`claim ${c.key}: no evidence`); continue; }
    if (c.target !== null && !(TARGETS as readonly string[]).includes(c.target)) { dropped.push(`claim ${c.key}: target ${c.target} not allowed`); continue; }
    // The kind must be a known one and agree with the prediction (a prediction is exactly a claim with a forecast). Outputs
    // of prompts that predate kind (eval sets, cached calls) filed only checkable claims: a forecast or a fact.
    const kind = c.kind ?? (c.prediction ? 'prediction' : 'fact');
    if (!(CLAIM_KINDS as readonly string[]).includes(kind)) { dropped.push(`claim ${c.key}: kind ${kind} not allowed`); continue; }
    if ((kind === 'prediction') !== (c.prediction !== null)) { dropped.push(`claim ${c.key}: kind ${kind} does not match prediction`); continue; }
    const first_said_at = new Date(Math.min(...evidence.map((e) => spans.get(e.span)!.said_at.getTime())));
    const bad = checkPrediction(c.prediction, first_said_at.toISOString(), types);
    if (bad) { dropped.push(`claim ${c.key}: ${bad}`); continue; }
    // A bad stance loses only the lean: the claim, its evidence and its links stand without one.
    let stance = c.stance ?? null;
    if (stance !== null) {
      const id = stance.entity_id;
      const bad = typeof stance !== 'object' || !(STANCES as readonly string[]).includes(stance.value) ? 'stance is not a known value'
        : !tradable.has(id) ? `stance on non-tradable ${id}`
        : !about.includes(id) ? `stance entity ${id} not in about`
        : null;
      if (bad) { dropped.push(`claim ${c.key}: ${bad}`); stance = null; }
    }
    // Nothing about the future is certain, however firmly it is worded ("will launch in 2027"): a forecast is at most likely.
    let certainty = c.certainty;
    if (c.prediction !== null && certainty === 'certain') { dropped.push(`claim ${c.key}: certain on a forecast, filed as likely`); certainty = 'likely'; }
    // Only a date can be an estimate: the mark means nothing on a prediction with no date.
    const prediction = c.prediction && 'time_estimated' in c.prediction ? { ...c.prediction, time_estimated: c.prediction.time_estimated === true && c.prediction.target_time !== null } : c.prediction;
    claims.push({ key: c.key, statement: c.statement, stance, certainty, condition: c.condition, target: c.target, prediction, kind, first_said_at, about, evidence });
  }

  const kept = new Set(claims.map((c) => c.key));
  const links = draft.links.filter((l) => {
    // A link joins two claims of this answer, or one of them to a claim an earlier window of the video filed.
    const known = (k: string) => kept.has(k) || earlier.has(k);
    const ok = known(l.from) && known(l.to) && l.from !== l.to && (kept.has(l.from) || kept.has(l.to));
    if (!ok) dropped.push(`link ${l.from}->${l.to} dropped`);
    return ok;
  });
  return { claims, links, dropped };
}

export async function insertClaim(tx: pg.PoolClient, c: ReadyClaim, callId: string): Promise<string> {
  const { rows } = await tx.query(
    `insert into claims (statement, stance, stance_entity_id, certainty, condition, target, prediction, target_time, first_said_at, call_id, kind, draft_key)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
    [c.statement, c.stance?.value ?? null, c.stance?.entity_id ?? null, c.certainty, c.condition, c.target, c.prediction && JSON.stringify(c.prediction), c.prediction?.target_time ?? null, c.first_said_at, callId, c.kind, c.key]);
  const id = String(rows[0].id);
  for (const entity of c.about) await addEdge(tx, { src_kind: 'claim', src_id: id, rel: 'about', dst_kind: 'entity', dst_id: entity, call_id: callId });
  for (const e of c.evidence) {
    await addEdge(tx, {
      src_kind: 'claim', src_id: id, rel: 'evidenced_by', dst_kind: 'span', dst_id: e.span_id, call_id: callId,
      meta: { quote: e.quote, attribution: e.attribution, speaker_name: e.speaker.name, speaker_role: e.speaker.role, speaker_id: e.speaker.entity_id, speaker_source: e.speaker_source ?? null },
    });
  }
  for (const speaker of new Set(c.evidence.map((e) => e.speaker.entity_id).filter((s): s is string => s !== null))) {
    await addEdge(tx, { src_kind: 'entity', src_id: speaker, rel: 'voices', dst_kind: 'claim', dst_id: id, call_id: callId });
  }
  return id;
}
