// Fresh or frozen (freshOrFrozen.js), and how the classifier uses it.
//
// Every card below is a real one, as the reader and the store gave it. Those of
// December 2026 were checked on their pictures.

import assert from 'node:assert/strict';
import { freshOrFrozen, printedText } from './freshOrFrozen.js';
import { classifyArchivedProduct } from '../knowledge/classification.js';

let checks = 0;
const FRESH = 'fresh-chicken-poultry', FROZEN = 'frozen-chicken-poultry', BUTCHER = 'meat-fresh-chilled';

// [expected aisle, why, the store's category, name, Arabic name, brand, more]
const CARDS = [
  // --- filed fresh by the store, and frozen ------------------------------------
  // The word is in the reader's notes…
  ['frozen-poultry', 'says_frozen', FRESH, 'Sadia Tender Chicken Breast', 'ساديا صدور دجاج طرية', 'Sadia', { attributes: ['Tender', 'Frozen'], size: '1kg' }],
  ['frozen-poultry', 'says_frozen', FRESH, 'Tanmiah Chicken', 'دجاج التنمية', 'Tanmiah', { attributes: ['Frozen', 'Saudi'] }],
  // …or only in the text printed on the tile, misread at that.
  ['frozen-poultry', 'says_frozen', FRESH, 'Radwa Tender Chicken Breast', 'صدور دجاج طرية رضوى', 'Radwa',
    { attributes: ['Tender'], size: '450g', searchText: 'radwa tender chicken breast 450 saudi made ja mm محمد frazen صدور دجاج danube الدانوب fresh chicken poultry دجاج ودواجن طازجه' }],
  // Nothing says frozen; the house sells no other chicken.
  ['frozen-poultry', 'frozen_house', FRESH, 'Seara Chicken Musahab', 'مسحب الدجاج سيارا', 'Seara', { size: '750g' }],
  ['frozen-poultry', 'frozen_house', FRESH, 'Sadia Chicken Breast Fillets /Cubes', 'ساديا فيليه / مكعبات صدور دجاج', 'Sadia', { attributes: ['Easy & Juicy', 'Chicken Breast'] }],
  ['frozen-poultry', 'frozen_house', FRESH, 'Dari / DouxTender Chicken Breast', 'صدور دجاج', 'Dari / Doux', {}],
  ['frozen-poultry', 'frozen_house', FRESH, 'PERDIX WHOLE CHICKEN', 'بيرديكس دجاج كامل', null, {}],
  // The smoked franks are a frozen pack, though smoked meat is the deli's.
  ['frozen-poultry', 'frozen_house', FRESH, 'Seara Premium Chicken Frnks Smoked 340G', null, 'Seara', {}],
  // The form is one no fresh counter sells.
  ['frozen-poultry', 'frozen_form', FRESH, 'Tanmiah Breaded Chicken Strips / Spicy', 'ستريس دجاج / الحار التنمية', 'Tanmiah',
    { searchText: 'tanmiah breaded chicken strips go zine made from fresh danube fresh chicken poultry' }],
  ['frozen-poultry', 'frozen_form', FRESH, 'Radwa Tender Chicken Breast', 'صدور دجاج طرية رضوى', 'Radwa', { size: '2.5kg' }],
  ['frozen-poultry', 'frozen_form', FRESH, 'Radwa Chicken Breast Filllet', 'صدور دجاج طرية رضوى', 'Radwa', { size: '900g' }],
  ['frozen-poultry', 'frozen_form', FRESH, 'FARM TENDER CHICKEN BREAST', 'صدور دجاج طازجة المزرعة', 'FARM', { size: '2KG' }],
  ['frozen-poultry', 'frozen_form', FRESH, 'Al Watania Chicken Mince', 'الوطنية دجاج مفروم', 'Al Watania', { size: '400gm' }],
  ['frozen-poultry', 'frozen_form', FRESH, 'PRIME CHICKEN/BEEF KUBBA BALLS', 'النخبة اقراص كبة لحم دجاج/بقري', 'PRIME', { size: '900GM' }],
  ['frozen-poultry', 'frozen_form', FRESH, 'SAAD WHOLE CHICKEN', 'دجاج كامل', 'SAAD', { size: '10 x 1000g' }],
  // Ready food that holds chicken is not chicken.
  ['frozen-food', 'frozen_house', FRESH, 'Dari Pasta Tomato / Cheese / Chicken Butter', 'مكرونة الجبنة / مكرونة الطماطم / دجاج بالزبدة داري', 'Dari', {}],

  // --- filed frozen by the store, and fresh --------------------------------------
  ['chicken-poultry', 'by_the_kilo', FROZEN, 'CHICKEN BUTCHER OR JUNIOR BURGER', 'برجر دجاج بوتشر أو صغير', null,
    { searchText: 'سعر ثماري themari price 29 99 الكيلو kilo السعر العادي tamimi market frozen chicken poultry' }],
  ['meat', 'by_the_kilo', 'frozen-meat', 'Brazilian Beef Burger', 'برجر بقري برازيلي', null,
    { searchText: 'برجر بقري برازيلي للكيلو brazilian beef burger per kg hyper panda frozen meat لحوم مجمده' }],
  ['fish', 'by_the_kilo', 'frozen-fish', 'Salmon Fillet/ Steak', 'فيليه/ستيك سلمون', null,
    { searchText: 'salmon fillet steak 300 600g per kg hyper panda frozen fish اسماك مجمده' }],
  ['chicken-poultry', 'chilled_pack', FROZEN, 'ENTAJ CHICKEN SHAWARMA', 'إنتاج شاورما دجاج', 'Entaj', { size: '400g' }],
  ['chicken-poultry', 'chilled_pack', FROZEN, 'WATANIA MARINATED CHKN MANDI SP', 'دواجن الوطنية دجاج مندي حار', 'Watania', { attributes: ['marinated', 'fresh'] }],
  ['chicken-poultry', 'chilled_pack', FROZEN, 'Al Youm Mannitated Whole Chicken Spicy / Curry / Kabria / Mandi 750 gm', null, 'Al Youm / ALROUM', {}],
  // The English name says fresh.
  ['meat', 'says_fresh', 'frozen-meat', 'Haboor Beef burger fresh 400G', 'هابور برجر لحم بقري طازج ٤٠٠غ [٤×١٠٠غ]', 'Haboor', {}],
  ['meat', 'says_fresh', 'frozen-meat', 'Astra Fresh Quail 600Gm', 'سمان أسترا فريش 100 جرام', 'Astra', {}],
  ['chicken-poultry', 'says_fresh', FROZEN, 'watania fresh chicken 1000cm', 'الوطنيه دجاج كامل طازج جم', 'Watania', {}],
  ['fish', 'thawed', 'frozen-fish', 'HALF SHELL MUSSELS DEFROSTED 150GM', 'بلح البحر نصف صدفة مفكوك التجميد ١٥٠ جرام', null, {}],
  // The bag of fresh leaves, the store's own.
  ['vegetables', 'fresh_leaves', 'frozen-fruits-veg', 'MOLOKHIYA', 'ملوخية', null,
    { size: '200 GR', searchText: '4 99 bag كيس ملوخيه 200 غرام molokhiya 200 gr farm المزرعه frozen fruits veg' }],

  // --- rightly filed: nothing moves ------------------------------------------------
  // Thawed goods lie on the fresh counter, frozen once as they were.
  ['meat', null, BUTCHER, null, 'لحم عجل هندي مفروم ومذاب / كيلو', null, { attributes: ['defrost', 'minced'] }],
  ['meat', null, BUTCHER, 'Defrosted Beef Kidney', 'كلى البقر المجمد', null, {}],
  ['fish', null, 'fresh-fish', 'Farmed Prawns Defrosted', 'روبيان مزارع مذاب', null, {}],
  // The fresh line of a frozen house.
  ['chicken-poultry', null, FRESH, 'SADIA FRESH CHICKEN', 'ساديا دجاج طازج', 'SADIA', { attributes: ['fresh'] }],
  ['chicken-poultry', null, FRESH, 'Sadia Chicken', 'ساديا دجاج', 'Sadia', { searchText: 'دجاج طازج فاخر premium fresh chicken net weight 1000g' }],
  // The tile speaks both ways: a chilled liver whose Arabic name was read "frozen",
  // a fresh tray the same.
  ['chicken-poultry', null, FRESH, 'Entaj Chicken Liver', 'كبده دجاج مجمدة إنتاج', 'Entaj', { searchText: 'fresh chicken liver chilled 0 c to 4 c 400 جرام' }],
  ['chicken-poultry', null, FRESH, 'ADDOHA FRESH WHOLE LEGS TRAY', 'الضحى افخاذ كاملة مجمد', 'Addoha', {}],
  // Tanmiah's "tender" is a marinated tray; a cup of chicken stays where it is.
  ['chicken-poultry', null, FRESH, 'Tanmiah Tender Chicken Breast Tandoori / Butter Chicken / BBQ', null, 'Tanmiah', { size: '400g' }],
  ['chicken-poultry', null, FRESH, 'TANMIAH CHICKEN BREAST BONELESS', 'صدور دجاج بدون عظم', 'Tanmiah', { size: '450G' }],
  // "محمده" is no misread "مجمدة": this badge says مبردة, chilled.
  ['meat', null, BUTCHER, 'BABY BEEF BETELLO BONE/IN PKS', 'عجل بتلو بالعظم ب', null,
    { attributes: ['Bone-in'], searchText: 'chilled كيلو 34 95 عجل بتلو بالعظم ب baby beef betello bone in pks محمده prime supermarket meat fresh chilled' }],
  // The store's word for fresh meat stands: the butcher makes burgers too.
  ['meat', null, BUTCHER, 'Haboor Beef Burger', 'برجر لحم بقري هبور', 'Haboor', { size: '400g' }],
  ['meat', null, BUTCHER, null, 'برجر لحم', null, {}],
  ['fish', null, 'fresh-fish', 'NAQUA SEA BASS', null, 'Naqua', {}],
  // Frozen, and the kilo price or the counter word does not undo a printed "frozen".
  ['frozen-poultry', null, FROZEN, 'AL WATANIA FROZEN CHICKEN', 'دواجن الوطنية دجاج مجمدة', 'Al Watania', { size: '10x800g' }],
  ['frozen-poultry', null, FROZEN, 'Frozen Whole Duck', 'بطة كاملة مجمدة', null, { searchText: 'frozen whole duck chilled per kg almadina frozen chicken poultry' }],
  ['frozen-poultry', null, FROZEN, 'Radwa Whole Chicken', 'دجاج رضوى كامل', 'Radwa', { size: '1000g' }],
  ['frozen-fish', null, 'frozen-fish', 'Gourmata Smoked Salmon Per Kg', null, null, {}],
  // Entaj's hearts, a chilled tray the shop froze: it prints "مجمدة" under them.
  ['frozen-poultry', null, FROZEN, 'ENTAJ CHICKEN HEARTS', 'إنتاج قلوب دجاج مجمدة', 'Entaj', { size: '400GM', searchText: 'قلوب دجاج chicken hearts ميرد chilled' }],
  // The Arabic "fresh" is a misreading, or stands beside a "frozen".
  ['frozen-fish', null, 'frozen-fish', 'Zing Fish Fillet', 'سمك طازج زينج', null, {}],
  ['frozen-fish', null, 'frozen-fish', 'FROZEN OR FRESH PEELED SHRIMPS', 'روبيان مقشر محمد أو طازج', null, {}],
  // Fresh was the meat they were made from.
  ['frozen-poultry', null, FROZEN, 'TANMIAH BREADED CHICKEN NUGGETS', 'ناجتس دجاج بالبقسماط، تنمية', 'Tanmiah',
    { size: '350 g', searchText: '100 saudi سعودي مصنوع من دجاج سعودي طازج tanmiah breaded chicken nuggets made from fresh saudi chicken meat themari price 11 99 الحبه each' }],
  // Frozen fruit and vegetables are never sent to the fresh aisle.
  ['frozen-fruits-veg', null, 'frozen-fruits-veg', 'Garden Fresh Green Peas', null, 'Garden Fresh', { searchText: 'garden fresh green peas per kg chilled' }],
  ['frozen-fruits-veg', null, 'frozen-fruits-veg', 'Molokhia', 'ملوخية', null, { size: '400Gm' }],
];

