// Opt-in input log for the first physical-glasses session: /glasses?debug=input.
// It only observes. Listeners are passive, never prevent or stop an event, and
// the panel ignores pointer input and stays out of focus order. Nothing is sent
// or stored; the log disappears on reload.
if(new URLSearchParams(location.search).get('debug')==='input'){
  const lines=[],started=performance.now();
  let loadLine='';
  const panel=document.createElement('pre');
  panel.className='input-debug';
  panel.setAttribute('aria-hidden','true');
  document.body.append(panel);
  const describe=node=>{
    if(!(node instanceof Element))return node===document?'document':node===window?'window':String(node?.nodeName||'-');
    const label=node.dataset?.action||node.id||node.getAttribute('aria-label')||node.className||'';
    return `${node.tagName.toLowerCase()}${label?`[${String(label).slice(0,24)}]`:''}`;
  };
  const log=text=>{
    lines.unshift(`${((performance.now()-started)/1000).toFixed(2).padStart(7)} ${text}`);
    lines.length=Math.min(lines.length,5);
    panel.textContent=[loadLine,...lines].filter(Boolean).join('\n');
  };
  // Startup cost, pinned above the event log once the app has drawn its first
  // kitchen or practice screen: time since navigation, the page plus every
  // resource fetched so far, and bytes over the wire (transferSize, else the
  // encoded body). Cross-origin clips without Timing-Allow-Origin report 0 B,
  // so they are counted but their bytes are not.
  const loaded=()=>{
    const at=Number(document.body.dataset.loadedAt)||performance.now();
    const entries=[...performance.getEntriesByType('navigation'),...performance.getEntriesByType('resource')].filter(entry=>entry.startTime<=at);
    const size=entry=>entry.transferSize||entry.encodedBodySize||0;
    const bytes=entries.reduce((total,entry)=>total+size(entry),0);
    const hidden=entries.filter(entry=>!size(entry)&&entry.name&&new URL(entry.name,location.href).origin!==location.origin).length;
    loadLine=`loaded in ${(at/1000).toFixed(1)} s · ${entries.length} requests · ${Math.round(bytes/1024)} KB${hidden?` (${hidden} cross-origin unsized)`:''}`;
    panel.textContent=[loadLine,...lines].filter(Boolean).join('\n');
  };
  if(document.body.dataset.loadedAt)loaded();
  else document.addEventListener('mise:loaded',loaded,{once:true});
  const keyEvent=event=>`${event.type} key=${JSON.stringify(event.key)} code=${event.code||'-'}${event.repeat?' repeat':''} → ${describe(event.target)}`;
  for(const type of ['keydown','keyup'])document.addEventListener(type,event=>log(keyEvent(event)),{capture:true,passive:true});
  for(const type of ['click','dblclick'])document.addEventListener(type,event=>log(`${type} detail=${event.detail} → ${describe(event.target)}`),{capture:true,passive:true});
  for(const type of ['pointerdown','pointerup'])document.addEventListener(type,event=>log(`${type} ${event.pointerType||'-'} → ${describe(event.target)}`),{capture:true,passive:true});
  document.addEventListener('focusin',event=>log(`focus → ${describe(event.target)}`),{capture:true,passive:true});
  document.addEventListener('visibilitychange',()=>log(`visibility ${document.visibilityState}`),{passive:true});
  window.addEventListener('popstate',event=>log(`popstate state=${JSON.stringify(event.state)}`),{passive:true});
  for(const type of ['pagehide','pageshow','blur','focus'])window.addEventListener(type,event=>log(`window ${type}${event.persisted?' persisted':''}`),{passive:true});
  // History depth on every play and pause: the glasses host keeps at most five
  // entries per page, so a count that grows with playback is a defect.
  const depth=()=>{let entries='?';try{entries=window.navigation?.entries?.().length??'?';}catch{}return `history ${history.length}/${entries}`;};
  for(const type of ['play','pause'])document.addEventListener(type,event=>{if(event.target instanceof HTMLMediaElement&&event.target.dataset.warmClip===undefined)log(`video ${type} → ${describe(event.target)} · ${depth()}`);},{capture:true,passive:true});
  // Get ready: whether each step's clip played from the downloaded copy.
  document.addEventListener('mise:clip-source',event=>{let name='';try{name=new URL(event.detail.url).pathname.split('/').pop().slice(0,16);}catch{}log(`clip from ${event.detail.source==='cache'?'cache':'network'}${name?` · ${name}`:''}`);},{passive:true});
  // Download everything: the one navigator.storage.persist() answer.
  document.addEventListener('mise:storage',event=>{const {persist,usage,quota}=event.detail||{};const mb=bytes=>Number.isFinite(bytes)?`${Math.round(bytes/1048576)}`:'?';log(`storage persist ${persist} · ${mb(usage)} of ${mb(quota)} MB used`);},{passive:true});
  for(const type of ['error','stalled','waiting'])document.addEventListener(type,event=>{if(event.target instanceof HTMLMediaElement)log(`video ${type}`);},{capture:true,passive:true});
  // Download speed in clip time: seconds of video buffered per second of real
  // time. Below 1.0× the connection is slower than the clip, so playback must
  // stop to buffer however long it waits. Warm (hidden) clips are labelled.
  const rates=new WeakMap();
  document.addEventListener('progress',event=>{
    const video=event.target;
    if(!(video instanceof HTMLVideoElement)||!video.buffered.length)return;
    const now=performance.now(),ahead=video.buffered.end(video.buffered.length-1);
    const rate=rates.get(video)||{startAt:now,startBuffered:ahead,loggedAt:0};
    rates.set(video,rate);
    const seconds=(now-rate.startAt)/1000;
    if(seconds<1.5||now-rate.loggedAt<2000)return;
    rate.loggedAt=now;
    const duration=Number.isFinite(video.duration)?video.duration:0;
    const speed=(ahead-rate.startBuffered)/seconds;
    log(`${video.dataset.warmClip!==undefined?'warm ':''}clip ${speed.toFixed(2)}× · ${ahead.toFixed(1)}/${duration.toFixed(1)} s buffered`);
  },{capture:true,passive:true});
  const link=navigator.connection;
  log(`input log on · ${innerWidth}×${innerHeight} · history ${history.length}${link?` · ${link.effectiveType||'?'} ~${link.downlink??'?'} Mbps`:''}`);
}
