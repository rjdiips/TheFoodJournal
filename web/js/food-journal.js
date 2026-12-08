/* Food Journal's module entry point. It imports the same journal store and
   config client as Compose, so neither page relies on the classic globals. */

import { Config } from './config-module.js';
import { RecipeLog } from './recipe-log-module.js';
import { aiHeaders, mountKeySettings, needsKey, noteKeyPanelOpen, reportKeyFailure, setAccount, setFreeTriesLeft, showKeyProblem, whenKeyReady } from './openrouter-key.js';
import {
  read, addEntries, updateEntries, removeEntry, setGoal, claimBrowserEntries,
  ensureJournalId, sendAuthJson, setJournalId, resetJournalId, wipeJournal,
} from './journal-store.js';
import { sendJson } from './auth/request.js';
import { createAuthSession } from './auth/session.js';
import { createFirebaseClient } from './auth/firebase-client.js';
import { createAuthDialog } from './auth/dialog.js';
import { mountFoodJournalAuth } from './food-journal-auth.js';

const defaultData=()=>({calorie_goal:2000, entries:[]});
/* The journal lives on the server, one per browser id, and is shared with the
   Compose page. `data` below is this page's copy of it. */
let data=defaultData();
/* Server-reported AI timeouts; the 300 s safety net applies until they load. */
let timeoutConfig=null;
let timeoutReady=Promise.resolve();
function waitMillis(kind){
  return Config.channelFor(timeoutConfig,kind).waitMs;
}
const configNotice=document.getElementById('configNotice');
/** @param {import('./journal-store.js').JournalDocument} doc */
function applyData(doc){
  data={
    calorie_goal:(Number(doc&&doc.calorie_goal)||2000),
    entries:(doc&&Array.isArray(doc.entries))?doc.entries:[],
  };
  return data;
}

function localDateString(date=new Date()){
  const year=date.getFullYear();
  const month=String(date.getMonth()+1).padStart(2,'0');
  const day=String(date.getDate()).padStart(2,'0');
  return `${year}-${month}-${day}`;
}
function today(){ return localDateString(); }
function parseISO(iso){ return new Date(iso+'T12:00:00'); }
function fmt(n){ return new Intl.NumberFormat('en-US').format(Math.round(Number(n)||0)); }
function fmt1(n){ return String(Math.round((Number(n)||0)*10)/10); }
function cap(s){ return s ? s.charAt(0).toUpperCase()+s.slice(1) : ''; }
function longDate(iso){ return new Intl.DateTimeFormat(undefined,{weekday:'long',month:'long',day:'numeric'}).format(parseISO(iso)); }
function dayNum(iso){ return String(parseISO(iso).getDate()).padStart(2,'0'); }
function monthShort(iso){ return new Intl.DateTimeFormat(undefined,{month:'short'}).format(parseISO(iso)); }
function weekdayLong(iso){ return new Intl.DateTimeFormat(undefined,{weekday:'long'}).format(parseISO(iso)); }
function addDays(n){ const d=new Date(); d.setDate(d.getDate()+n); return localDateString(d); }
function dayLabel(iso){
  if(iso===today()) return 'Today';
  if(iso===addDays(-1)) return 'Yesterday';
  return weekdayLong(iso);
}

/** @type {HTMLInputElement} */ (document.getElementById('date')).value=today();
/** @type {HTMLInputElement} */ (document.getElementById('goalInput')).value=String(data.calorie_goal);
document.getElementById('headerDate').textContent=longDate(today());

function activateTab(name){
  const active=document.querySelector('.tab[data-tab="'+name+'"]');
  if(!active) return;
  document.querySelectorAll('.tab').forEach(x=>{x.classList.remove('active'); x.setAttribute('aria-selected','false');});
  document.querySelectorAll('.section').forEach(x=>x.classList.remove('active'));
  active.classList.add('active'); active.setAttribute('aria-selected','true');
  document.getElementById('panel-'+name).classList.add('active');
  document.title='The Food Journal — '+active.textContent.trim().replace(/^\d{2}/,'');
  centerTab(active);
  render();
  if(name==='settings') void noteKeyPanelOpen();
}

/* On a phone the tab bar scrolls sideways, so bring the chosen tab into view.
   Only the bar moves; the page does not jump. */
function centerTab(active){
  const nav=active.closest('.a-nav');
  if(!nav||nav.scrollWidth<=nav.clientWidth) return;
  const reduced=window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const delta=active.getBoundingClientRect().left-nav.getBoundingClientRect().left-(nav.clientWidth-active.offsetWidth)/2;
  nav.scrollTo({left:Math.max(0,nav.scrollLeft+delta),behavior:reduced?'auto':'smooth'});
}

/* Fade whichever end of the tab bar still hides a tab. */
const navBar=document.querySelector('.a-nav');
function paintNavFades(){
  if(!navBar) return;
  navBar.classList.toggle('fade-left',navBar.scrollLeft>1);
  navBar.classList.toggle('fade-right',navBar.scrollLeft+navBar.clientWidth<navBar.scrollWidth-1);
}
navBar?.addEventListener('scroll',paintNavFades,{passive:true});
addEventListener('resize',paintNavFades);
if(document.fonts) document.fonts.ready.then(paintNavFades);
paintNavFades();

/* The scrollbar paints only while the page moves, wherever the scroll came
   from — the window or a box inside it. It leaves shortly after the last
   scroll event. */
/** @type {ReturnType<typeof setTimeout> | undefined} */
let scrollIdle;
document.addEventListener('scroll',()=>{
  const root=document.documentElement;
  root.classList.add('is-scrolling');
  clearTimeout(scrollIdle);
  scrollIdle=setTimeout(()=>root.classList.remove('is-scrolling'),700);
},{capture:true,passive:true});

/** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-tab]')).forEach(el=>el.addEventListener('click',()=>activateTab(el.dataset.tab)));

async function parseMealText(text){
  await Promise.all([timeoutReady,whenKeyReady()]);
  const ctrl=new AbortController();
  /* Wait the server's effective parse timeout plus 10 s so its error wins. */
  const tid=setTimeout(()=>ctrl.abort(),waitMillis('parse'));
  try{
    let payload;
    try{
      payload=await sendAuthJson({
        method:'POST', path:'/api/parse', body:{text},
        headers:aiHeaders(), signal:ctrl.signal, retryOn401:false
      });
    }catch(error){
      reportKeyFailure(error.status,error.payload&&error.payload.error);
      throw error;
    }
    setFreeTriesLeft(payload&&payload.meta&&payload.meta.free_tries_left);
    return payload;
  }finally{ clearTimeout(tid); }
}

async function conjureRecipes(ingredients, meal, cuisine){
  await Promise.all([timeoutReady,whenKeyReady()]);
  const ctrl=new AbortController();
  const tid=setTimeout(()=>ctrl.abort(),waitMillis('cook'));
  try{
    let payload;
    try{
      payload=await sendAuthJson({
        method:'POST', path:'/api/leftover-alchemist', body:{ingredients, meal, cuisine},
        headers:aiHeaders(), signal:ctrl.signal, retryOn401:false
      });
    }catch(error){
      reportKeyFailure(error.status,error.payload&&error.payload.error);
      throw error;
    }
    setFreeTriesLeft(payload&&payload.meta&&payload.meta.free_tries_left);
    return payload;
  }finally{ clearTimeout(tid); }
}

async function conjureRecipeImage(recipe){
  await timeoutReady;
  const ctrl=new AbortController();
  const tid=setTimeout(()=>ctrl.abort(),waitMillis('image'));
  try{
    const resp=await fetch('/api/recipe-image',{
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({title:recipe.title, description:recipe.description}), signal:ctrl.signal
    });
    if(!resp.ok){ const err=await resp.json().catch(()=>({error:'Image generation failed'})); throw new Error(err.error||'Image generation failed'); }
    return await resp.json();
  }finally{ clearTimeout(tid); }
}

function addText(parent, tag, text, className=''){
  const el=document.createElement(tag); el.textContent=text;
  if(className) el.className=className;
  parent.appendChild(el); return el;
}

function recipePlate(index){
  const plate=document.createElement('div');
  plate.className='plate plate--'+['green','amber','rose'][index%3];
  plate.setAttribute('role','img');
  plate.setAttribute('aria-label','Illustrated plate study for recipe '+(index+1));
  return plate;
}

let recipeImageQueue=Promise.resolve();
/* The recipe call and its image calls, kept for the ledger under the results. */
/** @type {Array<{title:string,status:string,ms:number|null}|null>|null} */
let recipeImageRuns=null;
let recipeCallRun=0;

/* The batch currently on screen: each recipe with the servings chosen for it,
   and the cuisine it was requested with. Repaints read this; nothing refetches. */
/** @type {Array<{recipe: any, servings: number}>} */
let recipeCards=[];
let recipeBatchCuisine='';
/* Cards whose add request is in flight; the stepper stays still for those. */
const addingCards=new Set();

