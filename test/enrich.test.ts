import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activityTags, coinProfile, firstSentences, humanCandidates, pickHit, streamProfile, verifiedRoles, wikidataProfile } from '../src/enrich.ts';

test('search takes only a hit named exactly like the company and described as one', () => {
  const hits = [
    { id: 'Q1', label: 'MARA', description: 'Malaysian government agency' },
    { id: 'Q2', label: 'MARA Holdings', description: 'American bitcoin mining company' },
    { id: 'Q3', label: 'Mara', description: 'bitcoin mining company' },
  ];
  assert.equal(pickHit(hits, 'MARA'), 'Q3');
  assert.equal(pickHit(hits.slice(0, 2), 'MARA'), null);
});

test('a person profile uses the portrait, an organisation profile the logo', () => {
  const e = {
    id: 'Q6831501',
    descriptions: { en: { value: 'american entrepreneur (born 1965)' } },
    sitelinks: { enwiki: { title: 'Michael Saylor' } },
    claims: {
      P18: [{ mainsnak: { datavalue: { value: 'Michael Saylor 2022.png' } } }],
      P154: [{ mainsnak: { datavalue: { value: 'Logo.svg' } } }],
      P856: [{ mainsnak: { datavalue: { value: 'https://saylor.example' } } }],
    },
  };
  assert.deepEqual(wikidataProfile(e, 'person', 'Michael Saylor is an entrepreneur. He founded Strategy. He likes bitcoin. He is tall.'), {
    source: 'wikipedia',
    headline: 'American entrepreneur (born 1965)',
    summary: 'Michael Saylor is an entrepreneur. He founded Strategy. He likes bitcoin.',
    image_url: 'https://commons.wikimedia.org/wiki/Special:FilePath/Michael%20Saylor%202022.png?width=256',
    url: 'https://en.wikipedia.org/wiki/Michael_Saylor',
    website: 'https://saylor.example',
    intro: 'Michael Saylor is an entrepreneur. He founded Strategy. He likes bitcoin. He is tall.',
  });
  assert.equal(wikidataProfile(e, 'org', null).image_url, 'https://commons.wikimedia.org/wiki/Special:FilePath/Logo.svg?width=256');
});

test('an entity without an English article links to Wikidata and has no summary', () => {
  const p = wikidataProfile({ id: 'Q17214979', descriptions: { en: { value: 'Japanese Bitcoin treasury' } }, claims: {} }, 'org', null);
  assert.equal(p.url, 'https://www.wikidata.org/wiki/Q17214979');
  assert.equal(p.summary, null);
  assert.equal(p.image_url, null);
});

test('an organisation without a logo falls back to its website favicon; a person does not', () => {
  const e = { id: 'Q1', claims: { P856: [{ mainsnak: { datavalue: { value: 'https://metaplanet.jp/' } } }] } };
  assert.equal(wikidataProfile(e, 'org', null).image_url, 'https://www.google.com/s2/favicons?domain=metaplanet.jp&sz=128');
  assert.equal(wikidataProfile(e, 'person', null).image_url, null);
});

test('a coin profile leads with its ticker and first specific category, and strips description HTML', () => {
  const p = coinProfile({
    id: 'bitcoin',
    symbol: 'btc',
    categories: ['Smart Contract Platform', 'Layer 1 (L1)', 'FTX Holdings'],
    description: { en: 'Bitcoin is the first <a href="x">cryptocurrency</a>. It was created in 2009.\r\n\r\nMore.' },
    image: { large: 'https://img.example/btc.png' },
    links: { homepage: ['', 'http://www.bitcoin.org'] },
  });
  assert.deepEqual(p, {
    source: 'coingecko',
    headline: 'BTC · Layer 1 (L1)',
    summary: 'Bitcoin is the first cryptocurrency. It was created in 2009. More.',
    image_url: 'https://img.example/btc.png',
    url: 'https://www.coingecko.com/en/coins/bitcoin',
    website: 'http://www.bitcoin.org',
    intro: 'Bitcoin is the first cryptocurrency . It was created in 2009. More.',
  });
});

test('empty text has no summary', () => {
  assert.equal(firstSentences(''), null);
});

