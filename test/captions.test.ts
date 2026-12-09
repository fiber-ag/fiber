import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { captionSegments, titleSpeaker } from '../src/videos/captions.ts';

test('titleSpeaker reads single-speaker titles and refuses panels', () => {
  assert.deepEqual(titleSpeaker('Superintelligence Has a Liquidity Problem - Greg Osuri (Akash)'), { name: 'Greg Osuri', org: 'Akash' });
  assert.deepEqual(titleSpeaker('Agentic Finance - Ash Nouruzi (Coinbase)'), { name: 'Ash Nouruzi', org: 'Coinbase' });
  assert.equal(titleSpeaker('Breakpoint 2023: Solana Communities Panel'), null);
  assert.equal(titleSpeaker('Making Trading As Easy As Coding - Foobar (Circuit)'), null);
  assert.equal(titleSpeaker('DeFi Futures - Alice Smith & Bob Jones (Acme)'), null);
  assert.equal(titleSpeaker('Webinar: Solana Is Going Post-Quantum'), null);
});

test('titleSpeaker handles missing org and multi-speaker separators', () => {
  assert.equal(titleSpeaker('Keynote - Anatoly Yakovenko'), null);
  assert.equal(titleSpeaker('Solana Validator Education - Backup Validator Setup'), null);
  assert.equal(titleSpeaker('Ship or Die at Accelerate 2025: IBRL (Kevin Bowers - Firedancer, Brennan Watt - Anza)'), null);
  assert.equal(titleSpeaker('Breakpoint 2025: Anchor: Today and Tomorrow: OtterSec(Robert Chen),  Solana Foundation(Jacob Creech)'), null);
  assert.equal(titleSpeaker("Breakpoint 2025: Fireside: Ripple Labs' Luke Judges, Solana Foundation (Vibhu Norby)"), null);
  assert.deepEqual(titleSpeaker('Breakpoint 2025: Product Keynote: Dune (Alessandro Losi)'), { name: 'Alessandro Losi', org: 'Dune' });
  assert.deepEqual(titleSpeaker('Ship or Die 2025: Transparent, Interoperable Finance (Sergey Nazarov - Chainlink)'), { name: 'Sergey Nazarov', org: 'Chainlink' });
  assert.deepEqual(titleSpeaker('Chewing Glass - Scott Hague (Fluxbot) - Ep #20'), { name: 'Scott Hague', org: 'Fluxbot' });
  assert.deepEqual(titleSpeaker('\$7 Trillion a Month in Stablecoins, with Geoff Kendrick of Standard Chartered'), { name: 'Geoff Kendrick', org: 'Standard Chartered' });
  assert.deepEqual(titleSpeaker("Let's Make Solana Cypherpunk w/ Yannik Schrade (Arcium)"), { name: 'Yannik Schrade', org: 'Arcium' });
  assert.deepEqual(titleSpeaker('Breakpoint 2024 - State of Solana - Anatoly Yakovenko (Solana Labs)'), { name: 'Anatoly Yakovenko', org: 'Solana Labs' });
  assert.equal(titleSpeaker('DeFi Futures - Alice Smith, Bob Jones (Acme)'), null);
  assert.equal(titleSpeaker('DeFi Futures - Alice Smith and Bob Jones (Acme)'), null);
  assert.equal(titleSpeaker('DeFi Futures - Alice Smith x Bob Jones (Acme)'), null);
  assert.equal(titleSpeaker('DeFi Futures - Alice Smith | Bob Jones'), null);
  assert.equal(titleSpeaker('DeFi Futures - Solana Communities Panel'), null);
  assert.equal(titleSpeaker(' - Greg Osuri (Akash)'), null);
  assert.equal(titleSpeaker('Keynote - Solana Foundation'), null);
  assert.equal(titleSpeaker('Breakpoint 2023 - Day One Livestream Recap Show'), null);
  assert.equal(titleSpeaker('Validator Economics - Firedancer Update 2'), null);
  assert.equal(titleSpeaker('Scaling Payments - jane doe (Acme)'), null);
  assert.deepEqual(titleSpeaker("Restaking - Mert Mumtaz-O'Neil (Helius)"), { name: "Mert Mumtaz-O'Neil", org: 'Helius' });
});

