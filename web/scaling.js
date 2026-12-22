// Servings scaling for amount lines. Pure functions, no DOM.
//
// Only a clearly parsed LEADING quantity is ever changed. Anything else in the
// line (a can size, a descriptive percentage, "plus a splash") stays exactly
// as written. A line that cannot be scaled safely is returned verbatim with a
// reason: never guess a quantity. Instruction text is never scaled; callers
// show "Numbers in this text are for N servings." instead (textHasNumbers).

export const SERVINGS_MIN=1,SERVINGS_MAX=12;

const UNICODE={'½':1/2,'⅓':1/3,'⅔':2/3,'¼':1/4,'¾':3/4,'⅛':1/8,'⅜':3/8,'⅝':5/8,'⅞':7/8};
const UF='½⅓⅔¼¾⅛⅜⅝⅞';
// Mixed numbers first ("1 1/2", "1½"), then fractions, decimals, integers.
const NUM=`(?:\\d+\\s+\\d+/\\d+|\\d+\\s*[${UF}]|\\d+/\\d+|\\d+(?:\\.\\d+)?|[${UF}])`;
const LEADING=new RegExp(`^(${NUM})(?:(\\s*[–-]\\s*|\\s+to\\s+)(${NUM}))?(?![\\d/.${UF}])`);

function numberValue(token){
  const text=token.trim();
  let match=text.match(/^(\d+)\s+(\d+)\/(\d+)$/);
  if(match)return Number(match[3])?Number(match[1])+Number(match[2])/Number(match[3]):NaN;
  match=text.match(new RegExp(`^(\\d+)\\s*([${UF}])$`));
  if(match)return Number(match[1])+UNICODE[match[2]];
  match=text.match(/^(\d+)\/(\d+)$/);
  if(match)return Number(match[2])?Number(match[1])/Number(match[2]):NaN;
  if(UNICODE[text]!==undefined)return UNICODE[text];
  return /^\d+(?:\.\d+)?$/.test(text)?Number(text):NaN;
}
const whole=value=>Math.abs(value-Math.round(value))<1e-9;

