/* Glasses pairing: the glasses show a 4-digit code, the owner's phone or
 * laptop (holding the kitchen key) claims it, the glasses approve that phone
 * with one pinch, and only then receive their own device token. Tokens,
 * pairing IDs and claim IDs never go into URLs, QR codes, logs or the
 * console: they travel in request headers. */
import {kitchenAddress} from './state.js';
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const DEVICE_TOKEN_KEY='mise.device';
export const PAIR_POLL_MS=1500;
export const PAIR_CODE_DIGITS=4;

// localStorage survives a glasses restart; sessionStorage is the fallback
// when it is unavailable. Either may throw in a restricted webview.
const stores=()=>[()=>window.localStorage,()=>window.sessionStorage];
export function readDeviceToken(){
  for(const store of stores()){try{const value=store().getItem(DEVICE_TOKEN_KEY);if(value)return value;}catch{/* next store */}}
  return '';
}
export function rememberDeviceToken(value){
  let saved=false;
  for(const store of stores()){
    try{
      if(value&&!saved){store().setItem(DEVICE_TOKEN_KEY,value);saved=true;}
      else store().removeItem(DEVICE_TOKEN_KEY);
    }catch{/* storage is optional; the token then lasts for this page */}
  }
  return saved;
}

export function pairingViewHTML(code){
  const digits=String(code||'').split('');
  return `<section class="pairing-view" aria-labelledby="pairing-heading">
    <h1 id="pairing-heading" tabindex="-1">Pair these glasses</h1>
    <p class="pairing-code" data-pairing-code aria-label="Code ${esc(digits.join(' '))}">${code?esc(code):'······'}</p>
    <p class="pairing-instruction">On your phone, open ${esc(kitchenAddress())} <span class="nowrap">→ Pair glasses</span></p>
    <p class="pairing-status" data-pairing-status role="status"></p>
    <button class="button quiet pairing-key" data-action="pairing-use-key">Use kitchen key</button>
  </section>`;
}

// Shown on the glasses once a phone has entered the code. Approve is the
// focused control, so one pinch pairs; "Not me" rejects the phone.
export function approvalViewHTML(phone){
  return `<section class="pairing-view pairing-approval" aria-labelledby="pairing-heading">
    <h1 id="pairing-heading" tabindex="-1">Pair with this ${esc(phone||'phone or computer')}?</h1>
    <p class="pairing-instruction">A phone entered your code just now.</p>
    <div class="pairing-choices"><button class="button primary pairing-approve" data-action="pairing-approve">Approve</button><button class="button quiet pairing-decline" data-action="pairing-decline">Not me</button></div>
    <p class="pairing-status" data-pairing-status role="status"></p>
  </section>`;
}

// While waiting, the code is replaced about once a minute; the server also
// retires any code that was claimed, declined or has expired.
export const PAIR_ROTATE_MS=60000;

// The current pairing ID is kept for this tab only (sessionStorage, never a
// URL or the console), so a reload replaces the code it was showing instead
// of leaving it claimable, and resumes an approval a phone already started.
export const PAIRING_ID_KEY='mise.pairing';
export const sessionPairingMemory={
  read(){try{return window.sessionStorage.getItem(PAIRING_ID_KEY)||'';}catch{return '';}},
  write(value){try{if(value)window.sessionStorage.setItem(PAIRING_ID_KEY,value);else window.sessionStorage.removeItem(PAIRING_ID_KEY);}catch{/* optional */}},
};

