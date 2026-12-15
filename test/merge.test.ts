import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EntityId } from '../src/claim.ts';
import type { ClaimDraft, EpisodeInput, EvidenceDraft } from '../src/pipeline/arguments.ts';
import { insertClaim, mergeArguments } from '../src/pipeline/merge.ts';
import { withSchema } from './schema.ts';

const id = (s: string) => s as EntityId;
const fixture: EpisodeInput = {
  episode: { id: '1', source_id: 's', kind: 'article', title: 't', url: 'u', published_at: new Date('2026-12-01T10:00:00Z') },
  spans: [
    { id: '11', ord: 1, text: '“Powell said a rate cut is coming in March,” the report said.', char_start: 0, char_end: 0, said_at: new Date('2026-12-01T10:00:00Z') },
    { id: '12', ord: 2, text: 'SOL rallied 5% after.', char_start: 0, char_end: 0, said_at: new Date('2026-12-01T11:00:00Z') },
  ],
  candidates: [
    { id: id('p:powell'), name: 'Powell', type: 'person' },
    { id: id('t:rates'), name: 'Rates', type: 'topic' },
    { id: id('cg:solana'), name: 'Solana', type: 'asset' },
  ],
};

const ev = (span: number, quote: string, speaker: string | null = null): EvidenceDraft =>
  ({ span, quote, attribution: 'reported', speaker: { entity_id: speaker && id(speaker), name: null, role: null } });
const claim = (key: string, o: Partial<ClaimDraft>): ClaimDraft =>
  ({ key, statement: key, stance: null, certainty: 'likely', condition: null, target: null, prediction: null, about: [], evidence: [], ...o });

test('mergeArguments keeps grounded evidence, drops each broken part with a reason', () => {
  const out = mergeArguments({
    claims: [
      claim('c1', { about: [id('t:rates')], evidence: [ev(1, 'Powell said a rate cut is coming in March'), ev(2, 'rate cut is coming')] }),
      claim('c2', { about: [id('cg:solana')], evidence: [ev(2, 'SOL rallied 5%')] }),
      claim('c3', { about: [id('o:nobody')], evidence: [ev(2, 'SOL rallied')] }),
      claim('c4', { about: [id('cg:solana')], evidence: [ev(1, 'coming in March,” the report said. SOL rallied')] }),
    ],
    links: [{ from: 'c2', rel: 'supports', to: 'c1' }, { from: 'c3', rel: 'attacks', to: 'c1' }, { from: 'c1', rel: 'supports', to: 'c1' }, { from: 'c9', rel: 'supports', to: 'c1' }],
  }, fixture);
  assert.deepEqual(out.claims.map((c) => [c.key, c.evidence.map((e) => e.span)]), [['c1', [1]], ['c2', [2]]]);
  assert.deepEqual(out.links, [{ from: 'c2', rel: 'supports', to: 'c1' }]);
  assert.deepEqual(out.dropped, [
    'quote not in span 2', 'claim c3: no entity', 'quote not in span 1', 'claim c4: no evidence',
    'link c3->c1 dropped', 'link c1->c1 dropped', 'link c9->c1 dropped',
  ]);
});

test('mergeArguments drops unknown spans, bad targets and predictions, and dates the claim by its earliest evidence', () => {
  const out = mergeArguments({
    claims: [
      claim('a', { about: [id('t:rates')], evidence: [ev(7, 'x'), ev(2, 'SOL rallied', 'p:powell'), ev(1, 'rate cut', 'p:powell')] }),
      claim('b', { about: [id('t:rates')], evidence: [ev(2, 'SOL rallied', 'cg:solana')] }),
      claim('c', { about: [id('t:rates')], target: 'moon' as never, evidence: [ev(2, 'SOL rallied')] }),
      claim('d', { about: [id('t:rates')], evidence: [ev(2, 'SOL rallied')], prediction: { type: 'event', resolves_if: 'x', threshold: null, target_time: '2026-12-01' } }),
    ],
    links: [],
  }, fixture);
  assert.deepEqual(out.claims.map((c) => c.key), ['a', 'b']);
  assert.equal(out.claims[0].first_said_at.toISOString(), '2026-12-01T10:00:00.000Z');
  // An asset never speaks: the evidence stands with no speaker id, so the claim is not lost with it.
  assert.deepEqual(out.claims[1].evidence.map((e) => e.speaker.entity_id), [null]);
  assert.deepEqual(out.dropped, [
    'span 7 not in episode', 'speaker cg:solana is not a candidate person or org',
    'claim c: target moon not allowed', 'claim d: target_time not after said_at',
  ]);
});