// Units, matched right after the number. `kind` decides the rounding.
const UNITS=[
  ['spoon',/^(?:tsp|teaspoons?|tbsp|tbs|tablespoons?|cups?)\b\.?/i],
  ['metric',/^(?:g|grams?|ml|mL|millilit(?:re|er)s?)\b/],
  ['metric-large',/^(?:kg|kilograms?|l|L|lit(?:re|er)s?)\b/],
  ['ounce',/^(?:fl\.?\s*oz|oz|ounces?)\b\.?/i],
  ['pound',/^(?:lbs?|pounds?)\b\.?/i],
  ['volume-us',/^(?:pints?|quarts?|gallons?)\b/i],
  // Whole things counted by a container or piece word.
  ['count-unit',/^(?:cans?|tins?|jars?|packets?|packs?|bags?|box(?:es)?|bottles?|cloves?|pieces?|knobs?|bunch(?:es)?|sheets?|sticks?|slices?|heads?|sprigs?|stalks?|handfuls?|fillets?)\b/i],
];
const CONTAINER=/^(?:cans?|tins?|jars?|packets?|packs?|bags?|box(?:es)?|bottles?)$/i;
// Never scaled: say why.
const NEVER=[
  ['pinch-dash',/^(?:pinch(?:es)?|dash(?:es)?|splash(?:es)?|drizzle|sprinkle|smidgen)\b/i],
  ['size',/^(?:cm|mm|in\b\.?|inch(?:es)?|-inch|")/i],
  ['time',/^(?:s|secs?|seconds?|mins?|minutes?|hrs?|hours?|h)\b/i],
  ['temperature',/^(?:°|degrees?\b)/i],
  ['percentage',/^%/],
];

// Whole-line refusals, checked before anything is parsed.
const LINE_RULES=[
  ['temperature',/°|\bdegrees?\b/i],
  ['time',/\b\d+(?:\s*[–-]\s*\d+)?\s*(?:secs?|seconds?|mins?|minutes?|hrs?|hours?)\b/i],
  ['size',/\b\d+(?:\.\d+)?\s*(?:cm|mm|-inch|inch(?:es)?)\b/i],
  ['to-taste',/^[^\d½⅓⅔¼¾⅛]*\bto (?:taste|serve)\b/i],
  ['as-needed',/^[^\d½⅓⅔¼¾⅛]*\b(?:as|if) needed\b/i],
  // A portion of something made earlier (batter per crêpe or mould, a strip
  // of filling): its size is set by the pan or the plate, not by the batch,
  // so it stays as written. Reserved dressing is NOT a portion: a bigger
  // batch reserves more.
  ['per-portion',/\b(?:per(?!\s+\d)|each|batter|strips?)\b/i],
];

export const REASON_TEXT={
  'to-taste':'to taste',
  'as-needed':'as needed',
  'pinch-dash':'a pinch or dash',
  'temperature':'a temperature',
  'time':'a time',
  'size':'a size',
  'percentage':'a percentage',
  'per-portion':'a per-portion amount',
  'no-leading-quantity':'no amount to scale',
  'other-numbers':'other numbers in this line',
};

// Rounding grids: fractions a cook can actually measure. Spoons: ⅛ ¼ ½ ¾ tsp,
// ½ tbsp, and ¼ ⅓ ½ ⅔ ¾ cup (⅛ cup is 2 tbsp). When the nearest grid value is
// more than 10% off, the amount is shown one unit down (cup → tbsp → tsp,
// lb → oz) instead, so a scaled amount never snaps back to the recipe's own
// number while a finer measure exists. Ties go the way the servings moved.
const SPOON={
  cup:{grid:[0,1/8,1/4,1/3,1/2,2/3,3/4],down:'tbsp',per:16},
  tbsp:{grid:[0,1/2],down:'tsp',per:3},
  tsp:{grid:[0,1/8,1/4,1/2,3/4],down:null,per:1},
};
const QUARTERS=[0,1/4,1/2,3/4];
const COUNT_GRID=[0,1/8,1/4,1/3,1/2,2/3,3/4];
const KITCHEN_GRID=[0,1/8,1/4,1/3,1/2,2/3,3/4];
const spoonClass=word=>/^cups?$/i.test(word)?'cup':/^(?:tbsp|tbs|tablespoons?)\.?$/i.test(word)?'tbsp':'tsp';
const TOO_FAR=.1;
function snap(value,grid,direction,up=false){
  const base=Math.floor(value+1e-9),rest=value-base,options=[...grid,1];
  let best=options[0];
  if(up)best=options.find(option=>option>=rest-1e-9);
  else{
    let error=Infinity;
    for(const option of options){
      const off=Math.abs(rest-option);
      if(off<error-1e-9||(Math.abs(off-error)<=1e-9&&(direction>0?option>best:option<best))){best=option;error=off;}
    }
  }
  const smallest=grid.find(option=>option>0)??1;
  return Math.max(smallest,base+best);
}
const FRACTION_TEXT=[[1/8,'⅛'],[1/4,'¼'],[1/3,'⅓'],[1/2,'½'],[2/3,'⅔'],[3/4,'¾']];
const trimDecimal=value=>String(Number(value.toFixed(2)));
function fractionText(value){
  const units=Math.floor(value+1e-9),rest=value-units;
  if(rest<1e-9)return String(units);
  const fraction=FRACTION_TEXT.find(([part])=>Math.abs(part-rest)<1e-6);
  return fraction?`${units||''}${fraction[1]}`:trimDecimal(value);
}
const off=(shown,exact)=>Math.abs(shown-exact)/exact;
// Grams and ml: nearest 0.5 below 10, nearest 1 below 100, nearest 5 above.
const metricStep=value=>value<10?.5:value<100?1:5;
const roundStep=(value,step)=>Math.max(step,Math.round(value/step)*step);
const ounceRound=value=>value<10?snap(value,QUARTERS,1):Math.max(1,Math.round(value));

// One scaled quantity (with its optional range end) in a measure a cook can
// use. Returns the numbers in the unit shown, the unit word to show when it
// changed (canonical: tsp, tbsp, cup, oz, lb, kg, l), and whether any shown
// number differs from the exact product (rounded: shown with ≈).
function measure(kind,unitWord,low,high,factor,countWhole){
  const direction=factor>1?1:-1,exactLow=low*factor,exactHigh=high===null?null:high*factor;
  let scale=1,word=null,a,b=null,text=value=>fractionText(value);
  if(kind==='spoon'){
    let unit=spoonClass(unitWord);
    const start=unit;
    if(unit==='cup'&&exactLow<.25){unit='tbsp';scale=16;}
    if(unit==='tbsp'&&exactLow*scale<.5){unit='tsp';scale*=3;}
    for(;;){
      a=snap(exactLow*scale,SPOON[unit].grid,direction);
      if(off(a,exactLow*scale)>TOO_FAR&&SPOON[unit].down){scale*=SPOON[unit].per;unit=SPOON[unit].down;continue;}
      break;
    }
    if(exactHigh!==null)b=snap(exactHigh*scale,SPOON[unit].grid,direction);
    else{
      // Exact steps up: 6 tsp is 2 tbsp, 12 tbsp is ¾ cup.
      if(unit==='tsp'&&a>=3-1e-9&&whole(a/1.5)){a/=3;scale/=3;unit='tbsp';}
      if(unit==='tbsp'&&a>=4-1e-9&&whole(a/4)){a/=16;scale/=16;unit='cup';}
    }
    if(unit!==start)word=unit;
  }else if(kind==='pound'){
    a=snap(exactLow,QUARTERS,direction);
    if(exactHigh!==null)b=snap(exactHigh,QUARTERS,direction);
    else if(off(a,exactLow)>TOO_FAR){scale=16;a=ounceRound(exactLow*16);word='oz';}
  }else if(kind==='ounce'){
    a=ounceRound(exactLow);
    if(exactHigh!==null)b=ounceRound(exactHigh);
    else if(a>=16&&whole(a/4)){a/=16;scale=1/16;word='lb';}
  }else if(kind==='metric'){
    const step=metricStep(exactLow);
    a=roundStep(exactLow,step);text=trimDecimal;
    if(exactHigh!==null)b=roundStep(exactHigh,step);
    else if(a>=1000&&whole(a/100)){a/=1000;scale=1/1000;word=/^m/i.test(unitWord)?'l':'kg';}
  }else if(kind==='metric-large'){
    const step=exactLow<10?.1:1;text=trimDecimal;
    a=roundStep(exactLow,step);if(exactHigh!==null)b=roundStep(exactHigh,step);
  }else if(kind==='count'&&countWhole){
    // Whole things (eggs, cans, cloves) round UP to whole things.
    a=Math.max(1,Math.ceil(exactLow-1e-9));if(exactHigh!==null)b=Math.max(1,Math.ceil(exactHigh-1e-9));
  }else if(kind==='count'){
    // A part of something (⅓ cucumber) rounds UP to a kitchen fraction too.
    a=snap(exactLow,COUNT_GRID,1,true);if(exactHigh!==null)b=snap(exactHigh,COUNT_GRID,1,true);
  }else{
    a=snap(exactLow,KITCHEN_GRID,direction);if(exactHigh!==null)b=snap(exactHigh,KITCHEN_GRID,direction);
  }
  const rounded=off(a,exactLow*scale)>1e-6||(b!==null&&off(b,exactHigh*scale)>1e-6);
  return {a,b,text,word,rounded,many:(b??a)>1+1e-9,wasMany:(high??low)>1+1e-9};
}

// Plural words for counted things and word units. Only the plurality changes.
const INVARIANT=new Set(['fruit','fish','salmon','tofu','feta','spinach','rice','garlic','deer','sheep','shrimp','tbsp','tsp','tbs','oz','g','ml','kg','l','lb']);
function withCase(word,model){return model[0]===model[0].toUpperCase()&&model[0]!==model[0].toLowerCase()?word[0].toUpperCase()+word.slice(1):word;}
function plural(word){
  const lower=word.toLowerCase();
  if(INVARIANT.has(lower)||/s$/.test(lower)&&!/(?:ss|us)$/.test(lower))return word;
  if(lower==='leaf'||lower==='half'||lower==='loaf')return withCase(lower.replace(/f$/,'ves'),word);
  if(/[^aeiou]y$/.test(lower))return word.slice(0,-1)+'ies';
  if(/(?:s|sh|ch|x|z)$/.test(lower)||/(?:tomato|potato)$/.test(lower))return word+'es';
  return word+'s';
}
function singular(word){
  const lower=word.toLowerCase();
  if(INVARIANT.has(lower)||!/s$/.test(lower)||/(?:ss|us)$/.test(lower))return word;
  if(['leaves','halves','loaves'].includes(lower))return word.slice(0,-3)+'f';
  if(lower==='lbs')return word.slice(0,-1);
  if(/ies$/.test(lower))return word.slice(0,-3)+'y';
  if(/(?:ss|sh|ch|x|z)es$/.test(lower)||/(?:tomato|potato)es$/.test(lower))return word.slice(0,-2);
  return word.slice(0,-1);
}
const inflect=(word,many)=>many?plural(word):singular(word);

function verbatim(text,reason){return {text,original:text,scaled:false,rounded:false,reason};}

// The noun a count applies to: the last word before a comma, colon, bracket or
// a joining word ("in oil", "for serving").
function inflectNoun(rest,many){
  const stop=rest.search(/[,;:(]|\s(?:for|in|with|or|and|to|from|plus)\s/);
  const phrase=stop===-1?rest:rest.slice(0,stop);
  const match=phrase.match(/([A-Za-zÀ-ÿ'-]+)(\s*)$/);
  if(!match)return rest;
  const at=phrase.length-match[0].length;
  return rest.slice(0,at)+inflect(match[1],many)+match[2]+rest.slice(phrase.length);
}

// "double cream" and "single cream" are names, not numbers.
const NUMBER_WORDS=/\d|[½⅓⅔¼¾⅛⅜⅝⅞]|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|half|halves|dozen|twice|third|quarter)\b/i;

// Text for a measured result: its numbers, then the unit word (inflected for
// the new number when the recipe's own word is used).
function quantityText(result,separator){
  const low=result.text(result.a),high=result.b===null?null:result.text(result.b);
  return high!==null&&high!==low?`${low}${separator}${high}`:low;
}
function unitWordFor(result,unitWord,kind){
  if(result.word)return result.word==='cup'&&result.many?'cups':result.word;
  if(!unitWord||result.many===result.wasMany)return unitWord;
  if(kind==='count-unit'||/^lbs?$/i.test(unitWord)||/^[a-z]{3,}/i.test(unitWord)&&!/^(?:tbsp|tbs)$/i.test(unitWord))return inflect(unitWord,result.many);
  return unitWord;
}

function unitAt(rest){
  const spaced=rest.match(/^(\s*)/)[1],after=rest.slice(spaced.length);
  for(const [reason,pattern] of NEVER)if(pattern.test(after))return {never:reason};
  for(const [kind,pattern] of UNITS){const found=after.match(pattern);if(found)return {kind,word:found[0],spaced,after:after.slice(found[0].length)};}
  return null;
}

// Units whose amounts belong to the batch and scale with it.
const MEASURED=new Set(['spoon','metric','metric-large','ounce','pound','volume-us']);
// "(source note: 3 per 4 servings)": a ratio, true at any batch size.
const RATIO=/(\([^()]*\bper\s+\d+\s+(?:servings?|people|portions?)\b[^()]*\))/i;
const OTHER_QUANTITY=`(^|[^A-Za-z0-9/.${UF}])(${NUM})(?:(\\s*[–-]\\s*|\\s+to\\s+)(${NUM}))?(?![\\d/.${UF}])`;

// Every other quantity in the rest of a line ("plus 1 tbsp", "(2 1/2 cups)",
// "; 1 tbsp for pasta", "1 tsp juice and 1 tsp zest") scales by the same
// rules when it is a measured amount. A descriptive percentage ("2% milk") and
// a ratio note stay. Any other number, in words or digits, might not belong
// to the batch, so the caller keeps the whole line as written.
function scaleOthers(tail,factor){
  let rounded=false,found=0,refused=false,leftover='';
  const text=tail.split(RATIO).map((piece,position)=>{
    if(position%2)return piece;
    const pattern=new RegExp(OTHER_QUANTITY,'g');
    let out='',from=0,match;
    while((match=pattern.exec(piece))){
      const start=match.index+match[1].length,end=match.index+match[0].length,after=piece.slice(end);
      if(/^\s*%/.test(after))continue;
      const unit=unitAt(after);
      if(!unit||unit.never||!MEASURED.has(unit.kind)){refused=true;continue;}
      const low=numberValue(match[2]),high=match[4]!==undefined?numberValue(match[4]):null;
      if(!(low>0)||high!==null&&!(high>0)){refused=true;continue;}
      const result=measure(unit.kind,unit.word,low,high,factor,false);
      rounded ||= result.rounded;found++;
      const consumed=end+unit.spaced.length+unit.word.length;
      out+=piece.slice(from,start)+quantityText(result,match[3]||'')+unit.spaced+unitWordFor(result,unit.word,unit.kind);
      leftover+=piece.slice(from,start);
      from=consumed;pattern.lastIndex=consumed;
    }
    leftover+=piece.slice(from);
    return out+piece.slice(from);
  }).join('');
  leftover=leftover.replace(/\d+(?:\.\d+)?\s*%/g,'');
  return {text,rounded,found,refused:refused||NUMBER_WORDS.test(leftover)};
}

/** Scale one amount line. factor = chosen servings / base servings. */
export function scaleAmount(original,factor){
  const text=String(original??'');
  if(!(factor>0)||Math.abs(factor-1)<1e-9)return {text,original:text,scaled:false,rounded:false,reason:null,same:true};
  const trimmed=text.trim();
  for(const [reason,pattern] of LINE_RULES)if(pattern.test(trimmed))return verbatim(text,reason);
  const lead=text.match(/^\s*/)[0],body=text.slice(lead.length);
  const match=body.match(LEADING);
  if(!match)return verbatim(text,'no-leading-quantity');
  const rest=body.slice(match[0].length);
  if(/^\s*%/.test(rest))return verbatim(text,'percentage');
  let unit=unitAt(rest);
  if(unit?.never)return verbatim(text,unit.never);
  let prefix='',tail=rest,kind='count',unitWord='';
  // "3 × 15 oz cans": the count scales, the can size does not.
  const multiplier=rest.match(new RegExp(`^(\\s*[×x]\\s*${NUM}\\s*(?:fl\\.?\\s*oz|oz|g|ml|lbs?)\\b\\.?)`,'i'));
  if(multiplier){prefix=multiplier[1];tail=rest.slice(prefix.length);unit=null;}
  else if(unit){kind=unit.kind;unitWord=unit.word;prefix=unit.spaced;tail=unit.after;}
  const countLike=kind==='count'||kind==='count-unit';
  const low=numberValue(match[1]),high=match[3]!==undefined?numberValue(match[3]):null;
  if(!(low>0)||high!==null&&!(high>0))return verbatim(text,'no-leading-quantity');
  // A size in brackets right after a container or a bare count: "1 can (125 g)",
  // "2 (6 oz) fillets". It describes each item and stays.
  let sizeNote='';
  const bracket=tail.match(new RegExp(`^(\\s*\\(${NUM}\\s*(?:fl\\.?\\s*oz|oz|g|ml|lbs?|kg)\\b\\.?\\))`,'i'));
  if(bracket&&countLike&&(kind==='count'&&!unitWord||CONTAINER.test(unitWord))){sizeNote=bracket[1];tail=tail.slice(bracket[1].length);}
  const others=scaleOthers(tail,factor);
  if(others.refused)return verbatim(text,'other-numbers');
  // After a count, another amount is only unambiguous for ONE thing: in
  // "1 small cauliflower (12 oz)" the weight is the whole amount. With more
  // than one it could be each or all of them, so the line stays.
  if(countLike&&others.found&&!(high===null&&low===1))return verbatim(text,'other-numbers');
  const countWhole=countLike&&whole(low)&&(high===null||whole(high));
  const result=measure(countLike?'count':kind,unitWord,low,high,factor,countWhole);
  const unitText=multiplier?'':unitWordFor(result,unitWord,kind);
  let restText=others.text;
  if(result.many!==result.wasMany){
    const containerFirst=/^(\s*)([A-Za-z]+)/;
    const inflectContainer=value=>value.replace(containerFirst,(all,space,word)=>CONTAINER.test(word)||UNITS.find(([name])=>name==='count-unit')[1].test(word)?space+inflect(word,result.many):all);
    // "3 × 15 oz cans" and "1 (14 oz) can tomatoes": the container is the counted word.
    if(multiplier||sizeNote&&CONTAINER.test((restText.match(containerFirst)||[])[2]||''))restText=inflectContainer(restText);
    else if(kind==='count')restText=inflectNoun(restText,result.many);
  }
  return {text:lead+quantityText(result,match[2]||'')+prefix+unitText+sizeNote+restText,original:text,scaled:true,rounded:result.rounded||others.rounded,reason:null,count:countLike};
}

/** Base servings from recipe.servings: '2', 4, '2-3' (lower bound, said so). */
export function parseServings(value){
  const text=String(value??'').trim();
  if(!text)return {available:false,reason:'This recipe does not say how many it serves.'};
  const match=text.match(/^(\d+)(?:\s*(?:[–-]|to)\s*(\d+))?(?:\s*(?:servings?|people|portions?))?$/i);
  if(!match)return {available:false,reason:`This recipe’s servings (“${text}”) are not a plain number.`};
  const base=Number(match[1]),upper=match[2]?Number(match[2]):null;
  if(!(base>=1))return {available:false,reason:'This recipe does not say how many it serves.'};
  if(base>SERVINGS_MAX)return {available:false,reason:`This recipe makes ${base} servings; changing servings works up to ${SERVINGS_MAX}.`};
  return {available:true,base,note:upper!==null&&upper!==base?`Based on ${base} servings (the recipe says ${match[1]}–${upper}).`:null};
}

export const clampServings=value=>Math.min(SERVINGS_MAX,Math.max(SERVINGS_MIN,Math.round(Number(value))||SERVINGS_MIN));
const validServings=value=>Number.isInteger(value)&&value>=SERVINGS_MIN&&value<=SERVINGS_MAX;

/** A cook's scale, from its snapshot. Cooks without the fields are unscaled. */
export function cookServings(cook){
  if(!cook||!validServings(cook.servings)||!validServings(cook.baseServings))return null;
  return {servings:cook.servings,base:cook.baseServings,factor:cook.servings/cook.baseServings,scaled:cook.servings!==cook.baseServings};
}

/** Does this text contain numbers that belong to the base servings? */
export const textHasNumbers=text=>/\d|[½⅓⅔¼¾⅛]/.test(String(text??''));

export const servingsLabel=count=>`${count} ${count===1?'serving':'servings'}`;

/** Test/diagnostic helper: the leading quantity of a line in a common base
 *  (teaspoons for spoons and cups, grams/ml, ounces, pounds, or a count). */
export function leadingQuantity(text){
  const body=String(text??'').trim(),match=body.match(LEADING);
  if(!match)return null;
  const value=numberValue(match[1]),high=match[3]!==undefined?numberValue(match[3]):null;
  const unit=unitAt(body.slice(match[0].length));
  if(unit?.never)return null;
  const word=(unit?.word||'').toLowerCase().replace(/\.$/,'');
  const perUnit=/^(?:tsp|teaspoons?)$/.test(word)?1:/^(?:tbsp|tbs|tablespoons?)$/.test(word)?3:/^cups?$/.test(word)?48
    :unit?.kind==='pound'?16:unit?.kind==='metric-large'?1000:1;
  const base=unit?.kind==='spoon'?'tsp':unit?.kind==='pound'?'ounce':unit?.kind==='metric-large'?'metric':unit?.kind||'count';
  return {value:value*perUnit,high:high===null?null:high*perUnit,base,unit:unit?.kind==='spoon'?spoonClass(word):word};
}
