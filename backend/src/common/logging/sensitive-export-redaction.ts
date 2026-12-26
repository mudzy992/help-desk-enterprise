import { redactLogText } from './log-redaction';

/** Shared marker for sensitive values removed at a serialization/export boundary. */
export const sensitiveExportRedactedValue = '[redacted]';

const maximumRedactionDepth = 32;

/**
 * These fields can carry credentials, direct identifiers, financial data, or
 * free-form business content. Normalization makes the same policy apply to
 * camelCase, snake_case, kebab-case, and dotted metadata keys.
 */
const sensitiveExportKeys = new Set([
  'password',
  'passwd',
  'pwd',
  'secret',
  'clientsecret',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'apikey',
  'xapikey',
  'authorization',
  'authheader',
  'cookie',
  'setcookie',
  'sessionid',
  'csrf',
  'csrftoken',
  'privatekey',
  'certificate',
  'credential',
  'credentials',
  'connectionstring',
  'databaseurl',
  'datasourceurl',
  'dsn',
  'signingkey',
  'encryptionkey',
  'body',
  'requestbody',
  'responsebody',
  'rawbody',
  'payload',
  'content',
  'comment',
  'comments',
  'message',
  'note',
  'notes',
  'description',
  'details',
  'stack',
  'headers',
  'requestheaders',
  'responseheaders',
  'request',
  'response',
  'email',
  'emailaddress',
  'mail',
  'phone',
  'phonenumber',
  'mobile',
  'mobilenumber',
  'telephone',
  'fax',
  'address',
  'street',
  'streetaddress',
  'postalcode',
  'zipcode',
  'zip',
  'dateofbirth',
  'birthdate',
  'dob',
  'ssn',
  'socialsecuritynumber',
  'nationalid',
  'nationalidnumber',
  'personalid',
  'passport',
  'passportnumber',
  'taxid',
  'tin',
  'driverlicense',
  'driverslicense',
  'fullname',
  'firstname',
  'lastname',
  'givenname',
  'familyname',
  'displayname',
  'username',
  'userid',
  'actoruserid',
  'subjectid',
  'recipientuserid',
  'owneruserid',
  'customerid',
  'personid',
  'entityid',
  'organizationalunitid',
  'requestid',
  'ip',
  'ipaddress',
  'clientip',
  'remoteip',
  'creditcard',
  'creditcardnumber',
  'cardnumber',
  'cvv',
  'cvc',
  'iban',
  'bankaccount',
  'bankaccountnumber',
  'routingnumber',
]);

const sensitiveExportKeySuffixes = [
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'apikey',
  'authorization',
  'authheader',
  'cookie',
  'setcookie',
  'sessionid',
  'csrf',
  'csrftoken',
  'privatekey',
  'signingkey',
  'encryptionkey',
  'certificate',
  'credential',
  'connectionstring',
  'databaseurl',
  'datasourceurl',
  'dsn',
  'emailaddress',
  'email',
  'phonenumber',
  'phone',
  'mobilenumber',
  'mobile',
  'telephone',
  'fax',
  'streetaddress',
  'address',
  'postalcode',
  'zipcode',
  'zip',
  'dateofbirth',
  'birthdate',
  'birthday',
  'dob',
  'ssn',
  'socialsecuritynumber',
  'nationalidnumber',
  'nationalid',
  'personalid',
  'passportnumber',
  'passport',
  'taxid',
  'tin',
  'driverslicense',
  'driverlicense',
  'fullname',
  'firstname',
  'lastname',
  'givenname',
  'familyname',
  'displayname',
  'username',
  'actoruserid',
  'recipientuserid',
  'owneruserid',
  'userid',
  'subjectid',
  'customerid',
  'personid',
  'entityid',
  'organizationalunitid',
  'requestid',
  'ipaddress',
  'clientip',
  'remoteip',
  'creditcardnumber',
  'creditcard',
  'cardnumber',
  'cvv',
  'cvc',
  'iban',
  'bankaccountnumber',
  'bankaccount',
  'routingnumber',
  'requestbody',
  'responsebody',
  'rawbody',
  'body',
  'payload',
  'content',
  'comments',
  'comment',
  'description',
  'details',
  'headers',
  'request',
  'response',
  'stacktrace',
  'stack',
  'message',
  'notes',
  'note',
];

