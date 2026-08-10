(function injectTanyuHook() {
  if (window.__tanyuOaContentScriptLoaded) return;
  window.__tanyuOaContentScriptLoaded = true;

  const script = document.createElement("script");
  script.src = chrome.runtime.getURL("page_hook.js");
  script.async = false;
  script.onload = () => script.remove();
  (document.documentElement || document.head || document.body).appendChild(script);

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data || {};
    if (data.source !== "tanyu-oa-page-hook" || data.type !== "knowledge-event") return;
    chrome.runtime.sendMessage({ type: "tanyu_knowledge_event", event: data.event || {} });
  });
})();