test('mergeArguments drops primary evidence credited to someone other than the voice of the turn', () => {
  const stream: EpisodeInput = {
    ...fixture,
    episode: { ...fixture.episode, kind: 'stream' },
    spans: [{ ...fixture.spans[1], ord: 0, voice_label: 'S1', person_id: 'p:guy', speaker: 'Guy' }],
    candidates: [...fixture.candidates, { id: id('p:guy'), name: 'Guy', type: 'person' }, { id: id('p:x'), name: 'X', type: 'person' }],
  };
  const primary = (who: string | null, attribution: 'primary' | 'reported' = 'primary') => claim(who ?? 'none', { about: [id('cg:solana')], evidence: [{ ...ev(0, 'SOL rallied', who), attribution }] });
  const out = mergeArguments({ claims: [primary('p:x'), primary('p:guy'), primary(null), primary('p:x', 'reported')], links: [] }, stream);
  assert.deepEqual(out.claims.map((c) => c.key), ['p:guy', 'none', 'p:x']);
  assert.deepEqual(out.dropped, ['speaker p:x is not the voice of span 0', 'claim p:x: no evidence']);
});

test('mergeArguments credits primary evidence with an invalid speaker id to the voice of the turn, and keeps it', () => {
  const stream: EpisodeInput = {
    ...fixture,
    episode: { ...fixture.episode, kind: 'stream' },
    spans: [{ ...fixture.spans[1], ord: 0, voice_label: 'S1', person_id: 'p:guy', speaker: 'Guy' }, { ...fixture.spans[0], ord: 1, person_id: null }],
    candidates: [...fixture.candidates, { id: id('p:guy'), name: 'Guy', type: 'person' }],
  };
  const primary = (key: string, span: number, quote: string, who: string) => claim(key, { about: [id('cg:solana')], evidence: [{ ...ev(span, quote, who), attribution: 'primary' }] });
  const out = mergeArguments({ claims: [primary('asset', 0, 'SOL rallied', 'cg:solana'), primary('unknown', 0, 'SOL rallied', 'o:nobody'), primary('no-voice', 1, 'rate cut', 'cg:solana')], links: [] }, stream);
  assert.deepEqual(out.claims.map((c) => [c.key, c.evidence.map((e) => [e.speaker.entity_id, e.speaker_source])]), [
    ['asset', [['p:guy', 'transcript']]], ['unknown', [['p:guy', 'transcript']]], ['no-voice', [[null, null]]],
  ]);
  assert.deepEqual(out.dropped, [
    'speaker cg:solana is not a candidate person or org', 'speaker o:nobody is not a candidate person or org', 'speaker cg:solana is not a candidate person or org',
  ]);
});

test('evidence credited to the voice of the turn takes that voice\'s name and drops the rejected role', () => {
  const stream: EpisodeInput = {
    ...fixture,
    episode: { ...fixture.episode, kind: 'stream' },
    spans: [{ ...fixture.spans[1], ord: 0, voice_label: 'S1', person_id: 'p:guy', speaker: 'Guy' }],
    candidates: [...fixture.candidates, { id: id('p:guy'), name: 'Guy Young', type: 'person' }],
  };
  const out = mergeArguments({ claims: [claim('c1', { about: [id('cg:solana')], evidence: [{ span: 0, quote: 'SOL rallied', attribution: 'primary',
    speaker: { entity_id: id('cg:solana'), name: 'Solana Foundation', role: 'issuer' } }] })], links: [] }, stream);
  assert.deepEqual(out.claims[0].evidence[0].speaker, { entity_id: 'p:guy', name: 'Guy Young', role: null });
});

