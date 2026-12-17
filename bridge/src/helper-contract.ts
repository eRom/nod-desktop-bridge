import { PRESENCE_MEMBERS } from './presence';

/** What a Nod helper declares it uses, found by statically reading its source. */
export type HelperContract = {
  imports: string[];
  presenceMembers: string[];
  options: string[];
  /** Usages that the inspection cannot read: each becomes a gap (the contract fails closed). */
  unrecognised: string[];
};

/** Options of createComputerHelper known to the bridge (signature of tag nod-v0.11.0; commandOutput is a test seam left at its default). */
const KNOWN_OPTIONS = [
  'binary',
  'helper',
  'home',
  'presence',
  'platform',
  'sandboxed',
  'requestPermission',
  'commandOutput',
  'ownerIdleSeconds',
  'ownerWaitMs',
  'lingerMs',
  'backgroundLingerMs',
];

const GAP_SIGNATURE = 'createComputerHelper signature';
const GAP_PRESENCE = 'presence used outside dotted access';
const GAP_DYNAMIC_IMPORT = 'dynamic import with non-literal argument';

/** A / opens a regular expression (not a division) after these tokens. */
const REGEX_CONTEXT = /(?:^|[(,=:[!&|?{};+\-*%<>~^]|\b(?:return|typeof|case|in|of|delete|void|throw|new|else|do))\s*$/;

type Scanned = {
  /** Source without comments, strings intact. */
  code: string;
  /** Same length as code: content of strings and regexes replaced by spaces. */
  masked: string;
};

/** Pass aware of strings, templates and regexes: removes comments and masks literals, positions preserved. */
function scan(source: string): Scanned {
  let code = '';
  let masked = '';
  let recent = '';
  let depth = 0;
  const templateDepths: number[] = [];
  let inTemplate = false;
  const blank = (text: string) => text.replace(/[^\n]/g, ' ');
  const emitCode = (text: string) => {
    code += text;
    masked += text;
    recent = (recent + text).slice(-12);
  };
  const emitLiteral = (text: string) => {
    code += text;
    masked += blank(text);
    recent = (recent + text).slice(-12);
  };
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    const next = source[i + 1];
    if (inTemplate) {
      if (char === '\\') {
        emitLiteral(source.slice(i, i + 2));
        i += 2;
      } else if (char === '`') {
        emitCode(char);
        inTemplate = false;
        i++;
      } else if (char === '$' && next === '{') {
        emitCode('${');
        templateDepths.push(depth++);
        inTemplate = false;
        i += 2;
      } else {
        emitLiteral(char);
        i++;
      }
      continue;
    }
    if (char === '/' && next === '/') {
      let end = source.indexOf('\n', i);
      if (end < 0) end = source.length;
      const gap = blank(source.slice(i, end));
      code += gap;
      masked += gap;
      i = end;
    } else if (char === '/' && next === '*') {
      let end = source.indexOf('*/', i + 2);
      end = end < 0 ? source.length : end + 2;
      const gap = blank(source.slice(i, end));
      code += gap;
      masked += gap;
      i = end;
    } else if (char === "'" || char === '"') {
      let end = i + 1;
      while (end < source.length && source[end] !== char && source[end] !== '\n') end += source[end] === '\\' ? 2 : 1;
      emitCode(char);
      emitLiteral(source.slice(i + 1, end));
      if (source[end] === char) emitCode(char);
      i = end + 1;
    } else if (char === '`') {
      emitCode(char);
      inTemplate = true;
      i++;
    } else if (char === '/' && REGEX_CONTEXT.test(recent)) {
      let end = i + 1;
      let inClass = false;
      while (end < source.length && source[end] !== '\n') {
        if (source[end] === '\\') end++;
        else if (source[end] === '[') inClass = true;
        else if (source[end] === ']') inClass = false;
        else if (source[end] === '/' && !inClass) break;
        end++;
      }
      emitCode('/');
      emitLiteral(source.slice(i + 1, end));
      if (source[end] === '/') emitCode('/');
      i = end + 1;
    } else {
      if (char === '{') depth++;
      if (char === '}') {
        depth--;
        if (templateDepths.length > 0 && templateDepths[templateDepths.length - 1] === depth) {
          templateDepths.pop();
          emitCode(char);
          inTemplate = true;
          i++;
          continue;
        }
      }
      emitCode(char);
      i++;
    }
  }
  return { code, masked };
}

type Factory = { params: string[]; span: [number, number]; recognised: boolean };

/** Reads the destructuring of createComputerHelper; recognised is false if the signature is not the expected one. */
function readFactory(masked: string): Factory {
  const open = /\bcreateComputerHelper\s*(?:=\s*(?:async\s*)?)?\(\s*\{/.exec(masked);
  const unreadable: Factory = { params: [], span: [0, 0], recognised: false };
  if (!open) return unreadable;
  const start = open.index + open[0].length;
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  let end = -1;
  for (let i = start; i < masked.length; i++) {
    const char = masked[i];
    if (char === '(' || char === '[' || char === '{') depth++;
    if (char === ')' || char === ']' || (char === '}' && depth > 0)) depth--;
    else if (char === '}' || (char === ',' && depth === 0)) {
      parts.push(current);
      current = '';
      if (char === '}') {
        end = i;
        break;
      }
      continue;
    }
    current += char;
  }
  // A single parameter, without a default value: otherwise the shape is not the one the bridge provides.
  if (end < 0 || !/^\s*\)/.test(masked.slice(end + 1))) return unreadable;
  return { params: parts, span: [open.index, end + 1], recognised: true };
}

function collectOptions(factory: Factory, unrecognised: Set<string>): string[] {
  if (!factory.recognised) {
    unrecognised.add(GAP_SIGNATURE);
    return [];
  }
  const options: string[] = [];
  for (const part of factory.params) {
    if (part.trim() === '') continue;
    const name = /^\s*([A-Za-z_$][\w$]*)/.exec(part)?.[1];
    if (name) options.push(name);
    else unrecognised.add(GAP_SIGNATURE);
  }
  return options;
}

function collectImports({ code, masked }: Scanned, unrecognised: Set<string>): string[] {
  const found = new Set<string>();
  for (const match of masked.matchAll(/\b(?:import|export)\s+(?:[\w*$\s{},]*?\s*from\s*)?((['"]) *\2)/gd)) {
    // masked blanked the content of the string: the specifier is read again from code, same positions.
    const [from, to] = match.indices![1];
    found.add(code.slice(from + 1, to - 1));
  }
  for (const match of masked.matchAll(/\bimport\s*\(/g)) {
    const argument = /^\s*(['"])([^'"\n]+)\1\s*[,)]/.exec(code.slice(match.index + match[0].length));
    if (argument) found.add(argument[2]);
    else unrecognised.add(GAP_DYNAMIC_IMPORT);
  }
  if (/\b(?:require|createRequire)\b/.test(masked)) unrecognised.add('require');
  return [...found];
}

/** Dotted paths read on presence; a bare access that is only the prefix of a dotted member is not a member. */
function collectPresenceMembers(masked: string, factory: Factory, unrecognised: Set<string>): string[] {
  const body = factory.recognised
    ? masked.slice(0, factory.span[0]) + ' '.repeat(factory.span[1] - factory.span[0]) + masked.slice(factory.span[1])
    : masked;
  const found = new Set<string>();
  for (const match of body.matchAll(/(?<![\w$])presence(?![\w$])/g)) {
    const before = body.slice(0, match.index).trimEnd();
    const path: string[] = [];
    let rest = body.slice(match.index + match[0].length);
    for (let link = /^\s*\??\.\s*([A-Za-z_$][\w$]*)/.exec(rest); link; link = /^\s*\??\.\s*([A-Za-z_$][\w$]*)/.exec(rest)) {
      path.push(link[1]);
      rest = rest.slice(link[0].length);
    }
    if (before.endsWith('.') || path.length === 0) unrecognised.add(GAP_PRESENCE);
    else found.add(path.join('.'));
  }
  return [...found].filter((member) => ![...found].some((other) => other.startsWith(`${member}.`)));
}

export function inspectHelperSource(source: string): HelperContract {
  const scanned = scan(source);
  const unrecognised = new Set<string>();
  const factory = readFactory(scanned.masked);
  return {
    imports: collectImports(scanned, unrecognised),
    presenceMembers: collectPresenceMembers(scanned.masked, factory, unrecognised),
    options: collectOptions(factory, unrecognised),
    unrecognised: [...unrecognised],
  };
}

/** Gaps between what the helper uses and what the bridge implements; empty if the helper fits within the contract. */
export function contractGaps(contract: HelperContract): string[] {
  const members: readonly string[] = PRESENCE_MEMBERS;
  return [
    ...contract.imports.filter((specifier) => !specifier.startsWith('node:')).map((specifier) => `import ${specifier}`),
    ...contract.presenceMembers.filter((member) => !members.includes(member)).map((member) => `presence.${member}`),
    ...contract.options.filter((option) => !KNOWN_OPTIONS.includes(option)).map((option) => `option ${option}`),
    ...contract.unrecognised,
  ];
}