function renderRecipes(recipes, cuisine){
  recipeCards=recipes.map(recipe=>({recipe,servings:1}));
  recipeBatchCuisine=cuisine||'';
  const results=document.getElementById('recipeResults');
  results.replaceChildren();
  const runId=recipeCallRun;
  recipeImageRuns=recipes.map(recipe=>recipe.image_pending && !recipe.image_unavailable
    ? {title:recipe.title,status:'pending',ms:null}
    : null);
  const imageJobs=[];
  recipes.forEach((recipe,index)=>{
    const card=document.createElement('article'); card.className='recipe-card'; card.dataset.index=String(index);

    /* With image generation off there is no photo to wait for and no plate to
       stand in: the card has no media column at all, so the recipe and its
       nutrition take the full width. A failed call still falls back to the
       plate below, because that run did have images enabled. */
    const wantsImage=Boolean(recipe.image) || (recipe.image_pending && !recipe.image_unavailable);
    if(wantsImage){
      const media=document.createElement('div'); media.className='recipe-media';
      if(recipe.image){
        const image=document.createElement('img');
        image.className='recipe-image'; image.src=recipe.image; image.alt='AI generated image of '+recipe.title;
        image.loading='lazy'; media.appendChild(image);
      }else{
        const frame=document.createElement('div');
        frame.className='recipe-image-frame';
        frame.setAttribute('role','img');
        frame.setAttribute('aria-label','Recipe photo is developing');
        const haze=document.createElement('div');
        haze.className='recipe-image-haze'; haze.setAttribute('aria-hidden','true');
        frame.appendChild(haze);
        const loading=document.createElement('div');
        loading.className='recipe-image-loading'; loading.setAttribute('aria-hidden','true');
        addText(loading,'span','','recipe-loading-ring');
        addText(loading,'span','Developing image');
        frame.appendChild(loading);
        media.appendChild(frame);
        imageJobs.push({recipe,frame,index});
      }
      card.appendChild(media);
    }else{
      card.classList.add('recipe-card--no-media');
    }

    const body=document.createElement('div'); body.className='recipe-body';
    const topline=document.createElement('div'); topline.className='recipe-topline';
    const kicker=addText(topline,'span',(cuisine ? cuisine+' · ' : '')+'Recipe '+String(index+1).padStart(2,'0'),'recipe-kicker');
    kicker.setAttribute('aria-hidden','true');
    addText(topline,'span','Serves '+recipe.servings,'recipe-serving');
    body.appendChild(topline);
    addText(body,'h3',recipe.title,'recipe-title');
    addText(body,'p',recipe.description,'recipe-description');

    const uses=document.createElement('p'); uses.className='recipe-ingredient-line';
    addText(uses,'strong','Uses');
    uses.appendChild(document.createTextNode(' '+(recipe.ingredients_used||[]).join(', ')));
    body.appendChild(uses);

    if(recipe.pantry_extras?.length){
      const extras=document.createElement('p'); extras.className='recipe-ingredient-line';
      addText(extras,'strong','Extras');
      extras.appendChild(document.createTextNode(' '+recipe.pantry_extras.join(', ')));
      body.appendChild(extras);
    }

    const detail=document.createElement('div'); detail.className='recipe-detail';
    const instructions=document.createElement('div'); instructions.className='recipe-instructions';
    const aside=document.createElement('div'); aside.className='recipe-aside';
    const list=document.createElement('ol'); list.className='recipe-steps';
    /* Two columns only when there are enough steps to fill both; three steps
       split 2/1 and leave a stub of a second column. Four split 2/2. */
    if(!wantsImage && recipe.steps.length>=4) list.classList.add('recipe-steps--split');
    recipe.steps.forEach(step=>addText(list,'li',step));
    instructions.appendChild(list);

    const n=recipe.nutrition;
    const nutrition=document.createElement('div'); nutrition.className='recipe-nutrition';
    addText(nutrition,'span','Per serving, approximate','recipe-nutrition-label');
    const facts=document.createElement('div'); facts.className='recipe-facts';
    const fact=(value,label)=>{
      const item=document.createElement('div');
      addText(item,'strong',value);
      addText(item,'span',label);
      facts.appendChild(item);
    };
    fact(Math.round(n.calories)+'', 'kcal');
    fact(Math.round(n.protein)+'g', 'protein');
    fact(Math.round(n.carbs)+'g', 'carbs');
    fact(Math.round(n.fat)+'g', 'fat');
    nutrition.appendChild(facts);
    const stepper=document.createElement('div'); stepper.className='a-servings';
    const servingsLabel=addText(stepper,'span','Servings eaten','a-servings__label');
    servingsLabel.id='servingsLabel-'+index;
    const step=document.createElement('div'); step.className='a-step';
    const minus=/** @type {HTMLButtonElement} */ (addText(step,'button','−'));
    minus.type='button';
    minus.setAttribute('aria-label','One half serving fewer');
    const output=/** @type {HTMLOutputElement} */ (addText(step,'output',RecipeLog.servingLabel(1)));
    output.dataset.servingsOutput='';
    output.setAttribute('aria-labelledby',servingsLabel.id);
    output.setAttribute('aria-live','polite');
    const plus=/** @type {HTMLButtonElement} */ (addText(step,'button','+'));
    plus.type='button';
    plus.setAttribute('aria-label','One half serving more');
    stepper.append(step);
    const total=document.createElement('p'); total.className='a-servings__total';
    total.dataset.servingsTotal='';
    nutrition.append(stepper, total);
    const stepBy=(delta)=>{
      if(addingCards.has(index)) return;
      recipeCards[index].servings=RecipeLog.clampServings(recipeCards[index].servings+delta);
      refreshRecipeCards();
    };
    minus.addEventListener('click',()=>stepBy(-0.5));
    plus.addEventListener('click',()=>stepBy(0.5));
    const footer=document.createElement('div'); footer.className='recipe-footer';
    const btn=/** @type {HTMLButtonElement} */ (addText(footer,'button','','recipe-add'));
    btn.type='button';
    btn.dataset.recipeAdd=String(index);
    btn.addEventListener('click',()=>addRecipeToJournal(index,btn));
    aside.appendChild(nutrition);
    aside.appendChild(footer);
    detail.appendChild(instructions);
    detail.appendChild(aside);
    body.appendChild(detail);
    card.appendChild(body);
    results.appendChild(card);
  });
  refreshRecipeCards();
  imageJobs.forEach(job=>{
    recipeImageQueue=recipeImageQueue.then(async()=>{
      const {recipe,frame,index}=job;
      if(!frame.isConnected || runId!==recipeCallRun) return;
      const started=performance.now();
      try{
        const result=await conjureRecipeImage(recipe);
        const elapsed=Math.round(performance.now()-started);
        const image=document.createElement('img');
        image.className='recipe-image'; image.src=result.image; image.alt='AI generated image of '+recipe.title;
        image.loading='lazy';
        frame.appendChild(image);
        if(image.decode){ try{ await image.decode(); }catch(_){} }
        frame.removeAttribute('role');
        frame.removeAttribute('aria-label');
        requestAnimationFrame(()=>requestAnimationFrame(()=>frame.classList.add('is-ready')));
        updateRecipeImageRun(index,result.cached?'cached':'generated',elapsed);
      }catch(_){
        if(runId===recipeCallRun){
          updateRecipeImageRun(index,'failed',Math.round(performance.now()-started));
        }
        const media=frame.parentElement;
        frame.replaceWith(recipePlate(index));
        if(media) media.classList.add('recipe-media--plate');
      }
    });
  });
}

function recipeAddLabel(index){
  const meal=alchemistMealGroup.meal();
  return 'Add '+RecipeLog.servingPhrase(recipeCards[index].servings)
    +(meal?' to '+meal:'')+' →';
}

function refreshRecipeCards(){
  if(recipeCards.length===0) return;
  /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('[data-recipe-add]')).forEach(btn=>{
    const index=Number(btn.dataset.recipeAdd);
    if(!recipeCards[index]) return;
    if(btn.disabled) return; /* keep "Adding…" while the request is in flight */
    btn.textContent=recipeAddLabel(index);
  });
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.recipe-card')).forEach(card=>{
    const index=Number(card.dataset.index);
    if(!recipeCards[index]) return;
    const output=card.querySelector('[data-servings-output]');
    if(output) output.textContent=RecipeLog.servingLabel(recipeCards[index].servings);
    const total=card.querySelector('[data-servings-total]');
    if(total){
      const n=recipeCards[index].recipe.nutrition;
      total.textContent='≈ '+fmt(Math.round(n.calories*recipeCards[index].servings))
        +' kcal for '+RecipeLog.servingPhrase(recipeCards[index].servings);
    }
  });
}

async function addRecipeToJournal(index, btn){
  const card=recipeCards[index];
  if(!card || btn.disabled) return;
  const before=new Set(data.entries.map(entry=>String(entry.id)));
  const servings=card.servings;
  /* Capture the meal before the await so the row and the undo copy agree even
     if the chips move while the request is in flight. */
  const meal=alchemistMealGroup.meal();
  if(!meal){
    const msg='Choose breakfast, lunch, dinner or snack before you add this idea.';
    showMealGroupError(msg);
    alchemistMealGroup.focus();
    return;
  }
  addingCards.add(index);
  btn.disabled=true;
  btn.textContent='Adding…';
  const cardEl=/** @type {HTMLElement|null} */ (document.querySelector('.recipe-card[data-index="'+index+'"]'));
  const stepButtons=cardEl
    ? Array.from(cardEl.querySelectorAll('.a-step button')).map(node=>/** @type {HTMLButtonElement} */ (node))
    : [];
  stepButtons.forEach(button=>{ button.disabled=true; });
  try{
    const doc=await addEntries([
      RecipeLog.entryFromRecipe(card.recipe,servings,meal,today()),
    ]);
    applyData(doc);
    render();
    const added=doc.entries.filter(entry=>!before.has(String(entry.id)));
    if(added.length===1){
      offerUndo(added[0],'remove','“'+card.recipe.title+'” to '+meal);
    }
  }catch(error){
    toast('That didn’t add. '+error.message,'error');
  }finally{
    addingCards.delete(index);
    stepButtons.forEach(button=>{ button.disabled=false; });
    btn.disabled=false;
    if(recipeCards[index]) btn.textContent=recipeAddLabel(index);
  }
}

function glideTo(target){
  // Let the browser's native smooth scroller do the work. The old version
  // recalculated layout and called window.scrollTo() on every animation frame,
  // which fought the GPU/CPU for frames while the local model was running.
  const reduced=window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  target.scrollIntoView({behavior:reduced?'auto':'smooth',block:'start',inline:'nearest'});
}

