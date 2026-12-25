// offers/printedName.test.mjs — the name printed under the picture, where the
// shop's own labels or notices stand first. Every text is a real tile of the
// December 2026 flyers (those of several lines put back into lines from the
// stored text). Run: node src/offers/printedName.test.mjs
import assert from 'node:assert/strict';
import { deriveNames } from './contract.js';
import { productWords } from './printedName.js';
import { deriveIdentity } from '../priceHistory.js';

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
    process.exitCode = 1;
  }
}

const TAMIMI = ['Tamimi Market', 'أسواق التميمي'];
const tamimi = (line) => deriveNames(`${line}\ntamimi market\nأسواق التميمي\n`, TAMIMI);
const idOf = (names, store = 'tamimi') => deriveIdentity({ store, region: 'central', ...names })?.id ?? null;

const LAMB = 'سعر ثماری themari price 49.99 الكيلو kilo السعر العادي # 69.95 reg . price لحم غنم نيوزيلاندي ، أصناف متنوعة new zealand lamb , assorted cuts';
const BEEF = 'سعر ثماری themari price 49.99 الكيلو kilo السعر العادي # 69.95 reg . price لحم غنم نيوزيلاندي ، أصناف متنوعة brazilian beef , assorted cuts تسوق الآن shop now';
const COLLIERS = 'حسب اختيارك . your choice سعر ثماری themari price 4.80 grams 100 جرام 7.20 السعر العادي reg . price جبن شيدر خفيف ملون أو أبيض ، كوليرز ، المملكة المتحدة colliers mild color or white cheddar cheese , uk';
const AVONMORE = 'حسب اختيارك . your choice سعر ثماری themari price 4.80 grams 100 جرام السعر العادي # 7.40 reg . price avenmore cherg cheese cvonmor جبن شيدر ملون أو أبيض ، آفونمور . أيرلندا avonmore colour or white cheddar , ireland';
const RICE = '35 % خصم off الوليمة alwalimah سعر ثماری ستايل style themari price 59.99 الحبة each 91.95 السعر العادي reg . price أرز مزة بسمتي حية طويلة sella basmati rice long grain style الوزن الصافي ١٠ net weight 10ko أرز بسمتي سيلا ، الوليمة ستايل ١٠ كيلو alwalima style sella basmati rice , 10 kilos';

test('Tamimi: a tile is named by its printed name, not by the price labels', () => {
  assert.deepEqual(tamimi(LAMB), { name: 'new zealand lamb assorted cuts', nameAr: 'لحم غنم نيوزيلاندي اصناف متنوعه' });
  assert.equal(tamimi(BEEF).name, 'brazilian beef assorted cuts'); // not "shop now"
  assert.equal(tamimi(COLLIERS).name, 'colliers mild color or white cheddar cheese uk');
  assert.equal(tamimi(AVONMORE).name, 'avonmore colour or white cheddar ireland');
});

test('Tamimi: products at one price do not share a price id; one product keeps its own', () => {
  assert.notEqual(idOf(tamimi(LAMB)), idOf(tamimi(BEEF)));
  assert.notEqual(idOf(tamimi(COLLIERS)), idOf(tamimi(AVONMORE)));
  // Next flyer, another price and another word on the package.
  const next = RICE.replace('59.99', '54.99').replace('91.95', '89.95').replace('35 % خصم off', '');
  assert.equal(idOf(tamimi(RICE)), idOf(tamimi(next)));
  // Another pack size is another product.
  assert.notEqual(idOf(tamimi(RICE)), idOf(tamimi(RICE.replace('١٠ كيلو', '٥ كيلو').replace('10 kilos', '5 kilos'))));
});

test('Tamimi: the printed name is found when the price labels come last', () => {
  assert.deepEqual(
    tamimi('4 حبات pcs nestle game nestle at nestle have a real have a tas شوكولاتة ٤ أصابع كيت كات ٣٦.٥ جرام kitkat 4 - finger , 36.5 grams 業 سعر ثماری themari price 9.99 17.00 السعر العادي reg . price'),
    { name: 'kitkat 4 finger 36.5 grams', nameAr: 'شوكولاته 4 اصابع كيت كات 36.5 جرام' },
  );
});