test('roles keep only organisations the summary names, trimmed, at most three', () => {
  const summary = 'Elon Musk is the chief executive officer of Tesla and SpaceX. He previously led Twitter.';
  const output = {
    roles: [
      { title: ' CEO ', org: 'Tesla' },
      { title: 'CEO', org: 'spacex' },
      { title: 'Owner', org: 'xAI' },
      { title: 'Industrialist', org: null },
      { title: 'Chair', org: 'Tesla' },
    ],
  };
  assert.deepEqual(verifiedRoles(output, summary), [
    { title: 'CEO', org: 'Tesla' },
    { title: 'CEO', org: 'spacex' },
    { title: 'Industrialist', org: null },
  ]);
});

test('a failed or malformed roles call yields no roles', () => {
  assert.deepEqual(verifiedRoles(null, 'x'), []);
  assert.deepEqual(verifiedRoles({ roles: [{ title: '', org: null }, { org: 'Tesla' }] }, 'Tesla'), []);
});

test('activity tags drop blanks, duplicates and the bare name, at most three', () => {
  assert.deepEqual(activityTags({ tags: [' Crypto exchange ', 'crypto exchange', 'Coinbase', '', 'Custody', 'Base L2', 'Wallet'] }, 'Coinbase'), [
    { title: 'Crypto exchange', org: null },
    { title: 'Custody', org: null },
    { title: 'Base L2', org: null },
  ]);
  assert.deepEqual(activityTags(null, 'Coinbase'), []);
});

test('generic company tags are dropped', () => {
  assert.deepEqual(activityTags({ tags: ['Bitcoin treasury', 'Japanese company', 'Publicly traded', 'Crypto firm', 'Social media platform'] }, 'Metaplanet'), [
    { title: 'Bitcoin treasury', org: null },
    { title: 'Social media platform', org: null },
  ]);
});

test('a person keeps one role per organisation, the first listed', () => {
  const summary = 'He is executive chairman and co-founder of Strategy Inc. and a trustee of the Saylor Academy.';
  const output = { roles: [
    { title: 'Executive Chairman', org: 'Strategy Inc.' },
    { title: 'Co-founder', org: 'strategy inc.' },
    { title: 'Trustee', org: 'Saylor Academy' },
  ] };
  assert.deepEqual(verifiedRoles(output, summary), [
    { title: 'Executive Chairman', org: 'Strategy Inc.' },
    { title: 'Trustee', org: 'Saylor Academy' },
  ]);
});

test('person candidates are humans whose label is the name', () => {
  const human = { mainsnak: { datavalue: { value: { id: 'Q5' } } } };
  const ents = [
    { id: 'Q1', labels: { en: { value: 'Guy Johnson' } }, descriptions: { en: { value: 'British journalist' } }, claims: { P31: [human] } },
    { id: 'Q2', labels: { en: { value: 'Guy Johnson' } }, descriptions: { en: { value: 'album' } }, claims: { P31: [{ mainsnak: { datavalue: { value: { id: 'Q482994' } } } }] } },
    { id: 'Q3', labels: { en: { value: 'Guy Johnson Jr.' } }, claims: { P31: [human] } },
  ];
  assert.deepEqual(humanCandidates(ents, 'guy johnson'), [{ id: 'Q1', description: 'British journalist' }]);
});

test('a broadcast profile needs a role or an X handle, and links back to the stream', () => {
  const ctx = { role: 'Chief Economist at LBBW', evidence: 'Joining us now, Moritz Kramer, Chief Economist at LBBW.', video: 'abc', claims: [] };
  const p = streamProfile('Moritz Kramer', ctx, null);
  assert.equal(p.source, 'stream');
  assert.equal(p.headline, 'Chief Economist at LBBW');
  assert.equal(p.url, 'https://www.youtube.com/watch?v=abc');
  assert.equal(p.image_url, null);
  assert.equal(streamProfile('Guy Johnson', { ...ctx, role: null }, null).source, 'none');
  assert.equal(streamProfile('Guy Johnson', { ...ctx, role: null }, '@guyjohnson').image_url, 'https://unavatar.io/x/guyjohnson?fallback=false');
});