document.getElementById('conjureBtn').addEventListener('click',async()=>{
  const ingredientsInput=/** @type {HTMLTextAreaElement} */ (document.getElementById('alchemistIngredients'));
  const ingredients=ingredientsInput.value.trim();
  const meal=alchemistMealGroup.meal();
  const cuisine=/** @type {HTMLSelectElement} */ (document.getElementById('alchemistCuisine')).value;
  const btn=/** @type {HTMLButtonElement} */ (document.getElementById('conjureBtn'));
  const status=document.getElementById('alchemistStatus');
  const results=document.getElementById('recipeResults');
  clearInlineErrors();
  status.classList.remove('a-status--error');
  /* The same field error as Log a meal, not the faint status line. */
  if(!ingredients){ status.textContent=''; showInlineError(ingredientsInput,'Give me one ingredient and I’ll start.'); ingredientsInput.focus(); return; }
  /* The key prompt depends on the config and on the account probe; do not race
     an early click that lands before either settles. */
  await Promise.all([timeoutReady,whenKeyReady()]);
  const cookWaitMs=waitMillis('cook');
  if(needsKey()){ showKeyProblem('Add a key to create a meal.'); status.textContent='Add a key to create a meal.'; return; }
  btn.disabled=true; btn.innerHTML='<span class="spinner"></span>Creating…';
  status.textContent='Reading the fridge…';
  clearRecipeCall();
  results.replaceChildren();
  results.setAttribute('aria-busy','true');
  try{
    const result=await conjureRecipes(ingredients,meal,cuisine);
    if(!Array.isArray(result.recipes)||result.recipes.length===0) throw new Error('The fridge came back empty. Try again?');
    renderRecipes(result.recipes, cuisine);
    showRecipeCall(result);
    results.removeAttribute('aria-busy');
    glideTo(results);
    status.textContent=result.recipes.some(recipe=>recipe.image_pending)
      ? 'Three ideas, freshly invented. Images are painting in the background; nutrition is an estimate.'
      : 'Three ideas, freshly invented. Nutrition is an estimate.';
  }catch(e){
    results.replaceChildren();
    results.removeAttribute('aria-busy');
    /* The cards are gone; do not let a stale batch keep the cuisine notice alive. */
    recipeCards=[];
    status.classList.add('a-status--error');
    status.textContent=e.name==='AbortError'
      ? `That took too long (${Math.round(cookWaitMs/1000)} seconds) — the model may be busy. Give it another go.`
      : 'Those ideas didn’t come through. '+e.message;
  }finally{ btn.disabled=false; btn.textContent='Create a meal'; }
});

/* Toasts stack in the bottom-left corner, newest at the bottom. A new
   message goes under the older ones, so the pile empties from the top. */
const toastTimers=new WeakMap();
const TOAST_LIMIT=3;

function makeToast(msg,kind){
  const el=document.createElement('div');
  el.className='toast '+(kind==='error'?'error':'success');
  el.setAttribute('role','status');
  const text=document.createElement('span');
  text.className='toast__text';
  text.textContent=msg;
  const life=document.createElement('i');
  life.className='toast__life';
  life.setAttribute('aria-hidden','true');
  el.append(text,life);
  return el;
}

function leaveToast(el,atOnce=false){
  if(!el || !el.isConnected) return;
  clearTimeout(toastTimers.get(el));
  toastTimers.delete(el);
  el.classList.remove('show');
  if(atOnce) el.remove();
  else setTimeout(()=>el.remove(),260);
}

function pushToast(el,ms){
  const stack=document.getElementById('toastStack');
  if(!stack) return;
  stack.appendChild(el);
  void el.offsetWidth;
  el.classList.add('show');
  toastTimers.set(el,setTimeout(()=>leaveToast(el),ms));
  if(stack.children.length>TOAST_LIMIT){
    /* An undo pill carries an action, so a plain receipt leaves first. */
    const pills=Array.from(stack.children);
    const victim=pills.find(pill=>!pill.classList.contains('toast--undo'))||pills[0];
    if(victim) leaveToast(victim,true);
  }
}

function toast(msg,kind='success'){
  pushToast(makeToast(msg,kind),2500);
}

/* The undo is a toast with one action: it stacks, lasts six seconds and
   drains. One undo exists at a time, as before.
   Delete-undo re-adds the entry through the server, so it returns with a new id.
   Add-undo removes the row the recipe just created. */
let undoTid=0;
let undoEntry=null;
let undoKind='restore';
let undoPill=null;

function hideUndo(){
  clearTimeout(undoTid);
  if(undoPill){
    leaveToast(undoPill,true);
    undoPill=null;
  }
}

function makeUndoToast(label,name){
  const el=makeToast(label+' '+name,'success');
  el.classList.add('toast--undo');
  const action=document.createElement('button');
  action.type='button';
  action.className='toast__action';
  action.textContent='Undo';
  action.addEventListener('click',()=>{ undoLast(); });
  el.append(action);
  return el;
}

function offerUndo(entry,kind='restore',text){
  hideUndo();
  undoEntry=entry;
  undoKind=kind;
  const label=kind==='remove'?'Added':'Deleted';
  undoPill=makeUndoToast(label,text||('“'+String(entry.name||'')+'”'));
  pushToast(undoPill,6000);
  undoTid=setTimeout(()=>{ undoEntry=null; hideUndo(); },6000);
}

async function undoLast(){
  const entry=undoEntry;
  const kind=undoKind;
  undoEntry=null;
  hideUndo();
  if(!entry) return;
  if(kind==='remove'){
    try{
      applyData(await removeEntry(entry.id));
      render();
      toast('Removed “'+String(entry.name||'')+'”.');
    }catch(error){ toast('That didn’t remove. '+error.message,'error'); }
    return;
  }
  try{
    applyData(await addEntries([{
      name:String(entry.name||''),
      portion:String(entry.portion||''),
      calories:entry.calories,
      protein:entry.protein,
      carbs:entry.carbs,
      fat:entry.fat,
      meal:entry.meal,
      date:entry.date,
    }]));
    render();
    toast('Restored “'+String(entry.name||'')+'”.');
  }catch(error){
    toast('That didn’t restore. '+error.message,'error');
  }
}

/* ---------- compose: describe a meal, review the items, save ---------- */

const parsedState={items:[], busy:false, editId:null};

function num(n){ return Math.max(0, Number(n)||0); }

function setParseBusy(busy){
  parsedState.busy=busy;
  const parseBtn=/** @type {HTMLButtonElement} */ (document.getElementById('parseBtn'));
  parseBtn.disabled=busy;
  parseBtn.setAttribute('aria-busy', busy?'true':'false');
  parseBtn.innerHTML=busy?'<span class="spinner"></span>Estimating…':'Estimate nutrition';
  const manualBtn=/** @type {HTMLButtonElement | null} */ (document.getElementById('manualRowBtn'));
  if(manualBtn) manualBtn.disabled=busy;
  const composeManualBtn=/** @type {HTMLButtonElement | null} */ (document.getElementById('composeManualBtn'));
  if(composeManualBtn) composeManualBtn.disabled=busy;
  const saveBtn=/** @type {HTMLButtonElement | null} */ (document.getElementById('saveParsedBtn'));
  if(saveBtn) saveBtn.disabled=busy||parsedState.items.length===0;
}

function updateMealCount(){
  const text=/** @type {HTMLTextAreaElement} */ (document.getElementById('mealText'));
  document.getElementById('mealCount').textContent=String(text.value.length);
}

/* Fit a textarea to its text. Reset the height first so deleting text shrinks
   the box again; CSS caps the growth. A hidden panel has no layout box, so
   leave the height alone until it is shown and filled. */
/** @param {HTMLTextAreaElement} el */
function fitTextarea(el){
  if(el.getClientRects().length===0) return;
  el.style.height='auto';
  el.style.height=`${el.scrollHeight+el.offsetHeight-el.clientHeight}px`;
}

function showParseError(message){
  const node=document.getElementById('parseError');
  node.textContent=message;
  node.hidden=false;
}
function hideParseError(){ document.getElementById('parseError').hidden=true; }

function resetParsedTotals(){
  ['totalCalories','totalProtein','totalCarbs','totalFat'].forEach(id=>{
    document.getElementById(id).textContent='—';
  });
  document.getElementById('totalsNote').textContent='';
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#parsedMacrobar [data-macro]')).forEach(seg=>{ seg.style.width='0%'; });
  document.getElementById('macroLegend').textContent='';
}

/* The call detail: the response and how it was produced. The parse card and the
   recipe results share the ledger; the recipe version adds the per-image calls,
   which are timed in the browser because the image API reports no metadata. */
function callFact(value, unit){
  const span=document.createElement('span');
  const strong=document.createElement('strong');
  strong.textContent=fmt(value);
  span.append(strong);
  if(unit) span.append(document.createTextNode(' '+unit));
  return span;
}

function callSeparator(){
  const dot=document.createElement('span');
  dot.className='a-call__sep';
  dot.setAttribute('aria-hidden','true');
  dot.textContent='·';
  return dot;
}

function callTokens(meta){
  const span=document.createElement('span');
  const prompt=document.createElement('strong');
  const completion=document.createElement('strong');
  prompt.textContent=fmt(meta.prompt_tokens);
  completion.textContent=fmt(meta.completion_tokens);
  span.append(prompt,document.createTextNode(' → '),completion,document.createTextNode(' tokens'));
  return span;
}

/** @param {string} listId @param {Array<[string,string,boolean]>} rows */
function fillCallMeta(listId,rows){
  const list=document.getElementById(listId);
  if(!list) return;
  list.replaceChildren();
  rows.forEach(([label,value,mono])=>{
    const wrap=document.createElement('div');
    const dt=document.createElement('dt');
    const dd=document.createElement('dd');
    dt.textContent=label;
    dd.textContent=value;
    if(mono) dd.className='is-mono';
    wrap.append(dt,dd);
    list.append(wrap);
  });
}

