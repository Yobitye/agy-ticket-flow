// Zero-dependency safe YAML subset parser for SKILL.md and ticket Markdown frontmatter.
// Supports mappings, nested mappings, block sequences, flow sequences, quoted/unquoted scalars,
// and literal (|, |-) / folded (>, >-) block scalars. Protects against prototype pollution.

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const DOUBLE_QUOTE_ESCAPES = {
  n: "\n",
  r: "\r",
  t: "\t",
  '"': '"',
  "\\": "\\",
};

function stripInlineComment(raw) {
  let quote = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote === '"') {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && raw[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || raw[i - 1] === " " || raw[i - 1] === "\t")) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function isSingleQuotedScalar(s) {
  if (s.length < 2 || s[0] !== "'" || s[s.length - 1] !== "'") return false;
  for (let i = 1; i < s.length - 1; i += 1) {
    if (s[i] === "'") {
      if (s[i + 1] === "'") {
        i += 1;
      } else {
        return false;
      }
    }
  }
  return true;
}

function isDoubleQuotedScalar(s) {
  if (s.length < 2 || s[0] !== '"' || s[s.length - 1] !== '"') return false;
  for (let i = 1; i < s.length - 1; i += 1) {
    if (s[i] === "\\") {
      i += 1;
      if (i >= s.length - 1) return false;
      continue;
    }
    if (s[i] === '"') return false;
  }
  return true;
}

function unquoteScalar(raw) {
  const cleaned = stripInlineComment(String(raw ?? "")).trim();
  if (cleaned === "") return "";
  if (isSingleQuotedScalar(cleaned)) {
    return cleaned.slice(1, -1).replace(/''/g, "'");
  }
  if (isDoubleQuotedScalar(cleaned)) {
    return cleaned
      .slice(1, -1)
      .replace(/\\([nrt"\\])/g, (_, esc) => DOUBLE_QUOTE_ESCAPES[esc]);
  }
  if (cleaned === "true") return true;
  if (cleaned === "false") return false;
  if (cleaned === "null" || cleaned === "~") return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(cleaned)) {
    return Number(cleaned);
  }
  return cleaned;
}

function parseFlowSequence(raw) {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  const items = [];
  let current = "";
  let quote = null;
  let escaping = false;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote === '"') {
      current += ch;
      escaping = true;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ",") {
      const token = current.trim();
      if (token.length > 0) items.push(unquoteScalar(token));
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail.length > 0) items.push(unquoteScalar(tail));
  return items;
}

function countIndent(line) {
  let i = 0;
  while (i < line.length && line[i] === " ") i += 1;
  return i;
}

function splitKeyValue(trimmed) {
  let quote = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote === '"') {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && trimmed[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ":" && (i + 1 === trimmed.length || trimmed[i + 1] === " " || trimmed[i + 1] === "\t")) {
      const key = trimmed.slice(0, i).trim();
      const rest = trimmed.slice(i + 1).trim();
      return { key: String(unquoteScalar(key)), rest };
    }
  }
  return null;
}

function collectBlockScalar(lines, startIdx, parentIndent, style) {
  const isFolded = style.startsWith(">");
  const chompStrip = style.endsWith("-");
  const collected = [];
  let blockIndent = null;
  let idx = startIdx;

  while (idx < lines.length) {
    const rawLine = lines[idx];
    if (rawLine.trim() === "") {
      collected.push("");
      idx += 1;
      continue;
    }
    const indent = countIndent(rawLine);
    if (indent <= parentIndent) {
      break;
    }
    if (blockIndent === null) {
      blockIndent = indent;
    }
    collected.push(rawLine.slice(Math.min(blockIndent, indent)));
    idx += 1;
  }

  while (collected.length > 0 && collected[collected.length - 1] === "") {
    collected.pop();
  }

  let text;
  if (isFolded) {
    const parts = [];
    for (let i = 0; i < collected.length; i += 1) {
      const line = collected[i];
      if (line === "") {
        parts.push("\n");
      } else if (parts.length > 0 && parts[parts.length - 1] !== "\n") {
        parts.push(" " + line);
      } else {
        parts.push(line);
      }
    }
    text = parts.join("").trim();
  } else {
    text = collected.join("\n");
  }

  if (!chompStrip && text.length > 0 && !isFolded) {
    text += "\n";
  }
  return { value: text, nextIdx: idx };
}

function skipBlankAndComments(lines, startIdx) {
  let idx = startIdx;
  while (idx < lines.length) {
    const t = lines[idx].trim();
    if (t === "" || t.startsWith("#")) {
      idx += 1;
    } else {
      break;
    }
  }
  return idx;
}