const freeFormSensitiveExportKeySuffixes = [
  'address',
  'streetaddress',
  'fullname',
  'firstname',
  'lastname',
  'givenname',
  'familyname',
  'displayname',
  'privatekey',
  'certificate',
  'requestbody',
  'responsebody',
  'rawbody',
  'body',
  'payload',
  'content',
  'comment',
  'comments',
  'message',
  'note',
  'notes',
  'description',
  'details',
  'stacktrace',
  'stack',
  'requestheaders',
  'responseheaders',
  'headers',
  'request',
  'response',
];

const keyValuePrefixPattern =
  /(^|[^A-Za-z0-9])(["']?)([A-Za-z][A-Za-z0-9_.-]{0,63})\2\s*(?:=>|:|=)\s*/gu;
const emailPattern =
  /\b[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+\b/giu;
const formattedPhonePattern =
  /(?<![\w])(?:\+\s?\d{1,3}[\s().-]*)?(?:\(?\d{2,4}\)?)(?:[\s.-]+\d{2,4}){2,3}(?!\w)/gu;
const phoneAtValueStartPattern =
  /^(?:\+\s?\d{1,3}[\s().-]*)?(?:\(?\d{2,4}\)?)(?:[\s.-]+\d{2,4}){2,3}(?!\w)/u;
const socialSecurityNumberPattern = /\b\d{3}-\d{2}-\d{4}\b/gu;
const possibleCardNumberPattern = /(?<!\d)(?:\d[ -]?){13,19}(?!\d)/gu;
const ipv4Pattern =
  /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/gu;

/**
 * Redacts a structured value without mutating the audit record or stored log.
 * The caller invokes this immediately before serialization, so persisted audit
 * metadata and its hash chain remain untouched.
 */
export function redactSensitiveExportValue(
  value: unknown,
  fieldName?: string,
  depth = 0,
): unknown {
  if (
    value !== null &&
    fieldName !== undefined &&
    isSensitiveExportKey(fieldName)
  ) {
    return sensitiveExportRedactedValue;
  }
  if (typeof value === 'string') {
    return redactSensitiveTextAtDepth(value, depth);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (depth >= maximumRedactionDepth) {
    return sensitiveExportRedactedValue;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveExportValue(item, undefined, depth + 1));
  }

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, child]) => [
      key,
      redactSensitiveExportValue(child, key, depth + 1),
    ]),
  );
}

/** Redacts secrets, direct identifiers, and common PII patterns in free text. */
export function redactSensitiveExportText(text: string): string {
  return redactSensitiveTextAtDepth(text, 0);
}

function redactSensitiveTextAtDepth(text: string, depth: number): string {
  const structured = parseJsonContainer(text);
  if (structured !== undefined) {
    return JSON.stringify(redactSensitiveExportValue(structured, undefined, depth + 1));
  }

  const keyValueRedacted = redactInlineSensitiveFields(redactLogText(text));
  return keyValueRedacted
    .replace(emailPattern, sensitiveExportRedactedValue)
    .replace(formattedPhonePattern, (candidate) =>
      isIsoDate(candidate) || digitCount(candidate) < 9
        ? candidate
        : sensitiveExportRedactedValue,
    )
    .replace(socialSecurityNumberPattern, sensitiveExportRedactedValue)
    .replace(possibleCardNumberPattern, (candidate) =>
      passesLuhnCheck(candidate) ? sensitiveExportRedactedValue : candidate,
    )
    .replace(ipv4Pattern, sensitiveExportRedactedValue);
}

function parseJsonContainer(text: string): unknown | undefined {
  const trimmed = text.trim();
  if (
    trimmed.length < 2 ||
    !((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']')))
  ) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(trimmed);
    return value !== null && typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
}

function isSensitiveExportKey(fieldName: string): boolean {
  const normalized = normalizeFieldName(fieldName);
  if (sensitiveExportKeys.has(normalized)) return true;
  return sensitiveExportKeySuffixes.some((suffix) => normalized.endsWith(suffix));
}