function clearCallDetail(){
  const box=/** @type {HTMLDetailsElement | null} */ (document.getElementById('callDetails'));
  if(!box) return;
  box.open=false;
  box.hidden=true;
  const model=document.getElementById('callModel');
  if(model) model.textContent='';
  const facts=document.getElementById('callFacts');
  if(facts) facts.replaceChildren();
  const meta=document.getElementById('callMeta');
  if(meta) meta.replaceChildren();
  const json=document.getElementById('callJson');
  if(json) json.textContent='';
  const copy=document.getElementById('copyCallBtn');
  if(copy) copy.textContent='Copy';
}

function showCallDetail(meta,payload){
  const box=/** @type {HTMLDetailsElement | null} */ (document.getElementById('callDetails'));
  if(!box || !meta) return;
  const items=Array.isArray(payload&&payload.items)?payload.items:null;
  const model=document.getElementById('callModel');
  if(model) model.textContent=meta.model||'—';

  const facts=document.getElementById('callFacts');
  if(!facts) return;
  facts.replaceChildren();

  const parts=[];
  if(typeof meta.elapsed_ms==='number' && meta.elapsed_ms>0) parts.push(callFact(meta.elapsed_ms,'ms'));
  if(typeof meta.prompt_tokens==='number' && typeof meta.completion_tokens==='number') parts.push(callTokens(meta));
  if(items) parts.push(callFact(items.length,items.length===1?'item':'items'));
  parts.forEach((part,index)=>{
    if(index) facts.append(callSeparator());
    facts.append(part);
  });

  fillCallMeta('callMeta',[
    ['provider',meta.provider||'—',true],
    ['model',meta.model||'—',true],
    ['latency',typeof meta.elapsed_ms==='number'?`${fmt(meta.elapsed_ms)} ms`:'—',false],
    ['prompt tokens',typeof meta.prompt_tokens==='number'?fmt(meta.prompt_tokens):'—',false],
    ['completion tokens',typeof meta.completion_tokens==='number'?fmt(meta.completion_tokens):'—',false],
    ['items returned',items?String(items.length):'—',false],
  ]);

  const json=document.getElementById('callJson');
  if(json) json.textContent=JSON.stringify(payload,null,2);
  box.open=false;
  box.hidden=false;
}

function clearRecipeCall(){
  recipeCallRun+=1;
  recipeImageRuns=null;
  recipeCards=[];
  const box=/** @type {HTMLDetailsElement | null} */ (document.getElementById('recipeCallDetails'));
  if(!box) return;
  box.open=false;
  box.hidden=true;
  ['recipeCallModel','recipeImagesNote','recipeImagesFailure'].forEach(id=>{
    const node=document.getElementById(id);
    if(node) node.textContent='';
  });
  ['recipeCallFacts','recipeCallMeta','recipeImageList'].forEach(id=>{
    const node=document.getElementById(id);
    if(node) node.replaceChildren();
  });
  const failure=document.getElementById('recipeImagesFailure');
  if(failure) failure.hidden=true;
  const foot=document.getElementById('recipeImagesFoot');
  if(foot) foot.hidden=false;
  const images=document.getElementById('recipeCallImages');
  if(images) images.hidden=true;
  const json=document.getElementById('recipeCallJson');
  if(json) json.textContent='';
  const copy=/** @type {HTMLButtonElement | null} */ (document.getElementById('copyRecipeCallBtn'));
  if(copy) copy.textContent='Copy';
}

function showRecipeCall(payload){
  const box=/** @type {HTMLDetailsElement | null} */ (document.getElementById('recipeCallDetails'));
  const meta=payload&&payload.meta;
  if(!box || !meta) return;
  const recipes=Array.isArray(payload.recipes)?payload.recipes:[];
  const model=document.getElementById('recipeCallModel');
  if(model) model.textContent=meta.model||'—';

  const facts=document.getElementById('recipeCallFacts');
  if(!facts) return;
  facts.replaceChildren();
  const parts=[];
  if(typeof meta.elapsed_ms==='number' && meta.elapsed_ms>0) parts.push(callFact(meta.elapsed_ms,'ms'));
  if(typeof meta.prompt_tokens==='number' && typeof meta.completion_tokens==='number') parts.push(callTokens(meta));
  parts.push(callFact(recipes.length,recipes.length===1?'recipe':'recipes'));
  parts.forEach((part,index)=>{
    if(index) facts.append(callSeparator());
    facts.append(part);
  });

  fillCallMeta('recipeCallMeta',[
    ['provider',meta.provider||'—',true],
    ['model',meta.model||'—',true],
    ['latency',typeof meta.elapsed_ms==='number'?`${fmt(meta.elapsed_ms)} ms`:'—',false],
    ['prompt tokens',typeof meta.prompt_tokens==='number'?fmt(meta.prompt_tokens):'—',false],
    ['completion tokens',typeof meta.completion_tokens==='number'?fmt(meta.completion_tokens):'—',false],
    ['recipes',String(recipes.length),false],
  ]);

  const json=document.getElementById('recipeCallJson');
  if(json) json.textContent=JSON.stringify(payload,null,2);
  renderRecipeImageRuns();
  box.open=false;
  box.hidden=false;
}

function renderRecipeImageRuns(){
  const block=document.getElementById('recipeCallImages');
  const list=document.getElementById('recipeImageList');
  const note=document.getElementById('recipeImagesNote');
  const failure=document.getElementById('recipeImagesFailure');
  const foot=document.getElementById('recipeImagesFoot');
  if(!block || !list) return;
  const runs=recipeImageRuns;
  const visible=runs?runs.filter(Boolean):[];
  if(!runs || !visible.length){
    block.hidden=true;
    list.hidden=false;
    list.replaceChildren();
    if(note) note.textContent='';
    if(failure){ failure.hidden=true; failure.textContent=''; }
    if(foot) foot.hidden=false;
    return;
  }
  block.hidden=false;
  const total=visible.length;
  const counts={generated:0,cached:0,pending:0,failed:0};
  visible.forEach(run=>{ counts[run.status]+=1; });
  const allFailed=counts.failed===total;
  /* A batch where every image call failed is one sentence, not three rows of
     "Failed" with a connection time that was never a generation latency. */
  if(failure){
    failure.hidden=!allFailed;
    failure.textContent=allFailed?'Image generation is unavailable; the plate studies stay.':'';
  }
  if(foot) foot.hidden=allFailed;
  list.hidden=allFailed;
  list.replaceChildren();
  if(!allFailed){
    runs.forEach((run,index)=>{
      if(!run) return;
      const item=document.createElement('li');
      const n=document.createElement('span');
      n.className='a-call__imglist-n';
      n.textContent=String(index+1).padStart(2,'0');
      const main=document.createElement('div');
      main.className='a-call__imglist-main';
      const title=document.createElement('strong');
      title.textContent=run.title;
      const status=document.createElement('span');
      status.textContent=run.status==='generated'?'Generated'
        :run.status==='cached'?'Served from cache'
        :run.status==='failed'?'Failed':'Generating';
      main.append(title,status);
      const ms=document.createElement('span');
      ms.className='a-call__imglist-ms';
      ms.textContent=run.status==='failed'?''
        :run.status==='pending'||run.ms===null?'—'
        :run.ms<1000?`${run.ms} ms`:`${(run.ms/1000).toFixed(1)} s`;
      item.append(n,main,ms);
      list.append(item);
    });
  }
  /** @type {string[]} */
  const parts=[];
  if(counts.generated) parts.push(`${counts.generated} generated`);
  if(counts.cached) parts.push(`${counts.cached} cached`);
  if(counts.pending) parts.push(`${counts.pending} generating`);
  if(counts.failed) parts.push(`${counts.failed} failed`);
  if(note){
    note.textContent=allFailed
      ? `${total} local ${total===1?'call':'calls'} · unavailable`
      : `${total} local ${total===1?'call':'calls'} · ${parts.join(' · ')}`;
  }
}

/** @param {number} index @param {string} status @param {number} ms */
function updateRecipeImageRun(index,status,ms){
  if(!recipeImageRuns || !recipeImageRuns[index]) return;
  recipeImageRuns[index].status=status;
  recipeImageRuns[index].ms=ms;
  renderRecipeImageRuns();
}

function revealResult(sub, kicker='The plate'){
  clearCallDetail();
  document.getElementById('resultKicker').textContent=kicker;
  document.getElementById('resultSub').textContent=sub;
  const card=document.getElementById('parseResult');
  const wasHidden=card.hidden;
  /* A previous save left the card collapsed inline; it starts fresh here. */
  card.removeAttribute('style');
  if(card.parentElement) card.parentElement.removeAttribute('style');
  card.hidden=false;
  /* Open after the caller has painted the rows, so the measured height is the
     real one, and before the first paint, so the card never flashes full size. */
  if(wasHidden) requestAnimationFrame(()=>{ animateResult(true); });
}

