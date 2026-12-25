// A misspelt brand and the other two readings of it. Every case is a real
// offer (2026-12-25 live flyers, 2026-10-18 catalogue).
// Run: node src/lexicon/brandEvidence.test.mjs
import assert from 'node:assert/strict';
import { confirmedBrand } from './brandEvidence.js';
import { BRAND_BY_ID, resolveBrand } from './brands.js';

const linked = (read, nameAr, flyerBrand) => confirmedBrand({ read, nameAr, flyerBrand })?.id ?? null;

// [typed brand, Arabic name, brand of the flyer's own text, brand meant]
const SAME = [
  // all three point at it
  ['Langanese', 'عسل نحل صافي لانجنيز', 'archive-langnese'],
  ['Rits', 'بسكويت ريتز الأصلي', 'archive-ritz'],
  ['Johnson', 'شامبو جونسون', 'johnsons'],
  ['M&M', 'شوكولاتة إم أند إمز/ بالفول السوداني', 'archive-mms'],
  ['Hana', 'مايونيز هناء', 'hanaa'],
  ['Lavchequirit', 'جبنة البقرة الضاحكة مثلث', 'archive-lavachequirit'],
  ['Shrouk', 'زيت شروق دوار الشمس', 'archive-shurooq'],
  ['Al Sayman', 'الصمان شاي سيلاني فاخر 360جم مربع', 'archive-alsuman'],
  ['Aiyoum', 'اليوم دجاجة كاملة طازجة', 'archive-alyoum'],
  ['C.Garden', 'فاصوليا حمرا حدائق كاليفورنيا', 'california-garden'],
  ['HW', 'هوم واي طقم أواني طهي جرانيت مطروق', 'archive-homeway'],
  // the flyer's text and a long name with one letter wrong
  ['Schooline', 'سكوولين علبة أقلام رصاص', 'archive-scholine'],
  ['Sumbulah', 'السنبلة بامية زيرو / إكسترا', 'sunbulah'],
];
for (const [read, nameAr, id] of SAME) {
  assert.ok(BRAND_BY_ID.has(id), `${id} is a brand`);
  assert.equal(resolveBrand(read).brand_id, null, `${read}: the exact list does not know it`);
  assert.equal(linked(read, nameAr, id), id, `${read} is ${id}`);
}
// The flyer's text named no brand; the English and the Arabic name do.
assert.equal(linked('Chill Bery', 'بوب كورن دجاج تشيل بيري', null), 'archive-chillberry');
assert.equal(linked('Brook Bond', 'أكياس شاي ريد ليبل بروك بوند', null), 'archive-brookebond');

const OTHER = [
  // the flyer's text names another company ("Wow!" beside a price, "product of")
  ['Ujala', 'مسحوق غسيل أوجالا', 'archive-wow'],
  ['Solti', 'سولتي ملح طعام', 'archive-entaj'],
  ['San Benedetto', 'سان بينديتو مياه فوارة', 'kojie-san'],
  ['7Up', 'سفن أب زيرو', 'pepsi'],
  ['Yamaha', 'ياماها اورج موسيقي', 'tamara'],
  // a near name of a known brand, and the Arabic is another word
  ['BATTAL', 'بتال شاي أخضر صيني طبيعي', 'albatal'],
  ['Doves', 'عطر ناعنس دوفز رول أون', 'dove'],
  ['DANAO', 'داناو عصير مع الحليب الطازج', 'archive-danah'],
  ['Al Saffi', 'الصفي عسل سدر', 'alsafi'],
  ['Al Arabi', 'العربي زيت نباتي', 'almarai'],
  // the Arabic word is there, the English name is another
  ['Bonne Maman', 'مربى بوني مامان فراولة', 'archive-bonny'],
  ['Brain Blaster', 'برين بلاستر حلوى حامضة بالفواكه الداكنة', 'berain'],
  ['Punjabi Bab Khair', 'بنجابي باب الخير أرز بسمتي', 'alkhair'],
  ['Bravo', 'ديتول سائل مطهر', 'dettol'],
  ['Calo', 'بطاقة إهداء كالو بقيمة (١٠٠)', 'archive-kallo'],
  // companies of their own, one letter from another
  ['Canon', 'كانون طابعة دبلكس', 'archive-cannon'],
  ['Kitekat', 'كيت كات طعام القطط بنكهة التونة', null],
  ['5 Star', 'بوبي فيل (لحم عجل صغير) فايف ستار', null],
];
for (const [read, nameAr, flyer] of OTHER) {
  if (flyer) assert.ok(BRAND_BY_ID.has(flyer), `${flyer} is a brand`);
  assert.equal(linked(read, nameAr, flyer), null, `${read} is not ${flyer || 'a known brand'}`);
}

// One reading alone never decides, and nothing typed links nothing.
assert.equal(linked('Langanese', null, null), null);
assert.equal(linked(null, 'عسل نحل صافي لانجنيز', 'archive-langnese'), null);
assert.equal(linked('  ', 'عسل نحل صافي لانجنيز', 'archive-langnese'), null);
assert.equal(linked('Langanese', 'عسل', 'no-such-brand'), null);

console.log(`brandEvidence: ${SAME.length + 2} linked, ${OTHER.length + 4} left alone`);