test('mergeArguments keeps a stance only on a tradable it is about, and keeps the claim either way', () => {
  const input: EpisodeInput = {
    ...fixture,
    candidates: [
      { id: id('cg:solana'), name: 'Solana', type: 'asset', tradable: true },
      { id: id('o:coinbase'), name: 'Coinbase', type: 'org', tradable: true },
      { id: id('p:vitalik-buterin'), name: 'Vitalik Buterin', type: 'person' },
      { id: id('o:sec'), name: 'SEC', type: 'org', tradable: false },
    ],
  };
  const on = (key: string, entity: string, about: string[]) =>
    claim(key, { about: about.map(id), stance: { value: 'bullish', entity_id: id(entity) }, evidence: [ev(2, 'SOL rallied')] });
  const out = mergeArguments({
    claims: [
      on('coin', 'cg:solana', ['cg:solana']),
      on('stock', 'o:coinbase', ['o:coinbase', 'o:sec']),
      on('person', 'p:vitalik-buterin', ['p:vitalik-buterin', 'cg:solana']),
      on('regulator', 'o:sec', ['o:sec']),
      on('elsewhere', 'cg:solana', ['o:coinbase']),
      claim('none', { about: [id('o:sec')], evidence: [ev(2, 'SOL rallied')] }),
    ],
    links: [{ from: 'person', rel: 'supports', to: 'coin' }],
  }, input);
  assert.deepEqual(out.claims.map((c) => [c.key, c.stance]), [
    ['coin', { value: 'bullish', entity_id: 'cg:solana' }],
    ['stock', { value: 'bullish', entity_id: 'o:coinbase' }],
    ['person', null],
    ['regulator', null],
    ['elsewhere', null],
    ['none', null],
  ]);
  assert.deepEqual(out.links, [{ from: 'person', rel: 'supports', to: 'coin' }]);
  assert.deepEqual(out.dropped, [
    'claim person: stance on non-tradable p:vitalik-buterin',
    'claim regulator: stance on non-tradable o:sec',
    'claim elsewhere: stance entity cg:solana not in about',
  ]);
});

test('merge writes draft_key and kind', async () => {
  await withSchema('merge_kind', async (db) => {
    await db.query(`insert into entities (id, type, name) values ('t:rates', 'topic', 'Rates'), ('p:greg-osuri', 'person', 'Greg Osuri')`);
    await db.query(`insert into sources (id, kind, url, tier) values ('s', 'rss', 'https://example.com/f', 1)`);
    const ep = (await db.query(`insert into episodes (source_id, kind, url, title) values ('s', 'article', 'u', 't') returning id`)).rows[0].id;
    const span = (await db.query(`insert into spans (episode_id, ord, text, char_start, char_end, said_at) values ($1, 1, 'x', 0, 1, now()) returning id`, [ep])).rows[0].id;
    const call = (await db.query(`insert into llm_calls (step, prompt_version, model, input) values ('arguments', 'v', 'm', '') returning id`)).rows[0].id;
    const tx = await db.connect();
    const claimId = await insertClaim(tx, {
      key: 'c1', statement: 's', stance: null, certainty: 'likely', condition: null, target: null, prediction: null, kind: 'opinion',
      first_said_at: new Date(), about: [id('t:rates')],
      evidence: [{ ...ev(1, 'x', 'p:greg-osuri'), span_id: String(span), speaker_source: 'title' }],
    }, String(call)).finally(() => tx.release());
    const { rows } = await db.query(`select draft_key, kind from claims where id = $1`, [claimId]);
    assert.deepEqual(rows[0], { draft_key: 'c1', kind: 'opinion' });
    const edge = (await db.query(`select meta from edges where src_id = $1 and rel = 'evidenced_by'`, [claimId])).rows[0].meta;
    assert.equal(edge.speaker_id, 'p:greg-osuri');
    assert.equal(edge.speaker_source, 'title');
  });
});