function buildParsedRow(item, index){
  const row=document.createElement('div');
  row.className='a-grid a-item';
  row.setAttribute('role','row');

  const itemLabel=item.name||('item '+(index+1));
  const cell=(label,className,input)=>{
    const wrap=document.createElement('label');
    wrap.className='a-cell'+(className?' '+className:'');
    const caption=document.createElement('span');
    caption.className='a-cell__label';
    caption.textContent=label;
    wrap.append(caption,input);
    return wrap;
  };
  const textInput=(field,label)=>{
    const input=document.createElement('input');
    input.type='text';
    input.value=item[field]||'';
    input.maxLength=120;
    input.setAttribute('aria-label',label);
    input.addEventListener('input',()=>{ item[field]=input.value; });
    return input;
  };
  const numberInput=(field,label)=>{
    const input=document.createElement('input');
    input.type='number';
    input.min='0';
    input.step='0.1';
    input.value=String(num(item[field]));
    input.setAttribute('aria-label',label);
    input.addEventListener('input',()=>{ item[field]=num(input.value); recomputeParsed(); });
    return input;
  };

  row.appendChild(cell('Item','a-cell--name',textInput('name','Item name '+(index+1))));
  row.appendChild(cell('Portion','',textInput('portion','Portion for '+itemLabel)));
  row.appendChild(cell('kcal','a-cell--num',numberInput('calories','Calories for '+itemLabel)));
  row.appendChild(cell('P','a-cell--num',numberInput('protein','Protein grams for '+itemLabel)));
  row.appendChild(cell('C','a-cell--num',numberInput('carbs','Carbs grams for '+itemLabel)));
  row.appendChild(cell('F','a-cell--num',numberInput('fat','Fat grams for '+itemLabel)));

  const remove=document.createElement('button');
  remove.type='button';
  remove.className='a-item__remove';
  remove.innerHTML='&times;';
  remove.setAttribute('aria-label','Remove '+itemLabel);
  remove.addEventListener('click',()=>{
    parsedState.items.splice(index,1);
    if(parsedState.items.length===0){
      document.getElementById('parsedRows').replaceChildren();
      document.getElementById('parseResult').hidden=true;
      resetParsedTotals();
      /* With every row gone there is nothing left to edit or save. */
      parsedState.editId=null;
      const save=/** @type {HTMLButtonElement | null} */ (document.getElementById('saveParsedBtn'));
      if(save){ save.disabled=true; save.textContent='Save to the record'; }
      return;
    }
    paintParsedRows();
  });
  row.appendChild(remove);

  return row;
}

function paintParsedRows(){
  const host=document.getElementById('parsedRows');
  host.replaceChildren();
  parsedState.items.forEach((item,index)=>host.appendChild(buildParsedRow(item,index)));
  const save=/** @type {HTMLButtonElement | null} */ (document.getElementById('saveParsedBtn'));
  if(save) save.disabled=parsedState.busy||parsedState.items.length===0;
  recomputeParsed();
}

function recomputeParsed(){
  const totals=parsedState.items.reduce((acc,item)=>{
    acc.calories+=num(item.calories);
    acc.protein+=num(item.protein);
    acc.carbs+=num(item.carbs);
    acc.fat+=num(item.fat);
    return acc;
  },{calories:0,protein:0,carbs:0,fat:0});

  document.getElementById('totalCalories').textContent=fmt(totals.calories);
  document.getElementById('totalProtein').textContent=fmt1(totals.protein);
  document.getElementById('totalCarbs').textContent=fmt1(totals.carbs);
  document.getElementById('totalFat').textContent=fmt1(totals.fat);

  const count=parsedState.items.length;
  document.getElementById('totalsNote').textContent=count
    ? `${count} ${count===1?'item':'items'}`
    : '';

  const energy=totals.protein*4+totals.carbs*4+totals.fat*9;
  const share=(grams,perGram)=>energy>0?(grams*perGram)/energy:0;
  const p=share(totals.protein,4), c=share(totals.carbs,4), f=share(totals.fat,9);
  const bar=document.getElementById('parsedMacrobar');
  /** @type {HTMLElement} */ (bar.querySelector('[data-macro="p"]')).style.width=`${(p*100).toFixed(1)}%`;
  /** @type {HTMLElement} */ (bar.querySelector('[data-macro="c"]')).style.width=`${(c*100).toFixed(1)}%`;
  /** @type {HTMLElement} */ (bar.querySelector('[data-macro="f"]')).style.width=`${(f*100).toFixed(1)}%`;
  document.getElementById('macroLegend').textContent=energy>0
    ? `Protein ${Math.round(p*100)}% · Carbs ${Math.round(c*100)}% · Fat ${Math.round(f*100)}% of energy`
    : 'The macro split appears once there are numbers to divide.';
}

function renderParsed(items, sub, kicker='The plate', focus=false){
  /* A fresh set of rows starts in "add" mode; editEntry re-enters edit mode
     after this call, so a recipe seed or a parse can never overwrite an edit. */
  parsedState.editId=null;
  const save=/** @type {HTMLButtonElement | null} */ (document.getElementById('saveParsedBtn'));
  if(save) save.textContent='Save to the record';
  parsedState.items=items.map(item=>({
    name:String(item.name||''),
    portion:String(item.portion||''),
    calories:num(item.calories),
    protein:num(item.protein),
    carbs:num(item.carbs),
    fat:num(item.fat),
  }));
  revealResult(sub,kicker);
  paintParsedRows();
  if(focus) document.getElementById('resultTitle').focus({preventScroll:true});
  glideTo(document.getElementById('parseResult'));
}

function clearParsed(){
  parsedState.items=[];
  parsedState.editId=null;
  document.getElementById('parsedRows').replaceChildren();
  document.getElementById('parseResult').hidden=true;
  const mealTextEl=/** @type {HTMLTextAreaElement} */ (document.getElementById('mealText'));
  mealTextEl.value='';
  fitTextarea(mealTextEl);
  /** @type {HTMLInputElement} */ (document.getElementById('date')).value=today();
  updateMealCount();
  hideParseError();
  clearInlineErrors();
  resetParsedTotals();
  const save=/** @type {HTMLButtonElement | null} */ (document.getElementById('saveParsedBtn'));
  if(save){ save.textContent='Save to the record'; save.disabled=true; }
  setParseBusy(false);
}

async function parseMeal(){
  if(parsedState.busy) return;
  const textInput=/** @type {HTMLTextAreaElement} */ (document.getElementById('mealText'));
  const text=textInput.value.trim();
  /* Wait for the config and the account key probe first: a keyless request sent
     while either is in flight would reach the server's no-key error instead of
     this tab's prompt. */
  await Promise.all([timeoutReady,whenKeyReady()]);
  clearInlineErrors();
  hideParseError();
  if(!text){
    showInlineError(textInput,'Tell us what you ate first.');
    textInput.focus();
    return;
  }
  if(needsKey()){
    showKeyProblem('Add a key to estimate nutrition.');
    return;
  }

  parsedState.items=[];
  parsedState.editId=null;
  document.getElementById('parsedRows').replaceChildren();
  document.getElementById('parseResult').hidden=true;
  setParseBusy(true);
  resetParsedTotals();
  const save=/** @type {HTMLButtonElement | null} */ (document.getElementById('saveParsedBtn'));
  if(save){ save.disabled=true; save.textContent='Save to the record'; }

  const parseWaitMs=waitMillis('parse');
  try{
    const payload=await parseMealText(text);
    if(!payload||!Array.isArray(payload.items)||payload.items.length===0){
      throw new Error('No food in there. Try naming the dishes and rough portions.');
    }
    const count=payload.items.length;
    renderParsed(payload.items,`${count} ${count===1?'item':'items'} · edit any number before saving`,'The plate',true);
    showCallDetail(payload.meta,payload);
    hideParseError();
  }catch(error){
    parsedState.items=[];
    resetParsedTotals();
    const message=error.name==='AbortError'
      ? `That took too long (${Math.round(parseWaitMs/1000)} seconds) — the model may be busy. Give it another go.`
      : 'That plate didn’t come through. '+error.message;
    showParseError(message);
  }finally{
    setParseBusy(false);
    if(parsedState.items.length) recomputeParsed();
  }
}