const AISLE_OF = {
  [FRESH]: 'chicken-poultry', [FROZEN]: 'frozen-poultry', [BUTCHER]: 'meat', 'frozen-meat': 'frozen-meat',
  'fresh-fish': 'fish', 'frozen-fish': 'frozen-fish', 'frozen-fruits-veg': 'frozen-fruits-veg',
};
for (const [aisle, why, category, name, nameAr, brand, more] of CARDS) {
  const seen = { name, nameAr, brand, category, ...more };
  const label = `${name || nameAr} (${category})`;
  assert.deepEqual(freshOrFrozen(AISLE_OF[category], seen), { aisle, why }, label);
  // Its own answer is final: asked again, it moves nothing.
  assert.equal(freshOrFrozen(aisle, seen).aisle, aisle, `${label}, asked again`);
  // The classifier files the card there and says why; without a move, no reason.
  const filed = classifyArchivedProduct({ ...seen, source: 'd4d' });
  assert.equal(filed.aisle, aisle, `${label}, through the classifier`);
  assert.equal(filed.movedBecause ?? null, why, `${label}, the reason saved`);
  checks += 4;
}

// --- no store category: a word of the name put the card where it is -----------------
const NO_CATEGORY = [
  ['frozen-poultry', 'Seara Tender Chicken Breast', 'صدور دجاج سيارا', 'Seara', { attributes: ['frozen', 'tender'] }],
  ['frozen-poultry', 'Radwa Ground Chicken', 'دجاج مفروم رضوى', 'Radwa', { attributes: ['Frozen', 'Ground'] }],
  // Kept as fresh guesses until now, or refused as "a flavour".
  ['frozen-poultry', 'Kudu Chicken Bites', 'دجاج كودو', 'Kudu', { attributes: ['frozen'] }],
  ['chicken-poultry', 'Fresh Whole Chicken', 'دجاج كامل طازج', 'Aiyoum', { attributes: ['fresh whole'] }],
  // Fish and meat: the freezer houses, and forms only a freezer sells.
  ['frozen-fish', 'AL KABEER LARGE PRAWNS', 'روبيان كبير', 'Al Kabeer', {}],
  ['frozen-fish', 'Siblou Shrimps Jumbo 400g', null, 'Siblou', {}],
  ['frozen-fish', 'PEELED SHRIMPS (L) 31/40 COUNT', null, null, {}],
  ['fish', 'SHRIMPS SMALL PER KG', null, null, {}],
  ['fish', 'Gourmata Smoked Salmon', 'جورماتا سلمون مدخن', 'Gourmata', { attributes: ['smoked', 'chilled'] }],
  ['frozen-meat', 'Saudi Beef Minced 400g', 'مفروم بقر السعودية', 'Al Anaam', {}],
  // Viva's own mince and a branded burger, both on its chilled page.
  ['meat', 'Beef Mince', 'لحم بقر مفروم', null, { size: '400g' }],
  ['meat', 'Al Tarouti Beef Burger/ Kabab', 'التاروتي برجر لحم/ كباب لحم', 'Al Tarouti', { attributes: ['Beef', 'Saudi Made', 'Chilled'] }],
  ['frozen-meat', 'Al Tarouti Beef Burger/ Kabab', 'التاروتي برجر لحم/ كباب لحم', 'Al Tarouti', {}],
  // One word of the name hides the product.
  ['frozen-food', 'Alkabeer Kiri Cheese Samosas 240gr', 'سمبوسة جبنة كيري', 'Al Kabeer', {}],
  ['frozen-food', 'Frostkrone Mozzarella Sticks mit Red Pepper Dip', 'أصابع الموزاريلا', 'Frostkrone', {}],
  ['frozen-food', 'Giovanni Mini Pizza 3 Cheese', 'ميني بيتزا 3 جبن', 'Giovanni', {}],
  ['frozen-food', 'LEDUC BATTERED ONION RINGS 1 KG', 'حلقات بصل', 'Leduc', {}],
  ['frozen-food', 'Sunbulah Plain/Asian/Onion Paratha', 'براتا السنبلة', 'Sunbulah', {}],
  ['frozen-fruits-veg', 'SADIA FROZEN SWEET CORN 450GR', 'ذرة حلوة', 'Sadia', {}],
  ['vegetables', 'Mixed Vegetable Tray', 'طبق خضار مشكل', null, { size: '500g' }],
  ['vegetables', 'Chili Tray', 'فلفل حار طبق', null, {}],
  ['spices', 'Fried Onion', 'بصل مقلي', 'Onion Dehydration', { size: '400g' }],
  ['deli', 'Marinated Mix Cold Cuts With Olive Spicy Per Kg', null, null, {}],
  ['frozen-poultry', 'Sadia Chicken Burger', 'دجاج ساديا', 'Sadia', {}],
  ['frozen-poultry', 'AMERICANA Chicken Fries 400G', 'أميركانا فريز الدجاج - 400جم', 'AMERICANA', {}],
  ['frozen-poultry', 'AMERICANA CHICKEN AIR FRYER STRIPS REGULAR / ZINGZ 700GR', 'أمريكانا ستريس الدجاج بالمقلاة الهوائية العادية / زينغز 700 غرام', 'AMERICANA', {}],
  ['frozen-poultry', 'BUTTER BALL WHOLE TURKEY', 'ديك رومي كامل باتر بول', 'Butter Ball', {}],
  // Shawarma is the maker's: Seara's is frozen, Entaj's chilled, a 2.5 kg bag frozen.
  ['frozen-poultry', 'SEARA CHICKEN SHAWARMA 600G', 'سيارا شاورما دجاج (600 غم)', 'SEARA', {}],
  ['chicken-poultry', 'ENTAJ CHICKEN SHAWARMA 400G', 'إنتاج شاورما دجاج (400 غم)', 'ENTAJ', {}],
  ['frozen-poultry', 'PRIME CHICKEN SHAWARMA 2.5KG', 'النخبة شاورما دجاج ٢.٥ كيلو', 'PRIME', {}],
  ['frozen-food', 'McCain Straight Cut Fries', 'ماكين بطاطس مقلية ٢.٥ كجم', 'McCain', {}],
  ['frozen-food', 'Al Kabeer Spicy Tortilla Wraps 875gm', 'الكبير لفائف التورتيلا', 'Al Kabeer', {}],
  ['frozen-fruits-veg', 'Dari Squash Cubes 400g', 'مكعبات قرع داري', 'Dari', {}],
  ['frozen-fruits-veg', 'SUNBULAH STRAWBERRY 800GR', 'السنبلة فراولة', 'Sunbulah', {}],
  // Okra, molokhia and tapioca are "frozen" to the word list, and by the kilo fresh.
  ['frozen-fruits-veg', 'OKRA', 'بامية', null, {}],
  ['vegetables', 'OKRA', 'باذنجان', null, { searchText: 'okra kg كيلو' }],
  ['vegetables', 'OKRA HINDI', 'بامية هندية', null, { searchText: 'okra hindi بامية هندية كيلو kilo' }],
  ['vegetables', "LADY'S FINGER (BHINDI), INDIA", 'بامية، الهند', null, {}],
  ['vegetables', 'Lady Finger Per Kg', 'باذنجان سيدات لكل كيلوغرام', null, {}],
  ['vegetables', 'Tapioca Per Kg', 'تايوكا سربلانكي', null, {}],
  ['vegetables', 'MOLOKHIA GREEN BUNCH', 'مطوحية خضراء', null, { searchText: 'molokhia green bunch per bunch للحزمه' }],
  ['vegetables', 'Growmark Tomato Tray Pack', 'صحن طماطم', 'Growmark', {}],
  ['vegetables', 'WHITE MUSHROOM, 250 GRAMS, OMAN', 'فطر أبيض، 250 جرام، عمان', null, {}],
  ['vegetables', 'Sweet Corn Per Kg', 'ذرة حلوة للكيلو', null, {}],
  ['vegetables', 'Ginger China 1kg', 'زنجبيل صيني 1 كغ', null, {}],
  ['fruits', 'Growmark Premium Peach Tray Pack', 'جرو مارك خوخ صحن فلين', 'Growmark', {}],
  ['fruits', 'Mango molokhia', 'مانجو ملكية', null, {}],
  ['fish', 'Tuna White/Kg', 'سمك تونة أبيض / كيلو', null, {}],
  ['fish', 'Tuna White Kg', 'لكل كجم', null, {}],
  // …and what only looks like one of those.
  ['frozen-poultry', 'Tanmia BREADED CHICKEN NUGGETS! 100% SAUDI Made from FRESH Saudi Chicken Meat VEGGIE COATING', 'التنمية ناجتس الدجاج بالبقسماط (بلس) 600 جرام', 'Tanmia', {}],
  ['pulses-grains', 'Green Peas /Kg', 'الازالة الخضراء / كجم', null, {}],
  ['canned-food', 'Dari Beans with Tomatoes', 'داري فاصوليا بالطماطم', 'Dari', {}],
  ['canned-food', 'LUPIN BEANS (KG)', 'ترمس حب (كغم)', null, {}],
  ['canned-food', 'CHTOURA GARDEN MUSHROOM WHITE 425GM', null, 'Chtoura Garden', {}],
  ['canned-food', 'Mixed Vegetables Salad (Per Kg)', 'سلطة خضار مشكلة (لكيلو)', null, {}],
  ['biscuits', 'Corn Crackers Assorted Per Kg', 'مقرمشات الذرة متنوعة للكيلو', null, {}],
  ['biscuits', 'FORNO BONOMI REGULAR OR CACAO LADY FINGER, 200 GRAMS', 'فورنو بونومي عادي أو بالكاكاو', 'FORNO BONOMI', {}],
  ['kitchen-dining', 'Cf Samosa Strainer Wooden Hand 16Cm', 'مصفاة سمبوسة', null, {}],
  ['chicken-poultry', 'CHICKEN CHUKKA PARATHA 2 PC COMBO', null, null, {}],
];
for (const [aisle, name, nameAr, brand, more] of NO_CATEGORY) {
  const filed = classifyArchivedProduct({ name, nameAr, brand, category: null, source: 'd4d', ...more });
  assert.equal(filed.status === 'classified' ? filed.aisle : 'review', aisle, `${name} (no category)`);
  checks += 1;
}