test('captionSegments merges word cues at pauses and sentence ends', () => {
  const ev = (t: number, words: [string, number][]) => ({ tStartMs: t, dDurationMs: 3000, segs: words.map(([utf8, tOffsetMs]) => ({ utf8, tOffsetMs })) });
  const json = { events: [ev(0, [['we', 0], [' ship', 300], [' firedancer.', 600]]), { tStartMs: 900, segs: [{ utf8: '\n' }] }, ev(1000, [['next', 0], [' year', 200]]), ev(3000, [['[Music]', 0]]), ev(4000, [['bye', 0]])] };
  assert.deepEqual(captionSegments(json), [
    { t0: 0, t1: 0.6, text: 'we ship firedancer.' },
    { t0: 1, t1: 1.2, text: 'next year' },
    { t0: 4, t1: 4, text: 'bye' },
  ]);
});

test('captionSegments splits at 40 words, exact 0.8s gaps, and ignores invalid input', () => {
  const words = Array.from({ length: 45 }, (_, i): { utf8: string; tOffsetMs?: number } =>
    i === 0 ? { utf8: 'w0' } : { utf8: ` w${i}`, tOffsetMs: i * 100 });
  const segs = captionSegments({ events: [{ tStartMs: 0, dDurationMs: 5000, segs: words }] });
  assert.equal(segs.length, 2);
  assert.equal(segs[0].text.split(' ').length, 40);
  assert.equal(segs[0].t0, 0);
  assert.equal(segs[0].t1, 3.9);
  assert.equal(segs[1].text.split(' ').length, 5);
  assert.equal(segs[1].t0, 4);
  assert.equal(segs[1].t1, 4.4);

  // 1900 - 1100 = 800 ms (exact 0.8 s boundary; floating-point 1.9 - 1.1 is 0.7999999999999998)
  const gap = captionSegments({
    events: [
      { tStartMs: 1100, segs: [{ utf8: 'first' }] },
      { tStartMs: 1900, segs: [{ utf8: 'second?' }, { utf8: ' third!', tOffsetMs: 100 }] },
    ],
  });
  assert.deepEqual(gap, [
    { t0: 1.1, t1: 1.1, text: 'first' },
    { t0: 1.9, t1: 1.9, text: 'second?' },
    { t0: 2, t1: 2, text: 'third!' },
  ]);

  assert.deepEqual(captionSegments(null), []);
  assert.deepEqual(captionSegments({}), []);
  assert.deepEqual(captionSegments({ events: [{ tStartMs: 0 }, { tStartMs: 100, segs: [{ utf8: '   ' }] }] }), []);
});

test('captionSegments on the real fixture yields ordered, non-empty segments', () => {
  const raw = JSON.parse(readFileSync(new URL('fixtures/captions/auto.json3', import.meta.url), 'utf8'));
  const segs = captionSegments(raw);
  assert.ok(segs.length > 0);
  let prev = -Infinity;
  for (const s of segs) {
    assert.ok(s.t0 >= prev, `t0 decreased: ${s.t0} < ${prev}`);
    assert.ok(s.t1 >= s.t0, `t1 < t0: ${s.t1} < ${s.t0}`);
    assert.ok(s.text.length > 0, 'empty segment text');
    assert.equal(s.text, s.text.trim().replace(/\s+/g, ' '));
    assert.doesNotMatch(s.text, /\[[^\]]+\]/);
    assert.ok(s.text.split(' ').length <= 40, `segment passed 40 words: ${s.text.split(' ').length}`);
    prev = s.t0;
  }
});