test('the size stays in the name: packs, decimals, Persian digits', () => {
  assert.equal(tamimi(RICE).name, 'alwalima style sella basmati rice 10 kilos');
  assert.equal(
    tamimi('4 * nestle doooo سعر ثماری chunky nestle ch themari price 11.99 العبوة pack # 17.95 السعر العادي reg . price كيت كات تشانكي ، ٤٠x٤ جرام kitkat chunky , 4 x 40 grams').name,
    'kitkat chunky 4 x 40 grams',
  );
  assert.deepEqual(
    tamimi('سعر ثماري themari price rn ur 5.99 11.00 السعر العادي reg . price نشاء الذرة ، رياض فود ، ۱۰۰ أو ٤٠٠ جرام riyadh food corn flour , 100 grams or 400 grams'),
    { name: 'riyadh food corn flour 100 grams or 400 grams', nameAr: 'نشاء الذره رياض فود 100 او 400 جرام' },
  );
});

test('a brand that is also a shop word stays: Tamara dates, St Dalfour', () => {
  assert.equal(
    tamimi('خضري khodari tamara أسواق مختارة | selected stores سعر ثماری themari price 16.99 الحبة each 31.50 السعر العادي reg . price تمر خضري ، تمارا ، ۸۰۰ جرام tamara khodari date , 800 grams').name,
    'tamara khodari date 800 grams',
  );
  assert.equal(
    tamimi('net wt 10 oz ( 2840 سعر ثماری اكه الأربعة كهة themari price 18.99 الحبة each السعر العادي 30.95 regprice مربى ، أصناف متنوعة ، سان دالفور ، ٢٨٤ جرام st . dalfour jam , assorted items , 284 grams').name,
    'st dalfour jam assorted items 284 grams',
  );
});

test('a notice where the name should be gives way to the printed name', () => {
  for (const [line, name, nameAr] of [
    // Almadina: the app holders' offer
    ["عروض حاملي تطبيق مرجبا marhaba app holder's offer قطعة واحدة لكل عميل 1 piece per customer ال أيام فقط only quaker - >>> est 1877 ccc- 10.95 # 3.95 eoats 50 رقائق شوفان na ne fiocchi d'avena 500 غرام ٥٠٠ جم كويكر شوفان أبيض quaker white oats 500g",
      'quaker white oats 500g', 'غرام 500 جم كويكر شوفان ابيض'],
    // Othaim: the card holders' quantity
    ['حصرياً كمية محددة لكل عميل العملاء اكتساب specific quantity per customer or sofy gentle to skin خصم sol 54 % olive 56 للحية 56pcs each 56 34.99 15.99 فوط صحية سوفي بزيت الزيتون sofy pads olive oil large regular',
      'sofy pads olive oil large regular', 'فوط صحيه سوفي بزيت الزيتون'],
    // Nesto: how to pay, and the sentence printed under every phone
    ['55 inch samsung # 2059 now 1749 tamara tabby monthly payment installment 437.25 crystal uhd فقط لحاملين بطاقة انعام only for inaam card holders inaam inmam nest # 1599 تلفزيون سامسونج ذكي ٤k مقاس ٥٥ بوصة samsung 4k smart tv 55in ua55u8000fuxzn',
      'samsung 4k smart tv 55in ua55u8000fuxzn', 'مقاس 55 بوصه'],
    ['2pc فقط الحاملين بطاقة العام # 2.50 3 now only for cards 5 رول برياسو priyaso roll',
      'priyaso roll', 'رول برياسو'],
    ['m motorola 4gb 64 gb ram storage • 5200mah .6.88 " screen 8 mp front camera • back camera 50 mp - network 4g thu apr 23 11:35 best seller # now 499 موتوريلا جي ٦ motorola g06',
      'motorola g06', 'موتوريلا جي 6'],
    // Lulu: the "happiness price", and an offer of a few days
    ['h سعر سعادة happiness price goody original mayonnaise 31.95 # 19.99 قودي مايونيز أصلي ٩٤٦ مل goody mayonnaise original 946ml',
      'goody mayonnaise original 946ml', 'قودي مايونيز اصلي 946 مل'],
    ['٢٦,٢٥,٢٤,٢٣ ديسمبر 4 23,24,25,26 december أيام فقط سمك كورا للكيلو days only cora fish per kg 24.95 $ 16.95',
      'cora fish per kg', 'سمك كورا للكيلو'],
    // Carrefour: a branch without the offer
    ['super deal متوفر أيضا also available * 64.99 4-5 69.99 5-6 89.99 fillet 79.99 steak # 59.99 promotion not available in al - quds store العرض غير متوفر في متجر القدس salmon fish norway 2-3 - per kg سمك سلمون ترويجي ٢-٣ - بالكيلو',
      'salmon fish norway 2 3 per kg', 'سمك سلمون ترويجي 2 3 بالكيلو'],
  ]) assert.deepEqual(deriveNames(line), { name, nameAr }, line.slice(0, 40));
});

