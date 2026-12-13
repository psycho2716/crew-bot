/**
 * Finds sensitive details in a chat message (passwords, keys, card and ID numbers, and personal details
 * like date of birth, age, grades, phone, home address and salary) so they can be kept out of what the
 * AI model sees. Pure code with no server imports: the web app uses it too, to warn before sending.
 */

export type SensitiveKind =
  | 'api_key' | 'token' | 'password' | 'private_key' | 'card' | 'id_number' | 'bank_account' | 'code'
  | 'birth_date' | 'age' | 'grade' | 'phone' | 'address' | 'salary';

export interface Sensitive {
  value: string;
  kind: SensitiveKind;
  /** Suggested vault name, e.g. OPENAI_API_KEY, GMAIL_PASSWORD, MATH_GRADE. */
  name: string;
  /** Plain words for the user, e.g. "OpenAI key", "date of birth". */
  label: string;
  /** Where it was found: [start, end) in the message. */
  spans: [number, number][];
}

/** Personal details (not credentials): the AI can't reason about these once hidden, so the app says so. */
export const PERSONAL_KINDS: SensitiveKind[] = ['birth_date', 'age', 'grade', 'phone', 'address', 'salary'];

const KEY_PREFIXES: [RegExp, string, string][] = [
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/g, 'ANTHROPIC_API_KEY', 'Anthropic key'],
  [/\bsk-or-v1-[A-Za-z0-9]{20,}/g, 'OPENROUTER_API_KEY', 'OpenRouter key'],
  [/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g, 'OPENAI_API_KEY', 'OpenAI key'],
  [/\bxai-[A-Za-z0-9]{20,}/g, 'XAI_API_KEY', 'xAI key'],
  [/\bnvapi-[A-Za-z0-9_-]{20,}/g, 'NVIDIA_API_KEY', 'NVIDIA key'],
  [/\bgsk_[A-Za-z0-9]{20,}/g, 'GROQ_API_KEY', 'Groq key'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{30,}/g, 'GITHUB_TOKEN', 'GitHub token'],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, 'GITLAB_TOKEN', 'GitLab token'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, 'AWS_ACCESS_KEY_ID', 'AWS key'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, 'GOOGLE_API_KEY', 'Google key'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, 'SLACK_TOKEN', 'Slack token'],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, 'STRIPE_SECRET_KEY', 'Stripe key'],
  [/\bhf_[A-Za-z0-9]{30,}/g, 'HUGGINGFACE_TOKEN', 'Hugging Face token'],
  [/\bAC[0-9a-f]{32}\b/g, 'TWILIO_ACCOUNT_SID', 'Twilio ID'],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, 'SENDGRID_API_KEY', 'SendGrid key'],
  [/\bEAA[A-Za-z0-9]{60,}/g, 'FACEBOOK_ACCESS_TOKEN', 'Facebook token'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, 'ACCESS_TOKEN', 'access token'],
];