test('kind must agree with prediction', () => {
  const pred = { type: 'event' as const, resolves_if: 'x', threshold: null, target_time: '2027-01-01' };
  const out = mergeArguments({
    claims: [
      claim('c1', { about: [id('t:rates')], evidence: [ev(2, 'SOL rallied')], kind: 'prediction' }),
      claim('c2', { about: [id('t:rates')], evidence: [ev(2, 'SOL rallied')], kind: 'opinion' }),
      claim('c3', { about: [id('t:rates')], evidence: [ev(2, 'SOL rallied')], kind: 'prediction', prediction: pred }),
    ],
    links: [],
  }, fixture);
  assert.deepEqual(out.claims.map((c) => [c.key, c.kind]), [['c2', 'opinion'], ['c3', 'prediction']]);
  assert.deepEqual(out.dropped, ['claim c1: kind prediction does not match prediction']);
});

test('kind must be a known value; a draft without one gets it from its prediction', () => {
  const out = mergeArguments({
    claims: [
      claim('c1', { about: [id('t:rates')], evidence: [ev(2, 'SOL rallied')], kind: 'rumor' as never }),
      claim('c2', { about: [id('t:rates')], evidence: [ev(2, 'SOL rallied')], kind: null as never }),
      claim('c3', { about: [id('t:rates')], evidence: [ev(2, 'SOL rallied')], kind: 'fact' }),
      claim('c4', { about: [id('t:rates')], evidence: [ev(2, 'SOL rallied')], prediction: { type: 'event', resolves_if: 'x', threshold: null, target_time: '2027-01-01' } }),
    ],
    links: [],
  }, fixture);
  assert.deepEqual(out.claims.map((c) => [c.key, c.kind]), [['c2', 'fact'], ['c3', 'fact'], ['c4', 'prediction']]);
  assert.deepEqual(out.dropped, ['claim c1: kind rumor not allowed']);
});

test('an estimated date needs a date: the mark is cleared on a prediction with none', () => {
  const price = (target_time: string | null) => ({ type: 'price' as const, asset: id('cg:solana'), threshold: { direction: 'up' as const, value: 500, unit: 'usd' as const }, target_time, time_estimated: true });
  const out = mergeArguments({
    claims: [
      claim('c1', { kind: 'prediction', prediction: price(null), about: [id('cg:solana')], evidence: [ev(2, 'SOL rallied 5%')] }),
      claim('c2', { kind: 'prediction', prediction: price('2029-12-01'), about: [id('cg:solana')], evidence: [ev(2, 'SOL rallied 5%')] }),
    ],
    links: [],
  }, fixture);
  assert.deepEqual(out.claims.map((c) => [c.prediction?.target_time, c.prediction?.time_estimated]), [[null, false], ['2029-12-01', true]]);
});

test('evidence records where its speaker came from', () => {
  const input: EpisodeInput = {
    ...fixture,
    episode: { ...fixture.episode, title_speaker: { id: 'p:greg-osuri', name: 'Greg Osuri' } },
    // Captions carry no voice (person_id null); span 3 is a turn whose voice is a known person.
    spans: [
      { ...fixture.spans[1], person_id: null },
      { id: '13', ord: 3, text: 'Rates stay put.', char_start: 0, char_end: 0, said_at: new Date('2026-12-01T12:00:00Z'), person_id: 'p:powell' },
    ],
    candidates: [...fixture.candidates, { id: id('p:greg-osuri'), name: 'Greg Osuri', type: 'person' }],
  };
  const primary = (span: number, quote: string, speaker: string): EvidenceDraft => ({ ...ev(span, quote, speaker), attribution: 'primary' });
  const out = mergeArguments({
    claims: [claim('c1', { about: [id('t:rates')], kind: 'opinion', evidence: [
      primary(2, 'SOL rallied', 'p:greg-osuri'), primary(2, 'rallied 5%', 'p:powell'), primary(3, 'Rates stay put', 'p:powell')] })],
    links: [],
  }, input);
  assert.deepEqual(out.dropped, []);
  assert.deepEqual(out.claims[0].evidence.map((e) => e.speaker_source), ['title', null, 'transcript']);
});