test('every other name stays exactly as it was, so its price history goes on', () => {
  for (const [line, name, nameAr] of [
    ['honor 11.45 inch 8gb ram 4g " # 1199 now 899 1999 now 799 اونور باد اكسو أي honor pad x9a',
      null, 'honor inch 8gb ram 4g now now اونور باد اكسو اي honor pad x9a'],
    ['wajah bahar , rasa tetap hebat nescafe . 3in1 original aromatic & balanced ( 26.95 nescafe 3in1 original nescafe 25 racampur / premix coffee 14.95 الى نسكافيه ٣ في ١ أصلي ١٨٢٥ جرام nescafe 3 in 1 original 25x18gm',
      null, 'wajah bahar rasa tetap hebat nescafe 3in1 original aromatic balanced nescafe…'],
    // A notice beside enough of the product's own words.
    ['samsung samsung tabby tamara motion xcelerator 120hz # 1450 11999- # 5799 سامسونج شاشة تلفزيون يو إتش دي ٩٨ بوصة samsung uhd tv ua98u9000huxsa 98inch 4k uhd smart usb tv',
      null, 'samsung samsung tabby tamara motion xcelerator 120hz سامسونج شاشه تلفزيون يو…'],
  ]) assert.deepEqual(deriveNames(line), { name, nameAr }, line.slice(0, 40));
  assert.deepEqual(deriveNames('casc\nفاين مناديل للجيب ١٠ حبات\n2.50'), { name: null, nameAr: 'فاين مناديل للجيب حبات' });
  assert.deepEqual(deriveNames('100\n19.95'), { name: null, nameAr: null });
});

test('several lines: a line of only the shop\'s words is no name while another names the product', () => {
  const shampoo = deriveNames('2 pcs\nhead shoulders anti dandruff shampoo\nقطعتين لكل عميل في اليوم بهذا السفر\nper customer per day at this price\n8.99');
  assert.deepEqual(shampoo, { name: 'head shoulders anti dandruff shampoo', nameAr: null });
  const honor = deriveNames('honor\nhonor x9es\n5g\n1499\n256 gb rom\n8 8 gb ram\n8560 battery');
  const infinix = deriveNames('infinix note edge\n5g\n949\n256 gb rom\n8 8 gb ram\n6150 battery');
  assert.deepEqual([honor.name, infinix.name], ['honor x9es', 'infinix note edge']);
});

test('a tile with nothing else keeps its name, but such a name makes no price id', () => {
  const notice = deriveNames('per customer per day at this price\n8.99');
  assert.equal(notice.name, 'per customer per day at this price');
  assert.equal(idOf(notice), null);
  for (const name of ['assorted per kg', 'gb ram', 'dec 9th to 12th', 'special promotion 250gr free']) {
    assert.equal(productWords(name).size, 0, name);
    assert.equal(idOf({ name, nameAr: null }), null, name);
  }
  for (const name of ['motorola g06', 'banana per kg', '7up 330ml can']) assert.ok(idOf({ name, nameAr: null }), name);
});

if (!process.exitCode) console.log(`printedName: ${passed} tests passed`);