function manualRow(){
  if(parsedState.busy) return;
  hideParseError();
  clearInlineErrors();
  parsedState.items.push({name:'',portion:'',calories:0,protein:0,carbs:0,fat:0});
  document.getElementById('parseResult').hidden=false;
  if(!parsedState.editId){
    revealResult('Manual entry · nothing sent to the model · review before saving','Manual entry');
  }
  paintParsedRows();
  glideTo(document.getElementById('parseResult'));
  const inputs=/** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#parsedRows .a-cell--name input'));
  const last=inputs[inputs.length-1];
  if(last) last.focus({preventScroll:true});
}

/* The plate opens and closes with one motion: 360ms on the archive row's
   easing, the card's box and the grid gap above it moving together, content
   fading in over the first third and out over the last third. Before this the
   card popped open with a rise but folded shut, so the two ends disagreed.
   The resting state is written inline because a finished-forwards animation
   would still apply the next time the card is shown; revealResult clears it. */
function animateResult(open){
  const card=document.getElementById('parseResult');
  const reduced=window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if(!card || card.hidden || reduced) return Promise.resolve();
  const parent=card.parentElement;
  const gap=parent ? parseFloat(getComputedStyle(parent).rowGap)||0 : 0;
  const cs=getComputedStyle(card);
  const height=card.offsetHeight;
  /* Without clipping, the card's children (the footer buttons) spill out of the
     moving white surface and paint over the paper. `contain` keeps the rows
     inside from also expanding the document's scrollable area while the card
     shrinks, which is what made the page jump the last few pixels at the end. */
  card.style.overflow='hidden';
  card.style.contain='layout paint';
  const timing=/** @type {KeyframeAnimationOptions} */ ({duration:360,easing:'cubic-bezier(.4,0,.2,1)',fill:'forwards'});
  const shut={height:'0px',marginTop:'0px',paddingTop:'0px',paddingBottom:'0px',borderTopWidth:'0px',borderBottomWidth:'0px'};
  const sized={height:height+'px',marginTop:cs.marginTop,paddingTop:cs.paddingTop,paddingBottom:cs.paddingBottom,borderTopWidth:cs.borderTopWidth,borderBottomWidth:cs.borderBottomWidth};
  /* Height and fade are separate animations: folding opacity into the same
     keyframe list would split the height's easing curve at the fade offset and
     put a hitch partway through. */
  const box=card.animate(open?[shut,sized]:[sized,shut],timing);
  const fade=card.animate(open
    ?[{opacity:0,offset:0},{opacity:1,offset:.35},{opacity:1,offset:1}]
    :[{opacity:1,offset:0},{opacity:1,offset:.65},{opacity:0,offset:1}],
    {duration:360,easing:'linear',fill:'forwards'});
  const gapAnim=gap && parent
    ?parent.animate(open?[{rowGap:'0px'},{rowGap:gap+'px'}]:[{rowGap:gap+'px'},{rowGap:'0px'}],timing)
    :null;
  return Promise.all([box.finished,fade.finished,gapAnim?gapAnim.finished:Promise.resolve()]).then(()=>{
    box.cancel();
    fade.cancel();
    if(gapAnim) gapAnim.cancel();
    if(open){
      card.style.overflow='';
      card.style.contain='';
      if(parent) parent.style.rowGap='';
    }else{
      if(parent) parent.style.rowGap='0px';
      card.style.cssText='height:0;margin:0;padding:0;border:0;opacity:0;overflow:hidden';
    }
  });
}

async function saveParsed(){
  if(parsedState.busy) return;
  if(parsedState.items.length===0){
    showParseError('Add at least one item first.');
    return;
  }
  const blank=parsedState.items.findIndex(item=>!String(item.name||'').trim());
  if(blank!==-1){
    toast(`Give item ${blank+1} a name and it can join the record.`,'success');
    const inputs=/** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#parsedRows .a-cell--name input'));
    if(inputs[blank]) inputs[blank].focus();
    return;
  }

  const meal=logMealGroup.meal();
  let dateStr=/** @type {HTMLInputElement} */ (document.getElementById('date')).value;
  if(!dateStr) dateStr=today();

  const entries=parsedState.items.map(item=>({
    name:String(item.name).trim(),
    portion:String(item.portion||'').trim(),
    calories:num(item.calories),
    protein:num(item.protein),
    carbs:num(item.carbs),
    fat:num(item.fat),
    meal,
    date:dateStr,
  }));

  const editId=parsedState.editId;
  const editing=editId!==null && editId!==undefined;
  const calories=entries.reduce((sum,entry)=>sum+entry.calories,0);
  const word=entries.length===1?'item':'items';
  const when=dateStr===today()?'':` for ${dayNum(dateStr)} ${monthShort(dateStr)}`;
  const saveBtn=/** @type {HTMLButtonElement} */ (document.getElementById('saveParsedBtn'));
  saveBtn.disabled=true;
  saveBtn.innerHTML='<span class="spinner"></span>Saving…';
  try{
    applyData(editing
      ? await updateEntries(editId,entries)
      : await addEntries(entries));
  }catch(error){
    saveBtn.disabled=false;
    saveBtn.textContent=editing?'Save changes':'Save to the record';
    toast('That didn’t save. '+error.message,'error');
    return;
  }
  toast(editing
    ? `Updated ${entries.length} ${word}${when} — ${fmt(calories)} calories.`
    : `${cap(meal)} saved${when} — ${entries.length} ${word}, ${fmt(calories)} calories.`,'success');
  await animateResult(false);
  clearParsed();
  render();
}

const mealText=/** @type {HTMLTextAreaElement} */ (document.getElementById('mealText'));
fitTextarea(mealText);
mealText.addEventListener('input',()=>{
  updateMealCount();
  fitTextarea(mealText);
  if(!document.getElementById('parseError').hidden) hideParseError();
});
/** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-example]')).forEach(chip=>{
  chip.addEventListener('click',()=>{
    mealText.value=chip.dataset.example||chip.textContent.trim();
    updateMealCount();
    fitTextarea(mealText);
    mealText.focus();
  });
});

/* The invitation's chips also carry you to the form they fill. */
/** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#todayInvite [data-example]')).forEach(chip=>{
  chip.addEventListener('click',()=>{
    activateTab('add');
    mealText.focus();
  });
});
/** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-ingredients]')).forEach(chip=>{
  chip.addEventListener('click',()=>{
    const ingredients=/** @type {HTMLTextAreaElement} */ (document.getElementById('alchemistIngredients'));
    ingredients.value=chip.dataset.ingredients||'';
    updateCharacterCount(ingredients,'alchemistIngredientsCount');
    fitTextarea(ingredients);
    ingredients.focus();
  });
});
function updateCharacterCount(input,countId){
  document.getElementById(countId).textContent=String(input.value.length);
}
const alchemistIngredients=/** @type {HTMLTextAreaElement} */ (document.getElementById('alchemistIngredients'));
alchemistIngredients.addEventListener('input',()=>{
  updateCharacterCount(alchemistIngredients,'alchemistIngredientsCount');
  fitTextarea(alchemistIngredients);
});
updateCharacterCount(alchemistIngredients,'alchemistIngredientsCount');
fitTextarea(alchemistIngredients);
window.addEventListener('resize',()=>{ fitTextarea(mealText); fitTextarea(alchemistIngredients); });
document.getElementById('parseBtn').addEventListener('click',parseMeal);
document.getElementById('composeManualBtn').addEventListener('click',manualRow);
document.getElementById('manualRowBtn').addEventListener('click',manualRow);
document.getElementById('clearParsedBtn').addEventListener('click',clearParsed);
document.getElementById('saveParsedBtn').addEventListener('click',saveParsed);
document.getElementById('copyCallBtn').addEventListener('click',async()=>{
  const btn=/** @type {HTMLButtonElement} */ (document.getElementById('copyCallBtn'));
  const json=document.getElementById('callJson');
  const text=json?json.textContent||'':'';
  try{
    await navigator.clipboard.writeText(text);
    btn.textContent='Copied';
  }catch(_){
    btn.textContent='Copy failed';
  }
  setTimeout(()=>{ btn.textContent='Copy'; },1600);
});
document.getElementById('copyRecipeCallBtn').addEventListener('click',async()=>{
  const btn=/** @type {HTMLButtonElement} */ (document.getElementById('copyRecipeCallBtn'));
  const json=document.getElementById('recipeCallJson');
  const text=json?json.textContent||'':'';
  try{
    await navigator.clipboard.writeText(text);
    btn.textContent='Copied';
  }catch(_){
    btn.textContent='Copy failed';
  }
  setTimeout(()=>{ btn.textContent='Copy'; },1600);
});

function clearInlineErrors(){
  document.querySelectorAll('.field-error').forEach(el=>el.remove());
  document.querySelectorAll('.has-error').forEach(el=>el.classList.remove('has-error'));
}
function showInlineError(input,msg){
  input.classList.add('has-error');
  const err=document.createElement('span');
  err.className='field-error';
  err.setAttribute('role','alert');
  err.textContent=msg;
  input.parentNode.insertBefore(err,input.nextSibling);
}
/* The meal group is a set of buttons, not an input, so it gets its own error
   helper: the chips turn wine and the reason sits directly under them. */
function showMealGroupError(msg){
  const group=document.getElementById('alchemistMeals');
  if(!group) return;
  /* Restart the nudge when the writer presses Add again. */
  group.classList.remove('has-error');
  void group.offsetWidth;
  group.classList.add('has-error');
  let err=document.getElementById('alchemistMealError');
  if(!err){
    err=document.createElement('p');
    err.id='alchemistMealError';
    err.className='field-error field-error--meal';
    err.setAttribute('role','alert');
    group.parentNode.insertBefore(err,group.nextSibling);
  }
  err.textContent=msg;
}
function clearMealGroupError(){
  const group=document.getElementById('alchemistMeals');
  if(group) group.classList.remove('has-error');
  const err=document.getElementById('alchemistMealError');
  if(err) err.remove();
}

function totalsForDate(entries, d){
  const day=entries.filter(e=>e.date===d);
  return {calories:day.reduce((s,e)=>s+e.calories,0), protein:day.reduce((s,e)=>s+e.protein,0), carbs:day.reduce((s,e)=>s+e.carbs,0), fat:day.reduce((s,e)=>s+e.fat,0), count:day.length};
}

function groupedEntries(search){
  const q=(search||'').trim().toLowerCase();
  const map=new Map();
  data.entries
    .filter(e=>!q || e.name.toLowerCase().includes(q) || e.meal.toLowerCase().includes(q))
    .forEach(e=>{
      if(!map.has(e.date)) map.set(e.date, []);
      map.get(e.date).push(e);
    });
  return Array.from(map.entries())
    .sort((a,b)=>b[0].localeCompare(a[0]))
    .map(([date, entries])=>{
      const total=entries.reduce((t,e)=>({calories:t.calories+e.calories,count:t.count+1}),{calories:0,count:0});
      return {date, entries, total};
    });
}

function entryRow(e, withTools){
  const row=document.createElement('div');
  row.className='a-row'+(withTools?'':' a-row--plain');
  row.dataset.id=e.id;
  addText(row,'span',cap(e.meal),'a-row__meal');
  const main=document.createElement('div'); main.className='a-row__main';
  addText(main,'span',e.name,'a-row__name');
  if(e.portion) addText(main,'span',e.portion,'a-row__portion');
  addText(main,'span',`P ${fmt1(e.protein)} · C ${fmt1(e.carbs)} · F ${fmt1(e.fat)}`,'a-row__macros');
  row.appendChild(main);
  const cal=document.createElement('span'); cal.className='a-row__cal';
  cal.appendChild(document.createTextNode(Math.round(e.calories)+''));
  addText(cal,'small','kcal');
  row.appendChild(cal);
  if(withTools){
    const tools=document.createElement('span'); tools.className='a-row__tools';
    const edit=addText(tools,'button','Edit','text-btn'); edit.type='button';
    edit.addEventListener('click',()=>editEntry(e.id));
    const del=addText(tools,'button','Delete','text-btn text-btn--danger'); del.type='button';
    del.addEventListener('click',()=>deleteEntry(e.id));
    row.appendChild(tools);
  }
  return row;
}