test('a forecast is never filed as certain: mergeArguments files it as likely and says so', () => {
  const forecast = { type: 'event' as const, resolves_if: 'The Fed cuts by 2027-03-31', threshold: null, target_time: '2027-03-31' };
  const out = mergeArguments({
    claims: [
      claim('f', { about: [id('t:rates')], certainty: 'certain', prediction: forecast, evidence: [ev(1, 'rate cut is coming in March')] }),
      claim('p', { about: [id('t:rates')], certainty: 'possible', prediction: forecast, evidence: [ev(1, 'rate cut is coming in March')] }),
      claim('n', { about: [id('cg:solana')], certainty: 'certain', evidence: [ev(2, 'SOL rallied 5%')] }),
    ],
    links: [],
  }, fixture);
  assert.deepEqual(out.claims.map((c) => [c.key, c.certainty]), [['f', 'likely'], ['p', 'possible'], ['n', 'certain']]);
  assert.deepEqual(out.dropped, ['claim f: certain on a forecast, filed as likely']);
});

test('evidence spoken by the post author is filed as author', () => {
  const input: EpisodeInput = {
    ...fixture,
    episode: { ...fixture.episode, source_id: 'x', author: { id: 'p:ann', name: 'Ann Lee' } },
    spans: [
      { id: '20', ord: 0, text: 'SOL rallied 5% after.', char_start: 0, char_end: 21, said_at: new Date('2026-12-01T10:00:00Z'), person_id: 'p:ann' },
      { id: '21', ord: 1, text: 'SOL rallied 5% after.', char_start: 23, char_end: 44, said_at: new Date('2026-12-01T11:00:00Z'), person_id: null },
    ],
    candidates: [...fixture.candidates, { id: id('p:ann'), name: 'Ann Lee', type: 'person' }],
  };
  const primary = (span: number, speaker: string): EvidenceDraft => ({ ...ev(span, 'SOL rallied 5%', speaker), attribution: 'primary' });
  const out = mergeArguments({
    claims: [
      claim('by-author', { about: [id('cg:solana')], kind: 'opinion', evidence: [primary(0, 'p:ann')] }),
      claim('unvoiced-span', { about: [id('cg:solana')], kind: 'opinion', evidence: [primary(1, 'p:ann')] }),
    ],
    links: [],
  }, input);
  assert.deepEqual(out.dropped, []);
  assert.deepEqual(out.claims.map((c) => [c.key, c.evidence[0].speaker_source]), [
    ['by-author', 'author'],
    ['unvoiced-span', null],
  ]);
});

test('primary evidence naming someone else in a post is dropped', () => {
  const input: EpisodeInput = {
    ...fixture,
    episode: { ...fixture.episode, source_id: 'x', author: { id: 'p:ann', name: 'Ann Lee' } },
    spans: [
      { id: '20', ord: 0, text: 'SOL rallied 5% after.', char_start: 0, char_end: 21, said_at: new Date('2026-12-01T10:00:00Z'), person_id: 'p:ann' },
    ],
    candidates: [
      ...fixture.candidates,
      { id: id('p:ann'), name: 'Ann Lee', type: 'person' },
      { id: id('p:bob'), name: 'Bob Ray', type: 'person' },
    ],
  };
  const out = mergeArguments({
    claims: [claim('wrong-speaker', {
      about: [id('cg:solana')],
      kind: 'opinion',
      evidence: [{ ...ev(0, 'SOL rallied 5%', 'p:bob'), attribution: 'primary' }],
    })],
    links: [],
  }, input);
  assert.deepEqual(out.claims, []);
  assert.deepEqual(out.dropped, ['speaker p:bob is not the voice of span 0', 'claim wrong-speaker: no evidence']);
});