// A store's wrong department for goods that are never frozen.
for (const [aisle, name, category] of [
  ['bread', 'Yaumi Tortilla Wrap', 'other-frozen-food'],
  ['bread', 'MISSION ORIGINAL WRAPS 320 GR / 378 GR', 'other-frozen-food'],
  ['bread', 'Sunbulah Plain Tortilla Bread (240g)', 'other-frozen-food'],
  ['spices', 'SOLO DRY MOLOKHIA', 'frozen-fruits-veg'],
  ['dates-dried-fruits', 'almehbaj dried cranberry 250g', 'frozen-fruits-veg'],
  ['chips-snacks', 'Beef Jerky Peppered', 'frozen-meat'],
  ['frozen-food', 'Tortilla Chips Chicken Bake', 'other-frozen-food'],
  ['frozen-food', 'Al Kabeer Spicy Tortilla Wraps 875gm', 'other-frozen-food'],
]) {
  assert.equal(classifyArchivedProduct({ name, category, source: 'd4d' }).aisle, aisle, name);
  checks += 1;
}

// A person looked at the picture: that answer stands, whatever the words say.
{
  const steak = classifyArchivedProduct({ id: 'hyperpanda:central:d4d:103854647', name: 'Steak', nameAr: 'ستيك', category: FRESH, source: 'd4d' });
  assert.deepEqual([steak.aisle, steak.source], ['fish', 'image_review'], 'salmon steaks filed as chicken');
  checks += 1;
}