function editEntry(id){
  const entry=data.entries.find(e=>String(e.id)===String(id));
  if(!entry) return;
  activateTab('add');
  logMealGroup.set(entry.meal);
  /** @type {HTMLInputElement} */ (document.getElementById('date')).value=entry.date||today();
  const mealTextEl=/** @type {HTMLTextAreaElement} */ (document.getElementById('mealText'));
  mealTextEl.value=entry.name;
  fitTextarea(mealTextEl);
  updateMealCount();
  renderParsed(
    [{name:entry.name,portion:entry.portion||'',calories:entry.calories,protein:entry.protein,carbs:entry.carbs,fat:entry.fat}],
    `Editing “${entry.name}” · saving replaces this entry`,
    'From the archive'
  );
  /* renderParsed resets to add mode, so re-assert the edit we are starting. */
  parsedState.editId=entry.id;
  const save=/** @type {HTMLButtonElement | null} */ (document.getElementById('saveParsedBtn'));
  if(save) save.textContent='Save changes';
}

/* The row leaves the way the prototype shows: a short drift right, then the
   gap closes. Reduced-motion users get the same end state without the motion. */
function slideOutRow(row){
  if(!row || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return Promise.resolve();
  return row.animate([
    {transform:'translateX(0)',opacity:1},
    {transform:'translateX(26px)',opacity:0},
  ],{duration:240,easing:'cubic-bezier(.4,0,1,1)',fill:'forwards'})
    .finished
    .then(()=>{
      row.style.overflow='hidden';
      const cs=getComputedStyle(row);
      const height=row.offsetHeight;
      return row.animate([
        {height:height+'px',paddingTop:cs.paddingTop,paddingBottom:cs.paddingBottom,borderBottomWidth:cs.borderBottomWidth},
        {height:'0px',paddingTop:'0px',paddingBottom:'0px',borderBottomWidth:'0px'},
      ],{duration:260,easing:'cubic-bezier(.4,0,.2,1)',fill:'forwards'}).finished;
    });
}

/* A second click on a row already being deleted used to send a second DELETE;
   by then the entry was gone, so the server answered "That entry is no longer
   in the journal." and the page showed it as a failure. */
const deletesInFlight=new Set();

async function deleteEntry(id){
  const key=String(id);
  const entry=data.entries.find(e=>String(e.id)===key);
  if(!entry || deletesInFlight.has(key)) return;
  deletesInFlight.add(key);
  const row=/** @type {HTMLElement | null} */ (document.querySelector(`#entryBody .a-row[data-id="${id}"]`));
  const exit=slideOutRow(row);
  try{
    applyData(await removeEntry(id));
  }catch(error){
    toast('That didn’t delete. '+error.message,'error');
    /* The row may already be mid-exit; put it back. */
    render();
    return;
  }finally{
    deletesInFlight.delete(key);
  }
  offerUndo(entry);
  await exit;
  /* Do not leave the editor pointed at a row that no longer exists. */
  if(parsedState.editId!==null && String(parsedState.editId)===String(id)) clearParsed();
  render();
}

function renderEntries(){
  const body=document.getElementById('entryBody');
  const empty=document.getElementById('emptyState');
  const noResults=document.getElementById('noResults');
  const search=/** @type {HTMLInputElement | null} */ (document.getElementById('entriesSearch'))?.value||'';
  body.replaceChildren();
  if(data.entries.length===0){
    empty.classList.add('is-visible');
    noResults.hidden=true;
    return;
  }
  empty.classList.remove('is-visible');
  const groups=groupedEntries(search);
  if(groups.length===0){ noResults.hidden=false; return; }
  noResults.hidden=true;
  groups.forEach(g=>{
    const section=document.createElement('section'); section.className='a-day';
    const head=document.createElement('header'); head.className='a-day__head';
    const date=document.createElement('div'); date.className='a-day__date';
    addText(date,'strong',dayNum(g.date));
    addText(date,'span',`${monthShort(g.date)} · ${dayLabel(g.date)}`);
    head.appendChild(date);
    addText(head,'span',`${g.entries.length} ${g.entries.length===1?'entry':'entries'} · ${fmt(g.total.calories)} kcal`,'a-day__total');
    section.appendChild(head);
    g.entries.forEach(e=>section.appendChild(entryRow(e,true)));
    body.appendChild(section);
  });
}

document.getElementById('entriesSearch')?.addEventListener('input', renderEntries);

function renderTodayMenu(t){
  const wrap=document.getElementById('todayMenu');
  wrap.replaceChildren();
  const entries=data.entries.filter(e=>e.date===today());
  entries.forEach(e=>wrap.appendChild(entryRow(e,false)));
  document.getElementById('todayMenuSection').hidden=t.count===0;
  document.getElementById('todayMenuNote').textContent=`${t.count} ${t.count===1?'entry':'entries'} · ${fmt(t.calories)} kcal`;
}

function renderMacroPlate(t){
  const proteinCal=t.protein*4;
  const carbsCal=t.carbs*4;
  const fatCal=t.fat*9;
  const total=proteinCal+carbsCal+fatCal;
  const ring=document.getElementById('macroPlateRing');
  const plate=document.getElementById('macroPlate');
  if(total>0){
    const proteinPct=(proteinCal/total)*100;
    const carbsPct=(carbsCal/total)*100;
    const fatPct=Math.max(0,100-proteinPct-carbsPct);
    ring.style.background=`conic-gradient(var(--macro-protein) 0 ${proteinPct}%, var(--macro-carbs) ${proteinPct}% ${proteinPct+carbsPct}%, var(--macro-fat) ${proteinPct+carbsPct}% 100%)`;
    ring.classList.remove('is-empty');
    plate.setAttribute('aria-label',`Today's macro split: ${Math.round(proteinPct)}% protein, ${Math.round(carbsPct)}% carbs, ${Math.round(fatPct)}% fat. ${fmt(t.calories)} calories logged.`);
  }else{
    ring.style.background='';
    ring.classList.add('is-empty');
    plate.setAttribute('aria-label',`No macros logged today. ${fmt(t.calories)} calories logged.`);
  }
  document.getElementById('macroPlateCalories').textContent=fmt(t.calories);
}

function renderSummary(){
  const tt=totalsForDate(data.entries,today());
  const goal=data.calorie_goal;
  const pct=goal>0?Math.min(100,(tt.calories/goal)*100):0;
  const remaining=goal-tt.calories;
  const dateText=longDate(today());
  document.getElementById('headerDate').textContent=dateText;
  const empty=tt.count===0;
  document.getElementById('todayInvite').hidden=!empty;
  document.getElementById('todayStats').hidden=empty;
  document.getElementById('todayCalories').textContent=fmt(tt.calories);
  document.getElementById('todayGoal').textContent=fmt(goal);
  const deck=document.getElementById('todayDeck');
  deck.hidden=remaining>=0;
  deck.textContent=remaining>=0?'':`${fmt(Math.abs(remaining))} over today. Tomorrow starts fresh.`;
  document.getElementById('todayRemaining').textContent=remaining>=0?`${fmt(remaining)} to go`:`${fmt(Math.abs(remaining))} over`;
  document.getElementById('todayProtein').textContent=fmt(tt.protein);
  document.getElementById('todayCarbs').textContent=fmt(tt.carbs);
  document.getElementById('todayFat').textContent=fmt(tt.fat);
  renderMacroPlate(tt);
  document.getElementById('todayTarget').textContent=fmt(goal);
  document.getElementById('todayTargetNote').textContent=`calories · ${Math.round(pct)}% used`;
  const bar=document.getElementById('todayProgressBar');
  bar.style.width=pct+'%';
  bar.parentElement.setAttribute('aria-valuenow',String(Math.round(pct)));
  renderTodayMenu(tt);
}

function renderGoal(){
  const input=/** @type {HTMLInputElement} */ (document.getElementById('goalInput'));
  if(document.activeElement!==input) input.value=String(data.calorie_goal);
  const goal=data.calorie_goal;
  const tt=totalsForDate(data.entries,today());
  const pct=goal>0?Math.min(100,(tt.calories/goal)*100):0;
  const remaining=goal-tt.calories;
  document.getElementById('goalFigure').textContent=fmt(goal);
  document.getElementById('goalTodayCalories').textContent=`${fmt(tt.calories)} eaten today`;
  document.getElementById('goalRemaining').textContent=remaining>=0?`${fmt(remaining)} to go`:`${fmt(Math.abs(remaining))} over`;
  const bar=document.getElementById('goalProgressBar');
  bar.style.width=pct+'%';
  bar.parentElement.setAttribute('aria-valuenow',String(Math.round(pct)));
}

document.getElementById('saveGoal').addEventListener('click', async ()=>{
  const g=parseFloat(/** @type {HTMLInputElement} */ (document.getElementById('goalInput')).value);
  const goalInput=/** @type {HTMLInputElement} */ (document.getElementById('goalInput'));
  clearInlineErrors();
  if(isNaN(g)||g<1){ showInlineError(goalInput,'Give the target a number above zero.'); goalInput.focus(); return; }
  try{
    applyData(await setGoal(Math.round(g)));
  }catch(error){
    toast('That didn’t save. '+error.message,'error');
    return;
  }
  /* render() repaints the target, so the toast is the confirmation. */
  render();
  toast('Target set to '+fmt(data.calorie_goal)+' calories a day.','success');
});

/** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-goal-preset]')).forEach(btn=>btn.addEventListener('click',()=>{
  /** @type {HTMLInputElement} */ (document.getElementById('goalInput')).value=btn.dataset.goalPreset;
  /** @type {HTMLInputElement} */ (document.getElementById('goalInput')).focus();
}));

/* Each panel keeps its own meal choice. Log starts on breakfast; Create starts
   with nothing chosen, so the writer names the meal instead of the page guessing. */