// Speech-to-text cuts a turn at a length, not at a sentence: a sentence often ends in the next turn of the same voice.
const turns: EpisodeInput = {
  ...fixture,
  episode: { ...fixture.episode, kind: 'stream' },
  spans: [
    { id: '21', ord: 2, text: 'and so what happens if you think of this as every', char_start: 0, char_end: 0, said_at: new Date('2026-12-01T10:00:00Z'), voice_label: 'S1' },
    { id: '22', ord: 3, text: 'request is now the opportunity to be a customer. We launched a gateway.', char_start: 0, char_end: 0, said_at: new Date('2026-12-01T10:01:00Z'), voice_label: 'S1' },
    { id: '23', ord: 4, text: 'I disagree with all of that.', char_start: 0, char_end: 0, said_at: new Date('2026-12-01T10:02:00Z'), voice_label: 'S2' },
  ],
};

test('a quote that runs across two turns of one voice keeps its claim', () => {
  const out = mergeArguments({
    claims: [claim('c1', { about: [id('t:rates')], evidence: [ev(3, 'every request is now the opportunity to be a customer')] })],
    links: [], new_entities: [],
  }, turns);
  assert.deepEqual(out.claims.map((c) => [c.key, c.evidence.map((e) => e.span_id)]), [['c1', ['22']]]);
  assert.deepEqual(out.dropped, []);
});

test('a quote cited one turn off is filed on the turn of the same voice that holds it', () => {
  const out = mergeArguments({
    claims: [claim('c1', { about: [id('t:rates')], evidence: [ev(3, 'what happens if you think of this')] })],
    links: [], new_entities: [],
  }, turns);
  assert.deepEqual(out.claims.map((c) => c.evidence.map((e) => [e.span, e.span_id])), [[[2, '21']]]);
});

test('a quote is never joined across two voices, or across the paragraphs of an article', () => {
  const out = mergeArguments({
    claims: [
      claim('c1', { about: [id('t:rates')], evidence: [ev(3, 'We launched a gateway. I disagree')] }),
      claim('c2', { about: [id('t:rates')], evidence: [ev(4, 'We launched a gateway')] }),
    ],
    links: [], new_entities: [],
  }, turns);
  assert.deepEqual(out.claims, []);
  assert.deepEqual(out.dropped, ['quote not in span 3', 'claim c1: no evidence', 'quote not in span 4', 'claim c2: no evidence']);
});

test('a quote may start in the turn that closed the window before, and is filed on its own turn', () => {
  const out = mergeArguments({
    claims: [claim('c1', { about: [id('t:rates')], evidence: [ev(2, 'at a rate of roughly and so what happens')] })],
    links: [], new_entities: [],
  }, { ...turns, earlier: { claims: [], turn: { ord: 1, voice_label: 'S1', speaker: null, person_id: null, text: 'we compounded at a rate of roughly' } } });
  assert.deepEqual(out.claims.map((c) => c.evidence.map((e) => e.span_id)), [['21']]);
});

test('a link may join a new claim to one an earlier window of the video filed, never two earlier ones', () => {
  const out = mergeArguments({
    claims: [claim('c1', { about: [id('t:rates')], evidence: [ev(4, 'I disagree with all of that')] })],
    links: [{ from: 'c1', rel: 'attacks', to: 'e77' }, { from: 'e77', rel: 'supports', to: 'e78' }, { from: 'c1', rel: 'attacks', to: 'e99' }],
    new_entities: [],
  }, { ...turns, earlier: { claims: [{ id: '77', statement: 'a' }, { id: '78', statement: 'b' }], turn: null } });
  assert.deepEqual(out.links, [{ from: 'c1', rel: 'attacks', to: 'e77' }]);
  assert.deepEqual(out.dropped, ['link e77->e78 dropped', 'link c1->e99 dropped']);
});