// --- what counts as printed on the tile ----------------------------------------------
{
  const tile = 'سعر themari price 29 99 broasted chicken tamimi market ';
  const slug = 'frozen chicken poultry';
  assert.equal(printedText(`${tile}${slug} دجاج مجمد`, FROZEN), tile.trimEnd(), "the category's own words are not the tile's");
  assert.equal(printedText(`${tile}fresh chicken pou`, FRESH), tile, 'the column is cut at 600 characters, inside the slug too');
  assert.equal(printedText(tile, FRESH), tile, 'cut before the slug: all of it is the tile');
  assert.equal(printedText(`${tile}${slug}`, null), `${tile}${slug}`, 'no category, nothing to cut');
  assert.equal(printedText(null, FRESH), '');
  // A name that uses the category's words is the tile's: the slug is the one its translations follow.
  assert.equal(printedText('fresh fish fillet lulu fresh fish سمك طازج', 'fresh-fish'), 'fresh fish fillet lulu');
  checks += 6;
}

// Other aisles are not its business.
for (const aisle of ['deli', 'cheese-cream', 'ice-cream', 'frozen-food', 'other']) {
  assert.deepEqual(freshOrFrozen(aisle, { name: 'Frozen Chicken', category: FROZEN }), { aisle, why: null });
  checks += 1;
}

console.log(`fresh or frozen: ${checks} checks passed`);
