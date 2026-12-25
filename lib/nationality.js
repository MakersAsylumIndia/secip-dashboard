// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Maker's Asylum Foundation
//
// Students type their nationality freely ("India", "Indian", "india "), so the same one can be
// written several ways. This gives each a single name, so the map counts it once. Anything not
// listed here is kept as typed (tidied), so a new nationality still counts.
const NAMES = {
  Afghanistan: 'afghan', Australia: 'australian|aussie', Bangladesh: 'bangladeshi', Bhutan: 'bhutanese', Brazil: 'brazilian',
  Brunei: 'bruneian', Cambodia: 'cambodian|khmer', Canada: 'canadian', China: 'chinese|pr china|prc|peoples republic of china',
  Egypt: 'egyptian', Fiji: 'fijian', France: 'french', Germany: 'german', 'Hong Kong': 'hong konger|hongkong|hong kong sar', India: 'indian|bharat',
  Indonesia: 'indonesian', Iran: 'iranian', Italy: 'italian', Japan: 'japanese', Kenya: 'kenyan', Laos: 'lao|laotian',
  Madagascar: 'malagasy', Malaysia: 'malaysian', Maldives: 'maldivian', Mauritius: 'mauritian', Mongolia: 'mongolian',
  Myanmar: 'burmese|burma', Nepal: 'nepali|nepalese', 'New Zealand': 'new zealander|kiwi', Nigeria: 'nigerian', Pakistan: 'pakistani',
  'Papua New Guinea': 'papua new guinean', Philippines: 'filipino|filipina|philippine|the philippines', Russia: 'russian', 'Saudi Arabia': 'saudi|saudi arabian',
  Singapore: 'singaporean', 'South Africa': 'south african', 'South Korea': 'south korean|korean|korea|republic of korea', Spain: 'spanish',
  'Sri Lanka': 'sri lankan', Taiwan: 'taiwanese', Thailand: 'thai', 'Timor-Leste': 'timorese|east timor|timor leste', Turkey: 'turkish|turkiye',
  'United Arab Emirates': 'uae|emirati', 'United Kingdom': 'uk|british|great britain', 'United States': 'us|usa|american|united states of america',
  Vietnam: 'vietnamese|viet nam', Zambia: 'zambian', Zimbabwe: 'zimbabwean',
};
const clean = s => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/\(.*?\)/g, ' ').replace(/['’.]/g, '').replace(/\s+/g, ' ').trim();
const LOOKUP = new Map(Object.entries(NAMES).flatMap(([name, alts]) => [name, ...alts.split('|')].map(a => [clean(a), name])));
const nationality = v => {
  const c = clean(v);
  if (!/[a-z]/.test(c) || /^(na|n\/a|none|prefer not to say)$/.test(c)) return '';
  return LOOKUP.get(c) || c.replace(/(^|[\s-])[a-z]/g, m => m.toUpperCase());
};
module.exports = { nationality };
