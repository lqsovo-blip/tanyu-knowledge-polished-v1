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

export function parseKnowledgeQA(raw) {
  const text = normalizeKnowledgeTextForParse(raw).replace(/\n{3,}/g, "\n\n");
  const lines = text.split("\n");
  const pairs = [];
  let curQ = null;
  let curA = null;
  let pending = [];

  function flush() {
    if (curQ && curA && curA.join("\n").trim()) {
      pairs.push({ q: curQ, a: curA.join("\n").trim() });
    }
    curQ = null;
    curA = null;
  }

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li].trim();
    if (!line) { if (curA) curA.push(""); continue; }

    if (aLabelRe.test(line)) {
      const rest = line.replace(aLabelRe, "").trim();
      if (curQ === null) {
        const qText = pending.join("\n").trim();
        let aCheck = rest;
        if (!aCheck) {
          // peek next non-empty lines for answer tone (e.g. "回复：" followed by "1. 亲亲...")
          const peek = [];
          for (let j = li + 1; j < lines.length && peek.length < 2; j++) {
            const t = lines[j].trim();
            if (!t) continue;
            if (aLabelRe.test(t)) break;
            peek.push(t);
          }
          aCheck = peek.join("\n");
        }
        if (!qText || !pendingLooksLikeQ(qText, aCheck)) { pending.push(line); continue; }
        curQ = qText.split("\n").map(cleanQuestionLine).filter(Boolean).join("\n") || qText;
        curA = [];
        pending = [];
      } else if (curA === null) {
        curA = [];
      }
      if (rest) curA.push(rest);
      continue;
    }

    if (qLabelRe.test(line)) {
      const qText = line.replace(qLabelRe, "").trim();
      const inline = splitInlineA(qText);
      if (inline) {
        flush();
        curQ = cleanQuestionLine(inline.before);
        curA = [inline.after];
        pending = [];
        continue;
      }
      if (curQ !== null && curA === null) {
        if (qText) curQ += "\n" + cleanQuestionLine(qText);
        pending = [];
        continue;
      }
      flush();
      curQ = qText ? cleanQuestionLine(qText) : null;
      curA = null;
      pending = [];
      continue;
    }

    const rm = line.match(replyPhraseRe);
    if (rm) {
      flush();
      curQ = ("买家咨询" + rm[1].trim()).replace(/[，,、;；:：\s]+$/, "").replace(/时$/, "");
      curA = [rm[2].trim()];
      pending = [];
      continue;
    }

    if (buyerPrefixRe.test(line)) {
      const m = line.match(buyerPrefixRe);
      const prefix = m[0].trim();
      const rest = line.slice(m[0].length);
      const ci = rest.search(/[:：]/);
      const isFeedback = qPrefixFeedbackRe.test(line);
      let qPart = line.trim(), inlineA = "";
      if (ci >= 0) {
        qPart = (prefix + rest.slice(0, ci)).trim();
        inlineA = rest.slice(ci + 1).trim();
      }
      if (isFeedback && ci < 0) {
        // 买家反馈/买家说/客户说 without colon -> statement/heading, not Q
        pending.push(line);
        continue;
      }
      if (inlineA) {
        const inline = splitInlineA(inlineA);
        const hasInlineAnswer = inline || ((isFeedback ? strongAnswerTone(inlineA) : hasAnswerTone(inlineA)) && !looksLikeQuestion(inlineA));
        if (hasInlineAnswer) {
          flush();
          curQ = cleanQuestionLine(qPart);
          curA = [inline ? inline.after : inlineA];
          pending = [];
          continue;
        }
        if (isFeedback && !looksLikeQuestion(inlineA)) {
          // e.g. "买家反馈：买家真实晒图..." -> heading of product description, not Q/A
          pending.push(line);
          continue;
        }
      }
      // pure Q line: keep whole line (subject after colon stays part of Q)
      const cq = cleanQuestionLine(line.trim());
      if (curQ !== null && curA === null) {
        if (cq) curQ += "\n" + cq;
        pending = [];
        continue;
      }
      flush();
      curQ = cq || null;
      curA = null;
      pending = [];
      continue;
    }

    if (curQ !== null) {
      if (curA === null) curA = [];
      curA.push(line);
    } else {
      pending.push(line);
    }
  }
  flush();

  if (!pairs.length) return null;
  const qs = [...new Set(pairs.map((p) => p.q).filter(Boolean))];
  const q = qs.join("\n");
  const a = pairs.map((p) => p.a).join("\n\n");
  if (!q || !a.trim()) return null;
  return { q, a, text };
}
