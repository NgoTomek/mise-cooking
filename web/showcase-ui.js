import {SHOWCASE_CHAPTERS, SHOWCASE_DURATION_SECONDS, showcaseFrame} from './showcase.js';

const clock=seconds=>`${Math.floor(seconds/60)}:${String(Math.floor(seconds%60)).padStart(2,'0')}`;

// The demo has its own clock and snapshots. It cannot call a kitchen API or
// mutate an actual cook. Scene changes, pause and seeking all use one timeline.
export function createShowcaseController({recipe,root,modal,onFrame,onPlayback}) {
  // Validate before registering any timer so an incompatible catalogue entry
  // produces one readable unavailable state rather than repeated exceptions.
  showcaseFrame(recipe,0);
  let elapsed=0,playing=true,lastWall=performance.now(),blocked=document.hidden||modal.open,disposed=false;
  root.hidden=false;
  root.innerHTML=`<div class="showcase-story"><span class="showcase-eyebrow">Guided demo · timings compressed</span><h2 id="showcase-title"></h2><p id="showcase-caption"></p></div>
    <div class="showcase-player"><div class="showcase-position"><input id="showcase-position" type="range" min="0" max="${SHOWCASE_DURATION_SECONDS}" step="1" value="0" aria-label="Demo position"><span id="showcase-time">0:00 / ${clock(SHOWCASE_DURATION_SECONDS)}</span></div>
    <div class="showcase-actions"><button type="button" data-action="showcase-previous" aria-label="Previous scene" title="Previous scene">←</button><button type="button" data-action="showcase-toggle">Pause demo</button><button type="button" data-action="showcase-next" aria-label="Next scene" title="Next scene">→</button><button type="button" class="showcase-replay" data-action="showcase-replay" aria-label="Replay demo" title="Replay demo">↶</button><a class="showcase-try" data-action="showcase-try">Try it yourself ↗</a></div></div>`;
  const $=selector=>root.querySelector(selector),slider=$('#showcase-position'),toggle=$('[data-action="showcase-toggle"]');
  const practice=new URL('/glasses',location.origin);
  practice.search=new URLSearchParams({preview:'1',demo:'1',speed:'1',recipe:recipe.id});
  $('[data-action="showcase-try"]').href=practice.pathname+practice.search;
  function advance() {
    const wall=performance.now();
    if(playing&&!blocked)elapsed=Math.min(SHOWCASE_DURATION_SECONDS,elapsed+Math.max(0,wall-lastWall)/1000);
    lastWall=wall;
  }
  function draw() {
    if(disposed)return;
    const frame=showcaseFrame(recipe,elapsed);
    if(frame.ended)playing=false;
    root.dataset.currentChapter=String(frame.chapterIndex);
    root.dataset.playing=String(playing&&!blocked);
    $('#showcase-title').textContent=frame.chapterTitle;
    $('#showcase-caption').textContent=frame.caption;
    $('#showcase-time').textContent=`${clock(elapsed)} / ${clock(SHOWCASE_DURATION_SECONDS)}`;
    if(document.activeElement!==slider)slider.value=String(elapsed);
    slider.setAttribute('aria-valuetext',`${clock(elapsed)} — ${frame.chapterTitle}`);
    toggle.textContent=playing?'Pause demo':'Resume demo';
    toggle.disabled=frame.ended;
    $('[data-action="showcase-previous"]').disabled=elapsed===0;
    $('[data-action="showcase-next"]').disabled=frame.chapterIndex===SHOWCASE_CHAPTERS.length-1;
    onFrame(frame,{playing:playing&&!blocked});
  }
  // Seeking resets the current clip even if the cook still presents the same
  // step, so the app's render signature alone is not enough to restart media.
  function seek(value) {elapsed=Math.max(0,Math.min(SHOWCASE_DURATION_SECONDS,Number(value)||0));lastWall=performance.now();draw();onPlayback(playing&&!blocked,{restart:true});}
  function click(event) {
    const action=event.target.closest('[data-action]')?.dataset.action;
    if(!action||action==='showcase-try')return;
    advance();
    if(action==='showcase-toggle'){playing=!playing;lastWall=performance.now();draw();onPlayback(playing&&!blocked);}
    if(action==='showcase-replay'){playing=true;seek(0);}
    if(action==='showcase-next'){const next=SHOWCASE_CHAPTERS.find(chapter=>chapter.at>elapsed+.01);if(next)seek(next.at);}
    if(action==='showcase-previous'){const index=SHOWCASE_CHAPTERS.findLastIndex(chapter=>chapter.at<=elapsed);seek(SHOWCASE_CHAPTERS[Math.max(0,index-1)].at);}
  }
  const input=()=>{advance();seek(slider.value);};
  function syncBlock() {
    advance();
    const next=document.hidden||modal.open;
    if(next!==blocked){blocked=next;lastWall=performance.now();draw();onPlayback(playing&&!blocked);}
  }
  root.addEventListener('click',click);slider.addEventListener('input',input);
  document.addEventListener('visibilitychange',syncBlock);
  const observer=new MutationObserver(syncBlock);observer.observe(modal,{attributes:true,attributeFilter:['open']});
  const timer=setInterval(()=>{advance();draw();},250);
  draw();
  return {dispose(){disposed=true;clearInterval(timer);observer.disconnect();root.removeEventListener('click',click);slider.removeEventListener('input',input);document.removeEventListener('visibilitychange',syncBlock);onPlayback(false);}};
}
