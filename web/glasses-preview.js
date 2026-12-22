// The scenic frame is presentation only. The dashboard explicitly chooses
// demo=1 for an isolated practice cook; preview=1 alone does not change state.
const preview = new URLSearchParams(location.search).get('preview') === '1';

if (preview) {
  document.documentElement.classList.add('glasses-preview');
  document.body.classList.add('glasses-preview');
  const chrome = document.querySelector('.preview-chrome');
  const caption = document.querySelector('.preview-caption');
  const placement = document.querySelector('.preview-placement');
  const stage = document.querySelector('.preview-stage');
  chrome.hidden = false;
  caption.hidden = false;

  function destination(pathname, keepPractice = true) {
    const url = new URL(pathname, location.origin);
    const query = new URLSearchParams(location.search);
    for (const name of keepPractice ? ['recipe', 'demo', 'speed', 'tour'] : ['recipe']) {
      if (query.has(name)) url.searchParams.set(name, query.get(name));
    }
    return url.pathname + url.search;
  }
  document.querySelector('[data-preview-device]').href = destination('/glasses');
  document.querySelector('[data-preview-kitchen]').href = destination('/', false);

  function fitCanvas() {
    const width = document.documentElement.clientWidth;
    // Use one coordinate space for viewport and getBoundingClientRect. Some
    // embedded browsers expose a differently scaled visualViewport height.
    const height = document.documentElement.clientHeight || window.innerHeight;
    const gutter = width < 700 ? 16 : 36;
    const top = chrome.getBoundingClientRect().bottom + (width < 700 ? 16 : 28);
    const bottom = Math.max(36, height - caption.getBoundingClientRect().top + 20);
    const dock=document.querySelector('#showcase-controls');
    const dockTop=dock&&!dock.hidden?dock.getBoundingClientRect().top:height-bottom;
    const availableHeight = Math.max(100, Math.min(height-bottom,dockTop-16) - top);
    const scale = Math.max(0.1, Math.min(1, (width - gutter * 2) / 600, availableHeight / 600));
    const size = 600 * scale;
    const center = width >= 1050 ? width * 0.66 : width / 2;
    const left = Math.max(gutter, Math.min(width - gutter - size, center - size / 2));
    const y = top + Math.max(0, (availableHeight - size) / 2);
    placement.style.left = `${left}px`;
    placement.style.top = `${y}px`;
    placement.style.width = `${size}px`;
    placement.style.height = `${size}px`;
    stage.style.setProperty('--preview-scale', String(scale));
  }

  for (const button of document.querySelectorAll('[data-preview-light]')) {
    button.addEventListener('click', () => {
      document.body.dataset.previewLighting = button.dataset.previewLight;
      for (const other of document.querySelectorAll('[data-preview-light]')) {
        other.setAttribute('aria-pressed', String(other === button));
      }
    });
  }
  document.body.dataset.previewLighting = 'day';

  // The preview's own controls (lighting, Device view, Back to kitchen) are
  // for the laptop's mouse and Tab key. A swipe (arrow key) inside the cooking
  // view never lands on them, so the preview moves like the device view.
  let arrowFrom = null;
  document.addEventListener('keydown', event => {
    if (!event.key.startsWith('Arrow') || !document.activeElement?.closest('.hud-surface')) return;
    arrowFrom = document.activeElement;
    setTimeout(() => { arrowFrom = null; }, 0);
  }, true);
  document.addEventListener('focusin', event => {
    if (!arrowFrom || !chrome.contains(event.target)) return;
    const from = arrowFrom;
    arrowFrom = null;
    if (from.isConnected) from.focus({ preventScroll: true });
  });
  window.addEventListener('resize', fitCanvas);
  window.visualViewport?.addEventListener('resize', fitCanvas);
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(fitCanvas);
    observer.observe(chrome);
    observer.observe(caption);
    const dock=document.querySelector('#showcase-controls');if(dock)observer.observe(dock);
  }
  fitCanvas();
  document.fonts?.ready.then(fitCanvas);
}
