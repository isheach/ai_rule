import { redact } from './dsh/core.mjs';

const limit = 36;
const titleCharacters = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._+'()（）·，、—–-]*$/u;
const sensitive = /(?:api[\s_-]*key|secret|password|access[\s_-]*token|credential|密码|密钥|令牌)\s*[:：=]|(?:sk[-_]|oc_sk_|ghp_|gho_|github_pat_|AIza)[\w-]{7,}|\b[A-Za-z0-9_-]{26,}\b|\d{6,}/i;
const action = /^(?:修复|检查|核验|核对|测试|整理|分析|复核|更新|比较|验证|审阅|梳理|恢复|翻译|总结|编写|实现|review\b|fix\b|check\b|test\b|update\b|compare\b|summarize\b|translate\b|add\b|verify\b|analy[sz]e\b)/i;

export function cleanTaskTitle(value) {
  if (typeof value !== 'string' || value.length > 144 || /[\p{C}\r\n]/u.test(value)) return null;
  const title = value.trim().normalize('NFC').replace(/\s+/gu, ' ');
  if ([...title].length > limit || !titleCharacters.test(title) || sensitive.test(title) || redact(title) !== title) return null;
  return title;
}

export function taskTitle(supplied, prompt) {
  const explicit = cleanTaskTitle(supplied);
  if (explicit) return explicit;
  if (typeof prompt !== 'string') return null;
  const lines = prompt.slice(0, 512).split(/\r?\n/).slice(0, 3);
  for (const line of lines) {
    const brief = line.trim().replace(/^(?:[-*]\s+|#{1,6}\s+|请\s*|please\s+)/i, '');
    if (/^只(?:需|要)?(?:回复|返回|输出)\s+\S{1,30}$/.test(brief)) return '模型回复检查';
    const verb = brief.match(action)?.[0];
    if (!verb) continue;
    const first = brief.split(/[，。；！？,;!?]/, 1)[0].trim();
    if (!cleanTaskTitle(first)) continue;
    const subject = first.slice(verb.length).trim();
    if ([...subject].length < 2 || [...subject].length > 26 || !/^[\p{L}\p{N}]/u.test(subject)) continue;
    const separator = /^\p{Script=Han}$/u.test(verb[0]) ? '' : ' · ';
    const safe = cleanTaskTitle(`${subject}${separator}${verb}`);
    if (safe) return safe;
  }
  return null;
}
