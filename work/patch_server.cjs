const fs = require("fs");
const path = "work/tanyu_polish_server.mjs";
let s = fs.readFileSync(path, "utf8");

const apply = (name, oldStr, newStr) => {
  const idx = s.indexOf(oldStr);
  if (idx < 0) throw new Error("NOT FOUND: " + name);
  s = s.slice(0, idx) + newStr + s.slice(idx + oldStr.length);
  console.log("OK:", name);
};

// 1) makeResponseBody max_output_tokens 4096 -> 2048
apply("makeResponseBody max_output_tokens",
  "    max_output_tokens: 4096,",
  "    max_output_tokens: 2048,");

// 2) makeChatBody max_tokens 4096 -> 2048
apply("makeChatBody max_tokens",
  "    max_tokens: 4096,",
  "    max_tokens: 2048,");

// 3) tryPolishEndpointOnce: first chat attempt uses thinking disabled
apply("tryPolishEndpointOnce attempts",
`  const attempts = [
    { jsonMode: true, usePayload: payload, extra: null },
    { jsonMode: true, usePayload: hardenedPayload(payload), extra: null },
    { jsonMode: false, usePayload: payload, extra: null },
    { jsonMode: false, usePayload: hardenedPayload(payload), extra: null },
  ];`,
`  // 首选关闭思考模式（更快，v4-flash/deepseek-chat 均支持），失败再走常规重试
  const attempts = [
    ...(kind === "chat" ? [{ jsonMode: true, usePayload: payload, extra: { thinking: { type: "disabled" } } }] : []),
    { jsonMode: true, usePayload: payload, extra: null },
    { jsonMode: true, usePayload: hardenedPayload(payload), extra: null },
    { jsonMode: false, usePayload: payload, extra: null },
    { jsonMode: false, usePayload: hardenedPayload(payload), extra: null },
  ];`);

// 4) assemblePolishFromJson: prefer fallbackBuyer (user input) for buyer line
apply("assemblePolishFromJson buyer",
  '  const buyer = norm.buyer_consult || fallbackBuyer || "买家咨询";',
  '  const buyer = fallbackBuyer || norm.buyer_consult || "买家咨询";');

// 5) cleanPolishOutput: restore buyer line on text path
apply("cleanPolishOutput text path",
`    const cleaned = stripPolishMeta(text, mode);
    if (looksLikeValidPolish(cleaned, mode)) return cleaned;
    return null;
  }
  const cleaned = stripPolishMeta(text, mode);
  return looksLikeValidPolish(cleaned, mode) ? cleaned : null;
}`,
String.raw`    const cleaned = stripPolishMeta(text, mode);
    if (looksLikeValidPolish(cleaned, mode)) return restoreBuyerLine(cleaned, payload?.buyerConsult || payload?.item?.q || "", mode);
    return null;
  }
  const cleaned = stripPolishMeta(text, mode);
  return looksLikeValidPolish(cleaned, mode) ? cleaned : null;
}

function restoreBuyerLine(text, fallbackBuyer, mode) {
  const out = String(text || "");
  const fb = String(fallbackBuyer || "").trim();
  if (!fb || (mode !== "direct" && mode !== "logic" && mode !== "logic_refine")) return out;
  const lines = out.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*买家咨询\s*[:：]/.test(lines[i])) {
      lines[i] = "买家咨询：" + fb;
      break;
    }
  }
  return lines.join("\n");
}`);

// 6) polish(): swap loops - chat/completions first, responses fallback
apply("polish loops swap responses first",
`    for (const endpoint of endpointCandidates("responses")) {
      const attempt = await tryPolishEndpointOnce(endpoint, payload, attemptModel, apiKey, mode, "responses");
      if (attempt.ok) return attempt.cleaned;
      const result = attempt.result;
      if (result.ok) {
        errors.push(\`\x24{endpoint}(\x24{attemptModel})：模型返回内容不含完整话术结构（可能只输出了思考过程），已跳过\`);
        continue;
      }

      const message = responseMessage(result);
      errors.push(\`\x24{endpoint}(\x24{attemptModel})：\x24{message}\`);
      if (isAuthFailure(message)) {
        throw new Error(
          \`模型鉴权失败。当前请求地址：\x24{baseUrl}；模型：\x24{attemptModel}。请确认 API Key 是否有效，或第三方兼容服务是否填写了正确 Base URL。原始错误：\x24{message}\`,
        );
      }
      if (!isEndpointMismatch(result, message)) break;
    }

    for (const endpoint of endpointCandidates("chat/completions")) {
      const attempt = await tryPolishEndpointOnce(endpoint, payload, attemptModel, apiKey, mode, "chat");
      if (attempt.ok) return attempt.cleaned;
      const result = attempt.result;
      if (result.ok) {
        errors.push(\`\x24{endpoint}(\x24{attemptModel})：模型返回内容不含完整话术结构（可能只输出了思考过程），已跳过\`);
        continue;
      }

      const message = responseMessage(result);
      errors.push(\`\x24{endpoint}(\x24{attemptModel})：\x24{message}\`);
      if (isAuthFailure(message)) {
        throw new Error(
          \`模型鉴权失败。当前请求地址：\x24{baseUrl}；模型：\x24{attemptModel}。请确认 API Key 是否有效，或第三方兼容服务是否填写了正确 Base URL。原始错误：\x24{message}\`,
        );
      }
      if (!isEndpointMismatch(result, message)) break;
    }
  }`,
`    for (const endpoint of endpointCandidates("chat/completions")) {
      const attempt = await tryPolishEndpointOnce(endpoint, payload, attemptModel, apiKey, mode, "chat");
      if (attempt.ok) return attempt.cleaned;
      const result = attempt.result;
      if (result.ok) {
        errors.push(\`\x24{endpoint}(\x24{attemptModel})：模型返回内容不含完整话术结构（可能只输出了思考过程），已跳过\`);
        continue;
      }

      const message = responseMessage(result);
      errors.push(\`\x24{endpoint}(\x24{attemptModel})：\x24{message}\`);
      if (isAuthFailure(message)) {
        throw new Error(
          \`模型鉴权失败。当前请求地址：\x24{baseUrl}；模型：\x24{attemptModel}。请确认 API Key 是否有效，或第三方兼容服务是否填写了正确 Base URL。原始错误：\x24{message}\`,
        );
      }
      if (!isEndpointMismatch(result, message)) break;
    }

    for (const endpoint of endpointCandidates("responses")) {
      const attempt = await tryPolishEndpointOnce(endpoint, payload, attemptModel, apiKey, mode, "responses");
      if (attempt.ok) return attempt.cleaned;
      const result = attempt.result;
      if (result.ok) {
        errors.push(\`\x24{endpoint}(\x24{attemptModel})：模型返回内容不含完整话术结构（可能只输出了思考过程），已跳过\`);
        continue;
      }

      const message = responseMessage(result);
      errors.push(\`\x24{endpoint}(\x24{attemptModel})：\x24{message}\`);
      if (isAuthFailure(message)) {
        throw new Error(
          \`模型鉴权失败。当前请求地址：\x24{baseUrl}；模型：\x24{attemptModel}。请确认 API Key 是否有效，或第三方兼容服务是否填写了正确 Base URL。原始错误：\x24{message}\`,
        );
      }
      if (!isEndpointMismatch(result, message)) break;
    }
  }`);