/**
 * @param {HTMLElement} root
 * @param {{initial?: string|null, onChange?: ((meal: string)=>void)|null}} [options]
 */
function bindMealGroup(root,{initial='breakfast',onChange=null}={}){
  const chips=/** @type {HTMLElement[]} */ (Array.from(root.querySelectorAll('.meal-chip')));
  const set=(meal)=>chips.forEach(chip=>{
    const on=Boolean(meal)&&chip.dataset.meal===meal;
    chip.classList.toggle('active',on);
    chip.setAttribute('aria-pressed',String(on));
  });
  chips.forEach(chip=>chip.addEventListener('click',()=>{
    set(chip.dataset.meal);
    if(onChange) onChange(chip.dataset.meal);
  }));
  set(initial);
  return {
    set,
    /* An empty string means the writer has not named a meal yet. */
    meal:()=>{
      const active=chips.find(chip=>chip.classList.contains('active'));
      return (active&&active.dataset.meal)||'';
    },
    focus:()=>{ if(chips[0]) chips[0].focus(); },
  };
}

const logMealGroup=bindMealGroup(/** @type {HTMLElement} */ (document.getElementById('panel-add')));
const alchemistMealGroup=bindMealGroup(
  /** @type {HTMLElement} */ (document.getElementById('alchemistMeals')),
  {initial:null,onChange:()=>{
    clearMealGroupError();
    refreshRecipeCards();
  }}
);

const cuisineSelect=/** @type {HTMLSelectElement} */ (document.getElementById('alchemistCuisine'));
function cuisineName(value){
  const option=Array.from(cuisineSelect.options).find(item=>item.value===value);
  const label=option&&option.textContent?option.textContent.trim():'';
  return label||value||'Any cuisine';
}
cuisineSelect.addEventListener('change',()=>{
  if(recipeCards.length===0) return;
  const status=document.getElementById('alchemistStatus');
  if(cuisineSelect.value===recipeBatchCuisine){
    status.textContent='Three ideas, freshly invented. Nutrition is an estimate.';
    return;
  }
  status.textContent='Cuisine changed to '+cuisineName(cuisineSelect.value)
    +'. Press Create a meal for a new batch.';
});

function render(){ renderEntries(); renderSummary(); renderGoal(); }

/* ---------- the journal id: restore it or delete the journal ---------- */

const journalIdInput=/** @type {HTMLInputElement} */ (document.getElementById('journalIdInput'));
const restoreStatus=document.getElementById('restoreStatus');
journalIdInput.value=ensureJournalId();

document.getElementById('restoreIdBtn').addEventListener('click',async()=>{
  try{
    setJournalId(journalIdInput.value);
    applyData(await read());
    journalIdInput.value=ensureJournalId();
    render();
    restoreStatus.textContent='Journal opened.';
    toast('Journal restored.','success');
  }catch(error){
    restoreStatus.textContent='That id didn’t open. '+error.message;
  }
});

document.getElementById('deleteJournalBtn').addEventListener('click',async()=>{
  if(!confirm('Delete this journal? Every meal and the daily goal go with it. This can’t be undone.')) return;
  try{
    applyData(await wipeJournal());
    render();
    restoreStatus.textContent='Journal deleted. A fresh one starts now.';
    toast('Journal deleted.','success');
  }catch(error){
    restoreStatus.textContent='That didn’t delete. '+error.message;
  }
});


async function loadTimeouts(){
  timeoutConfig=await Config.load();
  if(timeoutConfig.source==='fallback'){
    configNotice.textContent=Config.describeFallback(timeoutConfig);
    configNotice.hidden=false;
  }
  mountKeySettings(document.getElementById('keySlot'),{
    provider:timeoutConfig.provider,
    keyRequired:timeoutConfig.keyRequired,
    freeTries:timeoutConfig.freeTries,
    modelDefault:timeoutConfig.model,
    open:()=>activateTab('settings'),
  });
  applyKeyIntro(timeoutConfig.provider);
}

/* A deployment with its own model has nothing to paste, so the Key tab must not
   keep asking for one. */
function applyKeyIntro(provider){
  if(provider!=='local') return;
  const kicker=document.getElementById('keyKicker');
  const heading=document.getElementById('keyHeading');
  const deck=document.getElementById('keyDeck');
  const note=document.getElementById('keyNoteText');
  if(kicker) kicker.textContent='The local model';
  if(heading) heading.innerHTML='No key,<br /><em>no setup.</em>';
  if(deck) deck.textContent='This copy of the app runs its own model. Estimate and Create a meal work without a key.';
  if(note) note.textContent='Nothing here is sent to OpenRouter. There is no key to paste or keep.';
}

/* ---------- optional accounts: boot, header, and History ---------- */

const AUTH_CONFIG_TIMEOUT_MS=5000;

function authStorage(){
  try{ return localStorage; }catch{ return null; }
}

/* Every request the account session makes (sync preview/resolution and its
   account journal read) is meaningless without a Bearer token, and those
   requests use the raw Firebase token directly. A THROWN provider already
   rejects before fetch in the shared request.js (and the registered getToken
   now throws for an authenticated null token), but a NULL/empty token RESULT
   still degrades to a genuine anonymous request there. For an account read that
   would return the DEVICE journal, which the session could publish as a
   successfully synced account document ("Synced" on device data). This
   fetchImpl closes that remaining gap: requiring the Authorization header makes
   any session-internal request without a token fail, so the session surfaces
   `unavailable` and the header shows "Sync unavailable" instead. */
/** @param {any} options */
function sessionRequest(options){
  return sendJson({
    ...options,
    fetchImpl:(path,init)=>{
      const headers=/** @type {any} */ (init.headers||{});
      if(!headers.Authorization) throw new Error('Account session token is unavailable.');
      return fetch(path,init);
    },
  });
}

/* Legacy ct_data rows move into the unclaimed device journal. The session calls
   this before an account sync resolution; the boot also calls the same read +
   claimBrowserEntries pair itself, but only in pure device mode. */
async function migrateDevice(){
  return claimBrowserEntries(await read());
}

async function fetchAuthConfig(){
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),AUTH_CONFIG_TIMEOUT_MS);
  try{
    const response=await fetch('/api/auth/config',{
      headers:{Accept:'application/json'},
      cache:'no-store',
      signal:controller.signal,
    });
    if(!response.ok) return null;
    return await response.json();
  }catch{
    return null; // auth disabled or unavailable: anonymous startup continues
  }finally{
    clearTimeout(timer);
  }
}

/* Apply an account document, or reread the device journal when passed null.
   The real handler is async so the mount renders only after the read settles. */
/** @param {any|null} document */
async function onAuthDocument(document){
  if(document){ applyData(document); return; }
  try{
    applyData(await read());
    journalIdInput.value=ensureJournalId();
  }catch(error){
    toast('The journal didn’t load. Check your connection — your entries are safe on the server.','error');
  }
}

/** @param {any} _error */
function onAuthError(_error){
  toast('Account sync is unavailable. Your device journal is still here.','error');
}

async function startAuth(){
  const config=await fetchAuthConfig();
  const enabled=Boolean(config&&config.enabled===true);
  const firebase=enabled?createFirebaseClient({
    apiKey:config.apiKey,
    authDomain:config.authDomain,
    projectId:config.projectId,
    appId:config.appId,
  }):null;

  const session=createAuthSession({
    firebase,
    getDeviceId:ensureJournalId,
    setDeviceId:setJournalId,
    resetDeviceId:resetJournalId,
    request:sessionRequest,
    storage:authStorage(),
    migrateDevice,
  });

  /* Resolve auth before the active journal read. With auth disabled this is a
     synchronous state change: no Firebase client, no CDN, and no popup. With
     auth enabled the Firebase startup is bounded and resolves signed-out when
     the CDN or config is missing, so anonymous startup still completes. */
  await session.start();

  const dialog=createAuthDialog(session,{getDeviceEntries:()=>data.entries.length});
  const mount=mountFoodJournalAuth({
    session,dialog,
    onDocument:onAuthDocument,
    onRender:render,
    onError:onAuthError,
  });
  mount.render(session.snapshot()); // paint only; never auto-opens the dialog
  /* The key module follows the account: an account key lives on the server,
     so it only reads the account state the session publishes. */
  const applyKeyAccount=(snap)=>setAccount(snap.status,snap.user?snap.user.uid:null);
  session.onChange(applyKeyAccount);
  applyKeyAccount(session.snapshot());
  return {session,authDisabled:!firebase};
}

/* Load the active journal after auth resolution. An authenticated session
   already read (and owns) its account document during resolution; device mode
   reads the per-browser journal. The legacy ct_data migration runs only when
   auth is disabled, because an enabled session's migrateDevice already did it. */
async function reconcileJournal(session,authDisabled){
  const snap=session?session.snapshot():null;
  if(snap&&snap.status==='authenticated'&&snap.document){
    applyData(snap.document);
    return;
  }
  try{
    const doc=await read();
    applyData(doc);
    journalIdInput.value=ensureJournalId();
    if(authDisabled){
      const claim=await claimBrowserEntries(doc);
      if(claim.document) applyData(claim.document);
      if(claim.moved) toast(`Moved ${claim.moved} ${claim.moved===1?'entry':'entries'} from this browser into your journal.`,'success');
      if(claim.skipped) toast(`${claim.skipped} ${claim.skipped===1?'entry':'entries'} couldn’t be read, so they stayed in this browser.`,'error');
    }
  }catch(error){
    toast('The journal didn’t load. Check your connection — your entries are safe on the server.','error');
  }
}

async function boot(){
  /* Config/timeout loading starts in parallel with auth boot, as before. */
  timeoutReady=loadTimeouts();
  const auth=await startAuth();        // resolve auth before the active read
  await reconcileJournal(auth.session,auth.authDisabled);
  render();                            // first paint uses the existing render
  await timeoutReady;
}
boot();