/** "password: hunter2", "my gmail password is X", "PIN 1234", "my grade in math is 85" and similar. */
const LABELED: [RegExp, SensitiveKind, string, string][] = [
  [/\b(?:pass(?:word|wd|code)?|pwd)\b/i, 'password', 'PASSWORD', 'password'],
  [/\b(?:api[ _-]?key|secret(?:[ _-]?key)?|client[ _-]?secret|access[ _-]?key)\b/i, 'api_key', 'API_KEY', 'key'],
  [/\b(?:token|bearer|auth(?:orization)?[ _-]?token)\b/i, 'token', 'TOKEN', 'token'],
  [/\b(?:pin|otp|cvv|cvc|2fa[ _-]?code|verification[ _-]?code|security[ _-]?code|one[ -]?time[ _-]?code)\b/i, 'code', 'CODE', 'code'],
  [/\b(?:account|acct|routing|iban|swift)[ _-]?(?:number|no\.?|#)?\b/i, 'bank_account', 'BANK_ACCOUNT', 'account number'],
  [/\b(?:ssn|social[ _-]?security(?:[ _-]?number)?|passport(?:[ _-]?(?:number|no\.?))?|tin|tax[ _-]?id|national[ _-]?id|student[ _-]?(?:id|number|no\.?)|driver'?s?[ _-]?licen[cs]e(?:[ _-]?(?:number|no\.?))?)\b/i, 'id_number', 'ID_NUMBER', 'ID number'],
  [/\b(?:grades?|gpa|gwa|qpi|marks?|final[ _-]?rating|exam[ _-]?(?:score|result)|test[ _-]?score|score)\b/i, 'grade', 'GRADE', 'grade'],
];
const LABEL_VALUE = /\s*(is|=|:|-|→|was)?\s*["'`]?([^\s"'`,;]{1,200})["'`]?/y;
const FILLER = /^(?:is|are|was|were|the|my|a|an|for|to|of|in|on|at|with|here|below|above|please|same|this|that|it|and|or|reset|change|changed|forgot|new|old|manager|field|required|final|current|latest|our|your|his|her|their)$/i;
const WORDY = /^[A-Za-z][A-Za-z'-]{1,24}$/;

const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DATE = `(?:\\d{1,4}[/.-]\\d{1,2}[/.-]\\d{1,4}|${MONTH}\\.? \\d{1,2}(?:st|nd|rd|th)?,? \\d{4}|\\d{1,2}(?:st|nd|rd|th)? (?:of )?${MONTH}\\.?,? \\d{4})`;
const BIRTH = new RegExp(`\\b(?:birthday|birth ?date|date of birth|d\\.?o\\.?b\\.?|born(?: on)?)\\b[^\\n]{0,24}?(${DATE})`, 'gi');
const AGE = [
  /\b(\d{1,3})[ -]?(?:years?|yrs?)[ -]old\b/gi,
  /\b(\d{1,3}) ?(?:y\/o|yo)\b/gi,
  /\bage(?:d)?\s*(?:is|:|=)?\s*(\d{1,3})\b/gi,
];
const PHONE = /(?<![\w+])(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\)[ .-]?|\d{2,4}[ .-])\d{3,4}[ .-]?\d{3,4}(?![\w])|(?<![\w+])(?:\+?63|0)9\d{9}(?!\w)|(?<![\w])\+\d{10,14}(?!\w)/g;
const ADDRESS = /\b(?:(?:home|my|our|house|mailing|billing|shipping)\s+address|address\s*(?:is|:)|i live at|we live at)\s*(?:is|:)?\s*([^\n;]{6,140})/gi;
const SALARY = /\b(?:salary|income|net pay|gross pay|take[- ]home(?: pay)?|i (?:earn|make))\b[^.\n\d₱$€£]{0,25}?((?:[₱$€£]|php|usd)?\s?\d[\d,]*(?:\.\d+)?\s?k?(?:\s?(?:php|usd|pesos?|dollars?|a month|per month|a year|per year|monthly|yearly))?)/gi;

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

/** True for long random-looking strings (mixed letters and digits, high variety), the shape of most keys. */
function looksRandom(s: string): boolean {
  if (s.length < 32 || !/[0-9]/.test(s) || !/[A-Za-z]/.test(s)) return false;
  if (/^[0-9a-f]{40}$|^[0-9a-f]{64}$/i.test(s)) return true; // hex keys of key length
  if (/^https?:|[./\\]/.test(s)) return false;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) { const p = n / s.length; h -= p * Math.log2(p); }
  return h > 4;
}

/** Links in a message. Nothing inside a link is treated as private: IDs in Drive, Docs or Sheets links look random but aren't secrets. */
const LINK = /\b(?:https?|ftp):\/\/[^\s<>"'`)\]]+|\bwww\.[^\s<>"'`)\]]+/gi;
export function linkSpans(text: string): [number, number][] {
  return [...text.matchAll(LINK)].map((m) => [m.index!, m.index! + m[0].length] as [number, number]);
}

/** Words that say the next long string is a file, folder or document ID, not a key ("folder id 1AbC…"). */
const ID_CONTEXT = /\b(?:folder|file|doc|docs|document|sheet|sheets|spreadsheet|slides?|drive|form|id|ids|link)\b[^\n]{0,12}$/i;

const up = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');

/** Find sensitive details in a message. */
export function findSensitive(text: string): Sensitive[] {
  const out: Sensitive[] = [];
  // Links count as already taken, so no rule below can cut into one.
  const taken: [number, number][] = linkSpans(text);
  const add = (start: number, value: string, kind: SensitiveKind, name: string, label: string) => {
    const v = value.replace(/[\s.,]+$/, '');
    if (!v || (v.length < 4 && !['code', 'age', 'grade'].includes(kind))) return;
    const s = start + value.indexOf(v), e = s + v.length;
    if (taken.some(([a, b]) => s < b && e > a)) return; // overlaps something already found
    taken.push([s, e]);
    const same = out.find((o) => o.value === v && o.kind === kind && o.name === name);
    if (same) same.spans.push([s, e]);
    else out.push({ value: v, kind, name, label, spans: [[s, e]] });
  };
  const each = (re: RegExp, fn: (m: RegExpMatchArray) => void) => { for (const m of text.matchAll(re)) fn(m); };
  const group = (m: RegExpMatchArray, i = 1) => ({ at: (m.index ?? 0) + m[0].lastIndexOf(m[i]), v: m[i] });

  each(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----/g, (m) => add(m.index!, m[0], 'private_key', 'PRIVATE_KEY', 'private key'));
  for (const [re, name, label] of KEY_PREFIXES) each(re, (m) => add(m.index!, m[0], name.includes('TOKEN') ? 'token' : 'api_key', name, label));
  each(/\b(?:\d[ -]?){12,18}\d\b/g, (m) => {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits) && !/^(\d)\1+$/.test(digits)) add(m.index!, m[0], 'card', 'CARD_NUMBER', 'card number');
  });
  each(/\b\d{3}-\d{2}-\d{4}\b/g, (m) => add(m.index!, m[0], 'id_number', 'SSN', 'ID number'));

  // Personal details.
  each(BIRTH, (m) => { const g = group(m); add(g.at, g.v, 'birth_date', 'DATE_OF_BIRTH', 'date of birth'); });
  for (const re of AGE) each(re, (m) => { const g = group(m); if (Number(g.v) > 0 && Number(g.v) < 130) add(g.at, g.v, 'age', 'AGE', 'age'); });
  each(ADDRESS, (m) => {
    const g = group(m);
    const v = g.v.replace(/\s+(?:and|but|so|please)\b.*$/i, '').replace(/[.\s]+$/, '');
    if (/\d/.test(v) && /[A-Za-z]{3}/.test(v)) add(g.at, v, 'address', 'HOME_ADDRESS', 'home address');
  });
  each(SALARY, (m) => { const g = group(m); if (/\d{3}|\dk/i.test(g.v)) add(g.at, g.v.trim(), 'salary', 'SALARY', 'salary'); });

  // "math grade: 85": the subject comes before the label.
  each(/\b([A-Za-z][A-Za-z]{2,24})\s+(?:grade|score|mark)s?\s*(?:is|was|:|=)\s*(\d{1,3}(?:\.\d{1,2})?%?|[A-F][+-]?)(?=[\s,;.]|$)/gi, (m) => {
    if (FILLER.test(m[1])) return;
    const g = group(m, 2);
    add(g.at, g.v, 'grade', `${up(m[1])}_GRADE`, `${m[1].toLowerCase()} grade`);
  });

  // Labeled values: look at the word right after a label, skipping filler ("my grade in math is 85").
  for (const [re, kind, base, label] of LABELED) {
    each(new RegExp(re.source, 'gi'), (m) => {
      let pos = (m.index ?? 0) + m[0].length;
      const context: string[] = [];
      for (let hops = 0; hops < 6; hops++) {
        LABEL_VALUE.lastIndex = pos;
        const v = LABEL_VALUE.exec(text);
        if (!v) return;
        const sep = !!v[1];
        // A list after a colon: "grades: math 90, science 85".
        if (kind === 'grade' && v[1] === ':') {
          const from = LABEL_VALUE.lastIndex - v[0].length;
          const end = text.indexOf('\n', from);
          const rest = text.slice(from, end < 0 ? undefined : end);
          let n = 0;
          for (const p of rest.matchAll(/([A-Za-z][A-Za-z ]{1,30}?)\s+[:=-]?\s*(\d{1,3}(?:\.\d{1,2})?%?|[A-F][+-]?)(?=[\s,;.]|$)/g)) {
            const subject = p[1].replace(/^(?:and|or)\s+/i, '').trim();
            add(from + (p.index ?? 0) + p[0].lastIndexOf(p[2]), p[2], 'grade', `${up(subject)}_GRADE`, `${subject.toLowerCase()} grade`);
            n++;
          }
          if (n) return;
        }
        const word = v[2].replace(/[.!?)\]]+$/, '');
        const at = LABEL_VALUE.lastIndex - v[0].length + v[0].lastIndexOf(v[2]);
        if (FILLER.test(word)) { pos = LABEL_VALUE.lastIndex; continue; }
        // "password for gmail is X": a word followed by "is"/":" names what it's for; it isn't the value.
        const after = text.slice(LABEL_VALUE.lastIndex, LABEL_VALUE.lastIndex + 6);
        if (WORDY.test(word) && /^\s*(?:is|was|=|:)\s/i.test(after) && hops < 5) { context.push(word); pos = LABEL_VALUE.lastIndex; continue; }
        const plausible = kind === 'code' ? /^[0-9A-Za-z-]{3,12}$/.test(word) && /\d{3}/.test(word)
          : kind === 'bank_account' ? /^[0-9A-Z -]{6,34}$/.test(word) && /\d{4}/.test(word)
          : kind === 'id_number' ? /\d{3}/.test(word)
          : kind === 'grade' ? /^(?:\d{1,3}(?:\.\d{1,2})?%?|[A-F][+-]?|\d(?:\.\d{1,2})?\/\d(?:\.\d)?)$/.test(word)
          : kind === 'password' ? word.length >= 4 && (sep || !/^[a-z]+$/.test(word))
          : word.length >= 8 && /\d/.test(word);
        if (!plausible) return;
        const gpa = kind === 'grade' && /^(?:gpa|gwa|qpi)$/i.test(m[0]) ? m[0].toUpperCase() : null;
        const name = context.length ? `${up(context.slice(-2).join('_'))}_${gpa ?? base}` : gpa ?? base;
        add(at, word, kind, name, gpa ?? (context.length ? `${context.slice(-2).join(' ')} ${label}` : label));
        return;
      }
    });
  }
  each(PHONE, (m) => {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length >= 10 && digits.length <= 14 && !/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(m[0])) add(m.index!, m[0], 'phone', 'PHONE_NUMBER', 'phone number');
  });

  each(/[A-Za-z0-9_\-+/=]{32,}/g, (m) => {
    if (!looksRandom(m[0])) return;
    if (ID_CONTEXT.test(text.slice(Math.max(0, m.index! - 40), m.index!))) return; // a named file/folder ID
    add(m.index!, m[0], 'token', 'SECRET', 'secret');
  });
  return out;
}
