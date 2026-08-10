import { parseKnowledgeQA, extractBuyerQuestionLines } from "./mysql_db.mjs";
const sample = `Q;买家咨询有智能助手吗
Q；买家咨询智能语音怎么唤起
Q；买加反馈使用不了智能助手
A；亲亲，耳机有语音助手的就可以唤起长按唤起手机功能后。说指令例如小度小度，你好YOY
如果无法操作唤起的话，您看下耳机设备是否有一些设置语音助手按钮的未授权可可以使用蓝牙唤起

![语音助手唤起](https://copilot-knowledge-base.oss-cn-hangzhou.aliyuncs.com/2605315603630915722/bd9e0aba-e344-4a0f-b51c-5a252ba360d3/1784778899011i8WgQrWii8M5lgiHrgapP.png "语音助手唤起")`;
const parsed = parseKnowledgeQA(sample);
console.log("parsed:", JSON.stringify(parsed && { q: parsed.q, a: parsed.a.slice(0, 80) }, null, 1));
const truncated = `Q:买家询问操作功能说明书
Q: 买家咨询客户咨询说明书
Q：怎么连接

Q:买家咨询操作方式

Q：买家咨询怎么调节音量

Q:买家咨询怎么接听电话

Q：买家咨询怎么暂停音乐
Q；买家咨询耳机有智能助手吗

Q:买家问触控功能说明书
A`;
console.log("truncated parsed:", parseKnowledgeQA(truncated));
console.log("truncated fallback:", JSON.stringify(extractBuyerQuestionLines(truncated)));
const nonQa = `- 品牌：Lenovo/联想、联想thinkplus
- 型号：LP2pro-AI
- 蓝牙功能：蓝牙5.4`;
console.log("nonQA parsed:", parseKnowledgeQA(nonQa), "| fallback:", JSON.stringify(extractBuyerQuestionLines(nonQa)));
const mixed = `Q：买加咨询触控位置
Q；买家咨询在哪里触控
Q；Q:触控键在哪里
A；亲亲在耳机头M字母符号这里`;
console.log("mixed parsed q:", JSON.stringify(parseKnowledgeQA(mixed)?.q));
