const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const glassesIcon='<svg viewBox="0 0 96 40" fill="none" aria-hidden="true"><path d="M6 12h27c7 0 10 4 10 10s-4 12-14 12H19C9 34 6 27 6 20V12Zm84 0H63c-7 0-10 4-10 10s4 12 14 12h10c10 0 13-7 13-14V12ZM43 20c3-3 7-3 10 0M6 13 12 5m78 8L84 5" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';

export function glassesConnectionHTML(connection,{recipeTitle='',authRequired=false}={}) {
  const heading=recipeTitle?`<p class="connect-recipe">${esc(recipeTitle)}</p>`:'';
  if(!connection.available)return `<section class="connect-panel" aria-label="Glasses setup">
    ${heading}<div class="connect-unavailable">${glassesIcon}<h3>Mise needs to be online first</h3><p>This local preview can’t connect to your glasses. Once Mise is published, your setup QR code will appear here.</p></div>
    <p class="connect-device">For Meta Ray-Ban Display</p>
    <a class="button outline" href="https://github.com/facebook/meta-wearables-webapp#4-deploy-to-glasses" target="_blank" rel="noopener noreferrer">View Meta’s setup guide ↗</a>
  </section>`;
  return `<section class="connect-panel" aria-label="Glasses setup">
    ${heading}<p class="connect-intro">Scan with your phone to add Mise in the Meta AI app.</p>
    <div class="connect-qr"><img src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(connection.qrSvg)}" alt="QR code to add Mise to Meta Ray-Ban Display" width="248" height="248"></div>
    <p class="connect-device">Meta Ray-Ban Display · Meta AI app required</p>
    <div class="connect-actions"><a class="button primary" href="${esc(connection.installUrl)}">Open Meta AI</a><button class="button outline" data-action="copy-glasses-link">Copy setup link</button><a class="button quiet" href="data:image/svg+xml;charset=utf-8,${encodeURIComponent(connection.qrSvg)}" download="mise-glasses-qr.svg">Save QR</a></div>
    <details class="connect-manual"><summary>Add it manually</summary><ol><li>Open your Display glasses settings in Meta AI.</li><li>Choose App connections → Web apps → Add a web app.</li><li>Name it <strong>Mise</strong> and enter this address.</li></ol><label>App address<input id="glasses-launch-url" readonly value="${esc(connection.launchUrl)}"></label><button class="button quiet" data-action="copy-glasses-url">Copy app address</button></details>
    ${authRequired?'<p class="form-help">When Mise opens, enter your kitchen access key.</p>':''}
  </section>`;
}
