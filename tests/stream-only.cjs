// Suites written for the streaming path (warm next clip, patient loading,
// request counts, network src) keep testing it: every context this browser
// makes stores localStorage 'mise.media' = 'stream' before the app loads, so
// Get ready never downloads and clips stream exactly as before. The Get-ready
// path itself is covered by tests/get-ready-ui.cjs.
function streamingOnly(browser){
  const newContext=browser.newContext.bind(browser);
  browser.newContext=async(...args)=>{
    const context=await newContext(...args);
    await context.addInitScript(()=>{try{localStorage.setItem('mise.media','stream');}catch{/* opaque origins */}});
    return context;
  };
  return browser;
}
module.exports={streamingOnly};