function normalizeFieldName(fieldName: string): string {
  return fieldName.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/gu, '');
}

function redactInlineSensitiveFields(text: string): string {
  const matcher = new RegExp(keyValuePrefixPattern.source, keyValuePrefixPattern.flags);
  let output = '';
  let copiedThrough = 0;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(text)) !== null) {
    const fieldName = match[3];
    if (!isSensitiveExportKey(fieldName)) continue;
    const valueStart = matcher.lastIndex;
    const redacted = readInlineValue(text, valueStart, match[2], fieldName);
    if (redacted === null) continue;
    output += text.slice(copiedThrough, valueStart);
    output += redacted.replacement;
    copiedThrough = redacted.end;
    matcher.lastIndex = redacted.end;
  }
  return copiedThrough === 0 ? text : output + text.slice(copiedThrough);
}

type InlineRedaction = { readonly end: number; readonly replacement: string };

function readInlineValue(
  text: string,
  start: number,
  keyQuote: string,
  fieldName: string,
): InlineRedaction | null {
  if (start >= text.length) return null;
  const first = text[start];
  if (isPhoneSensitiveKey(fieldName)) {
    const phoneMatch = phoneAtValueStartPattern.exec(text.slice(start));
    if (phoneMatch !== null && digitCount(phoneMatch[0]) >= 9) {
      return {
        end: start + phoneMatch[0].length,
        replacement: sensitiveExportRedactedValue,
      };
    }
  }
  if (first === '"' || first === "'") {
    const end = findQuotedValueEnd(text, start, first);
    return {
      end,
      replacement: `${first}${sensitiveExportRedactedValue}${first}`,
    };
  }
  if (first === '{' || first === '[') {
    return {
      end: findBalancedValueEnd(text, start),
      replacement: keyQuote.length > 0
        ? `${keyQuote}${sensitiveExportRedactedValue}${keyQuote}`
        : sensitiveExportRedactedValue,
    };
  }

  let end = start;
  if (isFreeFormSensitiveKey(fieldName)) {
    while (end < text.length && text[end] !== '\n' && text[end] !== '\r') end += 1;
  } else {
    while (
      end < text.length &&
      !/[\s,;&)\]}]/u.test(text[end] ?? '')
    ) {
      end += 1;
    }
  }
  if (end === start) return null;
  return { end, replacement: sensitiveExportRedactedValue };
}

function findQuotedValueEnd(text: string, start: number, quote: string): number {
  let escaped = false;
  for (let index = start + 1; index < text.length; index += 1) {
    const character = text[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === '\\') {
      escaped = true;
      continue;
    }
    if (character === quote) return index + 1;
  }
  return text.length;
}

function findBalancedValueEnd(text: string, start: number): number {
  const closingFor: Readonly<Record<string, string>> = { '{': '}', '[': ']' };
  const stack: string[] = [];
  let quote: string | null = null;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '{' || character === '[') {
      stack.push(closingFor[character]!);
      continue;
    }
    if (character === '}' || character === ']') {
      if (stack.pop() !== character) return text.length;
      if (stack.length === 0) return index + 1;
    }
  }
  return text.length;
}

function isPhoneSensitiveKey(fieldName: string): boolean {
  const normalized = normalizeFieldName(fieldName);
  return ['phone', 'phonenumber', 'mobile', 'mobilenumber', 'telephone', 'fax'].some(
    (suffix) => normalized === suffix || normalized.endsWith(suffix),
  );
}

function isFreeFormSensitiveKey(fieldName: string): boolean {
  const normalized = normalizeFieldName(fieldName);
  return freeFormSensitiveExportKeySuffixes.some((suffix) => normalized.endsWith(suffix));
}

function isIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/u.test(value.trim());
}

function digitCount(value: string): number {
  return (value.match(/\d/gu) ?? []).length;
}

function passesLuhnCheck(value: string): boolean {
  const digits = value.replace(/\D/gu, '');
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = Number(digits[index]);
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}