function parseMappingValue(lines, idx, entryIndent, rawRest) {
  const rest = stripInlineComment(rawRest).trim();
  if (rest === "|" || rest === "|-" || rest === ">" || rest === ">-") {
    return collectBlockScalar(lines, idx + 1, entryIndent, rest);
  }
  if (rest === "") {
    const look = skipBlankAndComments(lines, idx + 1);
    if (look < lines.length && countIndent(lines[look]) > entryIndent) {
      return parseBlock(lines, look, entryIndent + 1);
    }
    if (
      look < lines.length &&
      countIndent(lines[look]) === entryIndent &&
      (lines[look].trim() === "-" || lines[look].trim().startsWith("- "))
    ) {
      return parseBlock(lines, look, entryIndent);
    }
    return { value: null, nextIdx: idx + 1 };
  }
  if (rest.startsWith("[") && rest.endsWith("]")) {
    return { value: parseFlowSequence(rest), nextIdx: idx + 1 };
  }
  if (rest === "{}") {
    return { value: {}, nextIdx: idx + 1 };
  }
  return { value: unquoteScalar(rest), nextIdx: idx + 1 };
}

function parseBlock(lines, startIdx, minIndent) {
  let idx = skipBlankAndComments(lines, startIdx);
  if (idx >= lines.length) {
    return { value: {}, nextIdx: idx };
  }

  const firstIndent = countIndent(lines[idx]);
  if (firstIndent < minIndent) {
    return { value: {}, nextIdx: idx };
  }

  const firstTrimmed = lines[idx].trim();
  if (firstTrimmed === "-" || firstTrimmed.startsWith("- ")) {
    const arr = [];
    while (idx < lines.length) {
      const rawLine = lines[idx];
      const trimmed = rawLine.trim();
      if (trimmed === "" || trimmed.startsWith("#")) {
        idx += 1;
        continue;
      }
      const indent = countIndent(rawLine);
      if (indent < firstIndent) break;
      if (indent > firstIndent) {
        // Continuation line for previous string item
        if (arr.length > 0 && typeof arr[arr.length - 1] === "string") {
          arr[arr.length - 1] = `${arr[arr.length - 1]} ${stripInlineComment(trimmed).trim()}`.trim();
        }
        idx += 1;
        continue;
      }
      if (!(trimmed === "-" || trimmed.startsWith("- "))) break;
      const itemRest = trimmed.slice(1).trim();
      const cleanedItemRest = stripInlineComment(itemRest).trim();
      if (cleanedItemRest === "") {
        const look = skipBlankAndComments(lines, idx + 1);
        if (look < lines.length && countIndent(lines[look]) > firstIndent) {
          const nested = parseBlock(lines, look, firstIndent + 1);
          arr.push(nested.value);
          idx = nested.nextIdx;
        } else {
          arr.push(null);
          idx += 1;
        }
      } else if (cleanedItemRest.startsWith("[") && cleanedItemRest.endsWith("]")) {
        arr.push(parseFlowSequence(cleanedItemRest));
        idx += 1;
      } else if (cleanedItemRest === "{}") {
        arr.push({});
        idx += 1;
      } else {
        const itemKv = splitKeyValue(cleanedItemRest);
        if (itemKv) {
          let contentCol = firstIndent + 1;
          while (contentCol < rawLine.length && rawLine[contentCol] === " ") {
            contentCol += 1;
          }
          const itemObj = {};
          const firstVal = parseMappingValue(lines, idx, contentCol, itemKv.rest);
          if (!FORBIDDEN_KEYS.has(itemKv.key)) {
            itemObj[itemKv.key] = firstVal.value;
          }
          idx = firstVal.nextIdx;

          const look = skipBlankAndComments(lines, idx);
          if (look < lines.length && countIndent(lines[look]) > firstIndent) {
            const siblings = parseBlock(lines, look, firstIndent + 1);
            if (siblings.value && typeof siblings.value === "object" && !Array.isArray(siblings.value)) {
              for (const [k, v] of Object.entries(siblings.value)) {
                if (!FORBIDDEN_KEYS.has(k)) {
                  itemObj[k] = v;
                }
              }
            }
            idx = siblings.nextIdx;
          }
          arr.push(itemObj);
        } else {
          arr.push(unquoteScalar(itemRest));
          idx += 1;
        }
      }
    }
    return { value: arr, nextIdx: idx };
  }

  const obj = {};
  while (idx < lines.length) {
    const rawLine = lines[idx];
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      idx += 1;
      continue;
    }
    const indent = countIndent(rawLine);
    if (indent < firstIndent) break;
    if (indent > firstIndent) {
      throw new Error(`Unexpected indentation at YAML line ${idx + 1}: ${rawLine}`);
    }

    const cleanedLine = stripInlineComment(trimmed).trim();
    const kv = splitKeyValue(cleanedLine);
    if (!kv) {
      throw new Error(`Invalid YAML mapping entry at line ${idx + 1}: ${rawLine}`);
    }

    const { key, rest } = kv;
    const parsedVal = parseMappingValue(lines, idx, firstIndent, rest);
    idx = parsedVal.nextIdx;

    if (!FORBIDDEN_KEYS.has(key)) {
      obj[key] = parsedVal.value;
    }
  }

  return { value: obj, nextIdx: idx };
}

/**
 * Parses a YAML frontmatter block into a plain JS object.
 */
export function parseYamlLite(yamlText) {
  const normalized = String(yamlText ?? "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const { value } = parseBlock(lines, 0, 0);
  return value;
}