// Runs the glasses side: request a code, poll its status, rotate it while it
// waits, show the approval when a phone claims it, and hand the device token
// from an approval to onPaired exactly once.
export function createGlassesPairing({api,root,onPaired,onView=()=>{},wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)),now=()=>Date.now(),memory=sessionPairingMemory}){
  let active=false,run=0,pending=null,shownAt=0,view='code',deciding=false,notice='';
  const status=text=>{const el=root().querySelector('[data-pairing-status]');if(el&&el.textContent!==text)el.textContent=text;};
  const showCode=code=>{
    const el=view==='code'&&root().querySelector('[data-pairing-code]');
    if(!el){root().innerHTML=pairingViewHTML(code);view='code';onView('code');return;}
    el.textContent=code;el.setAttribute('aria-label','Code '+String(code).split('').join(' '));
  };
  const showApproval=phone=>{
    if(view==='approval')return;
    view='approval';root().innerHTML=approvalViewHTML(phone);onView('approval');
  };
  const hold=next=>{pending=next;memory.write(next?.pairId||'');};
  // A fresh code: forget the old one and show a placeholder until it arrives.
  const restart=message=>{hold(null);notice=message||'';root().innerHTML=pairingViewHTML('');view='code';onView('code');status(notice||'Getting a new code…');};
  async function loop(id){
    let failures=0;
    const live=()=>active&&id===run;
    while(live()){
      if(deciding){await wait(100);continue;}
      if(!pending){
        // After a reload the remembered code is replaced in the same step.
        const previous=memory.read();
        try{
          const next=await api('/api/pair/start',{method:'POST',...(previous?{headers:{'X-Mise-Pair':previous}}:{})});
          if(!live())return;
          hold(next);failures=0;shownAt=now();
        }catch(error){
          if(!live())return;
          if(error.status===409&&previous){
            // A phone entered that code just before the reload: resume its approval.
            // Its code is unknown here, so a code still waiting is replaced at once.
            pending={pairId:previous,code:''};shownAt=now()-PAIR_ROTATE_MS;continue;
          }
          if(previous)memory.write('');
          status(error.status===429?error.message:'Connecting to your kitchen…');
          await wait(error.status===429?10000:Math.min(10000,1500*2**Math.min(failures++,3)));continue;
        }
        showCode(pending.code);status(notice||'Waiting for your phone…');notice='';
      }
      await wait(PAIR_POLL_MS);
      if(!live()||deciding)continue;
      const asked=pending;
      try{
        const result=await api('/api/pair/status',{headers:{'X-Mise-Pair':asked.pairId}});
        if(!live()||deciding||asked!==pending)continue;
        failures=0;
        if(result.state==='claimed'){showApproval(result.phone);continue;}
        if(result.state==='cancelled'){restart('The phone cancelled. Here is a new code.');continue;}
        if(result.state==='expired'){
          const wasApproval=view==='approval';restart(wasApproval?'The phone took too long. Here is a new code.':'');continue;
        }
        if(view!=='code')restart('');
        else status('Waiting for your phone…');
        if(now()-shownAt>=PAIR_ROTATE_MS){
          // Rotate: the server deletes the old code in the same step. A code a
          // phone entered a moment ago is kept (409); its approval comes next.
          try{
            const next=await api('/api/pair/start',{method:'POST',headers:{'X-Mise-Pair':asked.pairId}});
            if(!live()||deciding||asked!==pending)continue;
            hold(next);shownAt=now();showCode(next.code);
          }catch(error){
            if(!live())return;
            // Busy or offline: the current code stays valid; try again later.
            if(error.status!==409)shownAt=now()-PAIR_ROTATE_MS+10000;
          }
        }
      }catch{
        if(!live())return;
        status('Reconnecting…');await wait(Math.min(10000,1500*2**Math.min(failures++,3)));
      }
    }
  }
  async function decide(kind){
    if(!active||deciding||view!=='approval'||!pending)return;
    deciding=true;const id=run,asked=pending;
    for(const button of root().querySelectorAll('[data-action^="pairing-"]'))button.disabled=true;
    status(kind==='approve'?'Pairing…':'Declining…');
    try{
      const result=await api(`/api/pair/${kind}`,{method:'POST',headers:{'X-Mise-Pair':asked.pairId}});
      if(!active||id!==run)return;
      if(kind==='approve'&&result.state==='paired'&&result.deviceToken){active=false;hold(null);onPaired(result.deviceToken);return;}
      restart(kind==='approve'?'':'Declined. Here is a new code.');
    }catch(error){
      if(!active||id!==run)return;
      restart(error.status===409?'That request expired. Here is a new code.':'Could not reach your kitchen. Here is a new code.');
    }finally{if(id===run)deciding=false;}
  }
  return {
    get active(){return active;},
    get view(){return view;},
    start(){if(active)return;active=true;pending=null;view='code';notice='';root().innerHTML=pairingViewHTML('');onView('code');status('Getting a code…');loop(++run);},
    // Leaving pairing (signed in with the key, or paired) retires a code
    // still on show, so it cannot be claimed after the glasses moved on.
    stop(){
      const shown=active&&pending?.pairId;
      active=false;hold(null);deciding=false;run++;
      if(shown)api('/api/pair/cancel',{method:'POST',headers:{'X-Mise-Pair':shown},keepalive:true}).catch(()=>{});
    },
    approve(){return decide('approve');},
    decline(){return decide('decline');},
  };
}