// 7) extractBuyerIntent: also swap chat first + thinking disabled (consistency, faster)
apply("extractBuyerIntent loops swap",
`    for (const endpoint of endpointCandidates("responses")) {
      const result = await postJson(endpoint, requestBody(attemptModel, "responses"), apiKey);
      if (result.ok) {
        const intent = parseIntentJson(extractOutputText(result.data));
        if (intent) return intent;
        errors.push(\`\x24{endpoint}(\x24{attemptModel})：模型没有返回有效的买家咨询意图\`);
        continue;
      }
      const message = responseMessage(result);
      errors.push(\`\x24{endpoint}(\x24{attemptModel})：\x24{message}\`);
      if (isAuthFailure(message)) {
        throw new Error(\`模型鉴权失败。当前请求地址：\x24{payload?.baseUrl?.trim() ? normalizeBaseUrl(payload.baseUrl) : config.baseUrl}；模型：\x24{attemptModel}。请确认 API Key 是否有效。原始错误：\x24{message}\`);
      }
      if (!isEndpointMismatch(result, message)) break;
    }
    for (const endpoint of endpointCandidates("chat/completions")) {
      const result = await postJson(endpoint, requestBody(attemptModel, "chat"), apiKey);
      if (result.ok) {
        const intent = parseIntentJson(extractChatText(result.data));
        if (intent) return intent;
        errors.push(\`\x24{endpoint}(\x24{attemptModel})：模型没有返回有效的买家咨询意图\`);
        continue;
      }`,
`    for (const endpoint of endpointCandidates("chat/completions")) {
      const result = await postJson(endpoint, requestBody(attemptModel, "chat"), apiKey);
      if (result.ok) {
        const intent = parseIntentJson(extractChatText(result.data));
        if (intent) return intent;
        errors.push(\`\x24{endpoint}(\x24{attemptModel})：模型没有返回有效的买家咨询意图\`);
        continue;
      }
      const message = responseMessage(result);
      errors.push(\`\x24{endpoint}(\x24{attemptModel})：\x24{message}\`);
      if (isAuthFailure(message)) {
        throw new Error(\`模型鉴权失败。当前请求地址：\x24{payload?.baseUrl?.trim() ? normalizeBaseUrl(payload.baseUrl) : config.baseUrl}；模型：\x24{attemptModel}。请确认 API Key 是否有效。原始错误：\x24{message}\`);
      }
      if (!isEndpointMismatch(result, message)) break;
    }
    for (const endpoint of endpointCandidates("responses")) {
      const result = await postJson(endpoint, requestBody(attemptModel, "responses"), apiKey);
      if (result.ok) {
        const intent = parseIntentJson(extractOutputText(result.data));
        if (intent) return intent;
        errors.push(\`\x24{endpoint}(\x24{attemptModel})：模型没有返回有效的买家咨询意图\`);
        continue;
      }`);

fs.writeFileSync(path, s, "utf8");
const check = fs.readFileSync(path, "utf8");
if (check.includes("max_tokens: 4096") || check.includes("max_output_tokens: 4096")) throw new Error("max_tokens 4096 still present");
if (!check.includes("thinking: { type: \"disabled\" } }] : []")) throw new Error("fast attempt missing");
if (!check.includes("function restoreBuyerLine")) throw new Error("restoreBuyerLine missing");
const firstResponses = check.indexOf('for (const endpoint of endpointCandidates("responses")) {');
const firstChat = check.indexOf('for (const endpoint of endpointCandidates("chat/completions")) {');
if (firstChat < 0 || (firstResponses >= 0 && firstResponses < firstChat)) throw new Error("chat not first");
console.log("ALL SERVER PATCHES APPLIED + SANITY OK");
