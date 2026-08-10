(function installTanyuKnowledgeHook() {
  if (window.__tanyuOaPageHookLoaded) return;
  window.__tanyuOaPageHookLoaded = true;

  const MAX_BODY_LENGTH = 220000;
  const MUTATION_KEYWORDS = [
    "add",
    "create",
    "delete",
    "remove",
    "save",
    "update",
    "enable",
    "disable",
    "open",
    "close",
    "switch",
  ];

  function bodyToText(body) {
    if (body == null) return "";
    if (typeof body === "string") return body;
    if (body instanceof URLSearchParams) return body.toString();
    if (body instanceof FormData) {
      const object = {};
      for (const [key, value] of body.entries()) object[key] = typeof value === "string" ? value : "[file]";
      return JSON.stringify(object);
    }
    if (body instanceof Blob || body instanceof ArrayBuffer) return "";
    try {
      return JSON.stringify(body);
    } catch {
      return String(body);
    }
  }

  function clipBody(text) {
    const value = String(text || "");
    return value.length > MAX_BODY_LENGTH ? value.slice(0, MAX_BODY_LENGTH) : value;
  }

  function requestInfo(input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const method = String((init && init.method) || (input && input.method) || "GET").toUpperCase();
    const body = init && Object.prototype.hasOwnProperty.call(init, "body") ? init.body : (input && input.body);
    return { url: String(url || ""), method, requestBody: clipBody(bodyToText(body)) };
  }

  function eventAction(url, method) {
    const text = String(url || "").toLowerCase();
    if (!text.includes("knowledge-card")) return "";
    if (method === "GET") return "";
    if (text.includes("page") || text.includes("detail")) return "";
    if (text.includes("delete") || text.includes("remove")) return "deleted";
    if (text.includes("add") || text.includes("create")) return "added";
    if (MUTATION_KEYWORDS.some((word) => text.includes(word))) return "updated";
    return method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE" ? "updated" : "";
  }

  function emitKnowledgeEvent(info, responseText, status) {
    const action = eventAction(info.url, info.method);
    if (!action) return;
    window.postMessage({
      source: "tanyu-oa-page-hook",
      type: "knowledge-event",
      event: {
        action,
        url: info.url,
        method: info.method,
        status,
        requestBody: info.requestBody || "",
        responseBody: clipBody(responseText || ""),
        at: new Date().toISOString(),
        pageUrl: location.href,
      },
    }, "*");
  }

  const originalFetch = window.fetch;
  if (typeof originalFetch === "function") {
    window.fetch = async function tanyuHookedFetch(input, init) {
      const info = requestInfo(input, init);
      const response = await originalFetch.apply(this, arguments);
      try {
        const clone = response.clone();
        clone.text().then((text) => emitKnowledgeEvent(info, text, response.status)).catch(() => {});
      } catch {
        // Keep the page request untouched even if event capture fails.
      }
      return response;
    };
  }

  const OriginalXhr = window.XMLHttpRequest;
  if (typeof OriginalXhr === "function") {
    const originalOpen = OriginalXhr.prototype.open;
    const originalSend = OriginalXhr.prototype.send;
    OriginalXhr.prototype.open = function tanyuHookedOpen(method, url) {
      this.__tanyuOaInfo = { method: String(method || "GET").toUpperCase(), url: String(url || ""), requestBody: "" };
      return originalOpen.apply(this, arguments);
    };
    OriginalXhr.prototype.send = function tanyuHookedSend(body) {
      const info = this.__tanyuOaInfo || { method: "GET", url: "", requestBody: "" };
      info.requestBody = clipBody(bodyToText(body));
      this.__tanyuOaInfo = info;
      this.addEventListener("loadend", () => {
        try {
          emitKnowledgeEvent(info, this.responseText || "", this.status);
        } catch {
          // Keep the page request untouched even if event capture fails.
        }
      });
      return originalSend.apply(this, arguments);
    };
  }
})();