export function pairDialogHTML(){
  return `<form id="pair-form" class="form-stack" novalidate>
    <p class="form-help">Open Mise on your glasses. Enter the ${PAIR_CODE_DIGITS}-digit code they show.</p>
    <label>Code on your glasses<input id="pair-code" class="pair-code-input" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{${PAIR_CODE_DIGITS}}" maxlength="${PAIR_CODE_DIGITS}" required autocapitalize="none" spellcheck="false"></label>
    <div class="form-error" id="pair-error" role="alert"></div>
    <button class="button primary" type="submit">Pair</button>
  </form>
  <div class="pair-secondary"><button class="button quiet" data-action="forget-glasses">Forget paired glasses</button></div>`;
}

export function pairWaitingHTML(){
  return `<p class="answer pair-waiting" role="status">Waiting for approval on your glasses…</p><p class="form-help">Pinch <strong>Approve</strong> on your glasses.</p><button class="button quiet" data-action="close-dialog">Cancel</button>`;
}
export function pairedHTML(){
  return `<p class="answer pair-success" role="status">Glasses paired</p><p class="form-help">Now choose a recipe here. Start it and your glasses switch to it.</p><button class="button primary" data-action="pair-choose-recipe">Now choose a recipe</button>`;
}
export function pairDeclinedHTML(){
  return `<p class="answer pair-declined" role="status">Declined on the glasses</p><p class="form-help">If that was you, enter the new code your glasses show.</p><button class="button primary" data-action="pair-glasses">Enter the new code</button>`;
}
export function pairExpiredHTML(){
  return `<p class="answer pair-declined" role="status">Not approved in time</p><p class="form-help">Your glasses show a new code. Enter it to try again.</p><button class="button primary" data-action="pair-glasses">Enter the new code</button>`;
}

const when=value=>{
  try{return new Date(value).toLocaleString(undefined,{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});}
  catch{return '';}
};
export function forgottenHTML(){
  return '<p class="answer" role="status">Paired glasses forgotten. They will show a new code to pair again.</p><button class="button primary" data-action="close-dialog">Done</button>';
}
export function devicesHTML(devices){
  if(!devices.length)return '<p class="answer" role="status">No glasses are paired.</p>';
  return `<ul class="paired-devices">${devices.map(device=>`<li><strong>${esc(device.label)}</strong><span>Paired ${esc(when(device.createdAt))} · last used ${esc(when(device.lastSeen))}</span></li>`).join('')}</ul>
    <p class="form-help">Forgetting signs out every paired pair of glasses. They will show a new code to pair again.</p>
    <button class="button primary" data-action="confirm-forget-glasses">Forget ${devices.length===1?'paired glasses':`all ${devices.length} paired glasses`}</button>`;
}
