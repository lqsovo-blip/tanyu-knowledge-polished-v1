function normalizeKnowledgeTextForParse(value) {
  return String(value ?? "")
    .replace(/&#x20;/gi, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\\\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\n/g, "\n")
    .replace(/\+\n/g, "\n")
    .replace(/\+$/gm, "")
    .replace(/\u00a0/g, " ")
    .replace(/\r\n/g, "\n")
    .trim();
}

export function normalizeKnowledgeText(value) {
  return String(value ?? "")
    .replace(/&#x20;/gi, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\\\\\\n/g, "\n")
    .replace(/\\\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\+\n/g, "\n")
    .replace(/\\+$/gm, "")
    .replace(/\u00a0/g, " ")
    .replace(/\r\n/g, "\n")
    .trim();
}

export function cleanQuestionLine(line) {
  let s = String(line || "").trim().replace(/^&#x20;+|^&nbsp;+/gi, " ").replace(/\\+(?=[\[\]*()_~#`>])/g, "").replace(/\\+$/g, "").trim();
  for (let i = 0; i < 8; i++) {
    const before = s;
    s = s.replace(/^\s*(?:[*#>]+\s*|[-–—]\s*)+/, "").replace(/\s*\*+\s*$/, "").trim();
    s = s.replace(/^[QqＱｑ](?!\s*[A-Za-z0-9])(?:\s*[:：;；、.．\-"“”*]+\s*|\s+)?/, "").trim();
    s = s.replace(/^问\s*[:：;；、.．]/, "").trim();
    s = s.replace(/^(?:当)?(?:买家咨询|买家询问|买家问|买加|客户咨询|客户询问|客户问)\s*[:：]?\s*/, "买家咨询").trim();
    s = s.replace(/^(?:买家咨询){2,}/, "买家咨询").trim();
    s = s.replace(/(?<=买家咨询)当(?:买家咨询|买家询问|买家问)/g, "").trim();
    s = s.replace(/[QqＱｑ](?!\s*[A-Za-z0-9])\s*[:：、/;；.．\-"“”*]+\s*/g, "").trim();
    s = s.replace(/[:：;；,，]+$/, "").trim();
    s = s.replace(/^\s*(?:[*#>]+\s*|[-–—]\s*)+/, "").replace(/\s*\*+\s*$/, "").trim();
    if (s === before) break;
  }
  return s;
}

const buyerPrefixRe = /^\s*(?:当\s*)?(?:买家咨询|买家询问|买家问|买加|客户咨询|客户询问|客户问|买家反馈|买家说|客户说)\s*/;
const qPrefixFeedbackRe = /^\s*(?:当\s*)?(?:买家反馈|买家说|客户说)\s*/;
const qLabelRe = /^\s*[QqＱｑ]\s*[:：;；、.．]\s*/;
const aLabelRe = /^\s*(?:(?:回复|答|回答|你|智能体|智能体回复|客服|机器人|助手|小二|AI)\s*(?:[:：]\s*|\s*$)|[AaＡａ]\s*[:：;；、.．]\s*)/;
const inlineALabelRe = /(?:[AaＡａ]|你|回复|答|回答|智能体)\s*[:：;；、.．]\s*\S/;
const replyPhraseRe = /^(?:当\s*)?(?:买家咨询|买家询问|买家问|买加|客户咨询|客户询问|客户问)([^\n]{0,50}?)(?:的?问题)?，?(?:可以|建议|麻烦)?回复\s*[:：]\s*(.+)$/;
const qFeatureRe = /^(?:[QqＱｑ](?!\s*[A-Za-z0-9])|(?:问题|问|场景|情景)\s*[:：]|(?:当\s*)?(?:买家咨询|买家询问|买家问|买加|客户咨询|客户询问|客户问|买家要求|买家表示|买家希望|买家确认|买家坚持|买家告知|买家提出|买家提议|买家拒绝|买家提供|买家建议|买家表达|买家愿|买家对|买家咨|当买家|当客户|当用户|当消费者|当卖家|消费者|顾客|用户|客户))/;
const feedbackRe = /^(?:当\s*)?(?:买家反馈|买家说|客户说)\s*/;

function hasAnswerTone(s) {
  return /亲|哈|哦|呢|啦|吧|我们|您|你们|请|抱歉|不好意思|麻烦|～|~|！|。|，|可以|需要|支持|放心/.test(String(s || ""));
}

function strongAnswerTone(s) {
  return /亲|哈|哦|呢|啦|吧|我们|您|你们|请|抱歉|不好意思|麻烦|～|~|！|❤|爱哒|爱您/.test(String(s || ""));
}

function looksLikeQuestion(s) {
  const t = String(s || "").trim();
  if (!t) return false;
  if (/[/、]/.test(t) && !hasAnswerTone(t)) return true;
  if (/^(?:是否|有没有|有木有|能不能|可不可以|会不会|可以|能|怎么|怎样|如何|多少|几|什么|哪|为什么|吗|呢|吧)[^。！？!?]{0,14}$/.test(t) && /[吗呢吧？?]$/.test(t)) return true;
  return false;
}

function splitInlineA(line) {
  const m = line.match(inlineALabelRe);
  if (!m) return null;
  const idx = line.search(inlineALabelRe);
  const before = line.slice(0, idx).trim();
  const rest = line.slice(idx);
  const rm = rest.match(/^(?:[AaＡａ]|你|回复|答|回答|智能体)\s*[:：;；、.．]\s*([\s\S]*)$/);
  if (!rm) return null;
  const after = rm[1].trim();
  if (!before || !after) return null;
  return { before, after };
}

function normLine(l) {
  return String(l || "").replace(/^[\s>*#\-–—]+/, "").replace(/^\*+/, "").replace(/\*+$/, "").trim();
}

function pendingLooksLikeQ(text, aRest) {
  const lines = String(text || "").trim().split("\n").map((s) => s.trim()).filter(Boolean);
  if (!lines.length) return false;
  const aTone = aRest && hasAnswerTone(aRest);
  for (const line of lines) {
    const n = normLine(line);
    if (!n) continue;
    if (qFeatureRe.test(n)) return true;
    const fb = n.match(feedbackRe);
    if (fb) {
      const rest = n.slice(fb[0].length).trim();
      const ci = rest.search(/[:：]/);
      const beforeColon = ci < 0 ? rest : rest.slice(0, ci);
      const afterColon = ci < 0 ? "" : rest.slice(ci + 1).trim();
      if (beforeColon.trim()) return true;
      if (looksLikeQuestion(afterColon) || hasAnswerTone(afterColon)) return true;
    }
  }
  if (aTone) return true;
  return false;
}

const strictQLabelRe = /^\s*[QqＱｑ]\s*[:：;；、.．]\s*/;
const strictALabelRe = /^\s*[AaＡａ]\s*[:：;；、.．]\s*/;
const strictInlineALabelRe = /(?:^|\s)[AaＡａ]\s*[:：;；]\s*\S/;

function splitStrictInlineA(line) {
  const m = line.match(strictInlineALabelRe);
  if (!m) return null;
  const idx = line.search(strictInlineALabelRe);
  const before = line.slice(0, idx).trim();
  const rest = line.slice(idx).trim();
  const rm = rest.match(/^[AaＡａ]\s*[:：;；]\s*([\s\S]*)$/);
  if (!rm) return null;
  const after = rm[1].trim();
  if (!before || !after) return null;
  return { before, after };
}

export function parseKnowledgeQA(raw) {
  const text = normalizeKnowledgeTextForParse(raw).replace(/\n{3,}/g, "\n\n");
  const lines = text.split("\n");
  const pairs = [];
  let curQ = null; // 当前 Q 行（数组）
  let curA = null; // 当前 A 行（数组）

  function flush() {
    if (curQ !== null && curA !== null && curA.join("\n").trim()) {
      const qLines = curQ.map((line) => cleanQuestionLine(line)).filter(Boolean);
      if (qLines.length) {
        pairs.push({ q: qLines.join("\n"), a: curA.join("\n").trim() });
      }
    }
    curQ = null;
    curA = null;
  }

  for (const line of lines) {
    const t = line.trim();
    if (!t) {
      if (curA !== null) curA.push("");
      continue;
    }
    if (strictALabelRe.test(t)) {
      // 严格 A 标签；前面没有严格 Q 时忽略（不算 QA）
      if (curQ === null) continue;
      if (curA === null) curA = [];
      const rest = t.replace(strictALabelRe, "").trim();
      if (rest) curA.push(rest);
      continue;
    }
    if (strictQLabelRe.test(t)) {
      const qText = t.replace(strictQLabelRe, "").trim();
      if (curQ !== null && curA === null) {
        // 仍在收集 Q 行（尚未出现 A 标签）：多个 Q 合并
        if (qText) curQ.push(qText);
        continue;
      }
      flush();
      const inline = splitStrictInlineA(qText);
      if (inline) {
        curQ = [inline.before];
        curA = [inline.after];
      } else {
        curQ = qText ? [qText] : [];
        curA = null;
      }
      continue;
    }
    if (curQ !== null && curA === null) {
      // 等待 A 标签期间的未标记行：并入 Q 块
      if (t) curQ.push(t);
      continue;
    }
    if (curQ !== null && curA !== null) {
      curA.push(t);
      continue;
    }
    // Q 标签之前的内容：普通文本，不算 QA
  }
  flush();

  if (!pairs.length) return null;
  const qs = [...new Set(pairs.map((p) => p.q).filter(Boolean))];
  const q = qs.join("\n");
  const a = pairs.map((p) => p.a).join("\n\n");
  if (!q || !a.trim()) return null;
  return { q, a, text };
}

