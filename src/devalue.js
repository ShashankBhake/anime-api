/**
 * Safe, zero-eval parser for SvelteKit hydration JS literals and IIFEs
 * emitted by __sveltekit_*.resolve(id, () => ...).
 *
 * Cloudflare Workers disallow eval() and new Function(). This parser handles
 * the exact subset SvelteKit's devalue serializer emits:
 *   - Primitives: strings ("...", '...'), numbers, booleans, null, undefined, void 0
 *   - Containers: [...], Array(n), {...} (quoted/unquoted keys)
 *   - IIFEs: (function(a,b,...){ a.x=...; c[0]=...; return expr; })(arg1, arg2, ...)
 */

function isIdentStart(ch) {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    ch === "_" ||
    ch === "$"
  );
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function isDigit(ch) {
  return ch >= "0" && ch <= "9";
}

class JSExprParser {
  constructor(src, env = {}) {
    this.src = src;
    this.len = src.length;
    this.pos = 0;
    this.env = env;
  }

  skipWS() {
    while (this.pos < this.len) {
      const ch = this.src[this.pos];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        this.pos++;
      } else if (ch === "/" && this.src[this.pos + 1] === "/") {
        this.pos += 2;
        while (this.pos < this.len && this.src[this.pos] !== "\n") this.pos++;
      } else if (ch === "/" && this.src[this.pos + 1] === "*") {
        const end = this.src.indexOf("*/", this.pos + 2);
        this.pos = end === -1 ? this.len : end + 2;
      } else {
        break;
      }
    }
  }

  peek() {
    this.skipWS();
    return this.src[this.pos];
  }

  match(str) {
    this.skipWS();
    if (this.src.startsWith(str, this.pos)) {
      this.pos += str.length;
      return true;
    }
    return false;
  }

  readIdent() {
    this.skipWS();
    const start = this.pos;
    if (start >= this.len || !isIdentStart(this.src[start])) return null;
    this.pos++;
    while (this.pos < this.len && isIdentPart(this.src[this.pos])) this.pos++;
    return this.src.slice(start, this.pos);
  }

  readString() {
    this.skipWS();
    const quote = this.src[this.pos++];
    let out = "";
    while (this.pos < this.len) {
      const ch = this.src[this.pos++];
      if (ch === quote) return out;
      if (ch === "\\") {
        const esc = this.src[this.pos++];
        switch (esc) {
          case "n":
            out += "\n";
            break;
          case "r":
            out += "\r";
            break;
          case "t":
            out += "\t";
            break;
          case "b":
            out += "\b";
            break;
          case "f":
            out += "\f";
            break;
          case "v":
            out += "\v";
            break;
          case "0":
            out += "\0";
            break;
          case "\\":
          case "'":
          case '"':
          case "/":
            out += esc;
            break;
          case "u": {
            if (this.src[this.pos] === "{") {
              const close = this.src.indexOf("}", this.pos + 1);
              const hex = this.src.slice(this.pos + 1, close);
              out += String.fromCodePoint(parseInt(hex, 16));
              this.pos = close + 1;
            } else {
              const hex = this.src.slice(this.pos, this.pos + 4);
              out += String.fromCharCode(parseInt(hex, 16));
              this.pos += 4;
            }
            break;
          }
          case "x": {
            const hex = this.src.slice(this.pos, this.pos + 2);
            out += String.fromCharCode(parseInt(hex, 16));
            this.pos += 2;
            break;
          }
          case "\n":
            break;
          case "\r":
            if (this.src[this.pos] === "\n") this.pos++;
            break;
          default:
            out += esc;
        }
      } else {
        out += ch;
      }
    }
    throw new Error("Unterminated string literal");
  }

  readNumber() {
    this.skipWS();
    const start = this.pos;
    if (this.src[this.pos] === "-" || this.src[this.pos] === "+") this.pos++;
    if (this.src[this.pos] === ".") {
      this.pos++;
      while (this.pos < this.len && isDigit(this.src[this.pos])) this.pos++;
    } else {
      while (this.pos < this.len && isDigit(this.src[this.pos])) this.pos++;
      if (this.src[this.pos] === ".") {
        this.pos++;
        while (this.pos < this.len && isDigit(this.src[this.pos])) this.pos++;
      }
    }
    if (this.src[this.pos] === "e" || this.src[this.pos] === "E") {
      this.pos++;
      if (this.src[this.pos] === "+" || this.src[this.pos] === "-") this.pos++;
      while (this.pos < this.len && isDigit(this.src[this.pos])) this.pos++;
    }
    return Number(this.src.slice(start, this.pos));
  }

  parseArray() {
    this.match("[");
    const arr = [];
    while (this.pos < this.len) {
      this.skipWS();
      if (this.src[this.pos] === "]") {
        this.pos++;
        return arr;
      }
      if (this.src[this.pos] === ",") {
        arr.push(undefined);
        this.pos++;
        continue;
      }
      arr.push(this.parseExpr());
      this.skipWS();
      if (this.src[this.pos] === ",") {
        this.pos++;
      } else if (this.src[this.pos] === "]") {
        this.pos++;
        return arr;
      } else {
        throw new Error(`Expected ',' or ']' at ${this.pos}`);
      }
    }
    throw new Error("Unterminated array");
  }

  parseObject() {
    this.match("{");
    const obj = {};
    while (this.pos < this.len) {
      this.skipWS();
      if (this.src[this.pos] === "}") {
        this.pos++;
        return obj;
      }
      let key;
      const ch = this.src[this.pos];
      if (ch === '"' || ch === "'") {
        key = this.readString();
      } else if (isDigit(ch)) {
        key = String(this.readNumber());
      } else {
        key = this.readIdent();
        if (key === null) {
          throw new Error(`Expected object key at ${this.pos}`);
        }
      }
      this.skipWS();
      if (this.src[this.pos] !== ":") {
        // Shorthand property {a}
        obj[key] = Object.prototype.hasOwnProperty.call(this.env, key)
          ? this.env[key]
          : undefined;
      } else {
        this.pos++;
        obj[key] = this.parseExpr();
      }
      this.skipWS();
      if (this.src[this.pos] === ",") {
        this.pos++;
      } else if (this.src[this.pos] === "}") {
        this.pos++;
        return obj;
      } else {
        throw new Error(`Expected ',' or '}' at ${this.pos}`);
      }
    }
    throw new Error("Unterminated object");
  }

  parseCallArgs() {
    this.match("(");
    const args = [];
    while (this.pos < this.len) {
      this.skipWS();
      if (this.src[this.pos] === ")") {
        this.pos++;
        return args;
      }
      args.push(this.parseExpr());
      this.skipWS();
      if (this.src[this.pos] === ",") {
        this.pos++;
      } else if (this.src[this.pos] === ")") {
        this.pos++;
        return args;
      } else {
        throw new Error(`Expected ',' or ')' at ${this.pos}`);
      }
    }
    throw new Error("Unterminated argument list");
  }

  parseExpr() {
    this.skipWS();
    const ch = this.src[this.pos];

    if (ch === '"' || ch === "'") return this.readString();
    if (ch === "[") return this.parseArray();
    if (ch === "{") return this.parseObject();

    if (ch === "(") {
      const saved = this.pos;
      this.pos++;
      this.skipWS();
      if (this.src.startsWith("function", this.pos) && !isIdentPart(this.src[this.pos + 8] || "")) {
        this.pos = saved;
        return this.parseIIFE();
      }
      const val = this.parseExpr();
      if (!this.match(")")) throw new Error(`Expected ')' at ${this.pos}`);
      return val;
    }

    if (ch === "-" || ch === "+" || ch === "." || isDigit(ch)) {
      if ((ch === "-" || ch === "+") && !isDigit(this.src[this.pos + 1]) && this.src[this.pos + 1] !== ".") {
        this.pos++;
        const v = this.parseExpr();
        return ch === "-" ? -v : +v;
      }
      return this.readNumber();
    }

    if (ch === "!") {
      this.pos++;
      return !this.parseExpr();
    }

    const ident = this.readIdent();
    if (ident === null) {
      throw new Error(`Unexpected token '${this.src.slice(this.pos, this.pos + 20)}' at ${this.pos}`);
    }

    let val;
    if (ident === "true") val = true;
    else if (ident === "false") val = false;
    else if (ident === "null") val = null;
    else if (ident === "undefined") val = undefined;
    else if (ident === "NaN") val = NaN;
    else if (ident === "Infinity") val = Infinity;
    else if (ident === "void") {
      this.parseExpr();
      return undefined;
    } else if (ident === "Array") {
      if (this.peek() === "(") {
        const args = this.parseCallArgs();
        if (args.length === 1 && typeof args[0] === "number") {
          return new Array(args[0]);
        }
        return args;
      }
      return [];
    } else if (ident === "Object") {
      if (this.match(".")) {
        const method = this.readIdent();
        const args = this.parseCallArgs();
        if (method === "create") return Object.create(args[0] ?? null);
        if (method === "assign") return Object.assign(...args);
      }
      return {};
    } else if (ident === "new") {
      const ctor = this.readIdent();
      const args = this.peek() === "(" ? this.parseCallArgs() : [];
      if (ctor === "Date") return new Date(args[0]).toISOString();
      if (ctor === "URL") return String(args[0] ?? "");
      if (ctor === "Map") return Object.fromEntries(args[0] || []);
      if (ctor === "Set") return Array.from(args[0] || []);
      return null;
    } else if (ident === "function") {
      this.pos -= ident.length;
      return this.parseFunctionCall();
    } else if (Object.prototype.hasOwnProperty.call(this.env, ident)) {
      val = this.env[ident];
    } else {
      // Unknown identifier (e.g. __sveltekit_xxx.defer(1)) — skip property/call chain gracefully
      val = null;
      while (true) {
        this.skipWS();
        if (this.src[this.pos] === ".") {
          this.pos++;
          this.readIdent();
        } else if (this.src[this.pos] === "(") {
          this.parseCallArgs();
        } else if (this.src[this.pos] === "[") {
          this.pos++;
          this.parseExpr();
          this.match("]");
        } else {
          break;
        }
      }
      return val;
    }

    // Handle member access like a.foo or c[0]
    while (true) {
      this.skipWS();
      if (this.src[this.pos] === ".") {
        this.pos++;
        const prop = this.readIdent();
        val = val != null ? val[prop] : undefined;
      } else if (this.src[this.pos] === "[") {
        this.pos++;
        const idx = this.parseExpr();
        this.match("]");
        val = val != null ? val[idx] : undefined;
      } else {
        break;
      }
    }
    return val;
  }

  parseIIFE() {
    this.match("(");
    const fnRes = this.parseFunctionCall(true);
    return fnRes;
  }

  parseFunctionCall(wrappedInParens = false) {
    if (!this.match("function")) {
      throw new Error(`Expected 'function' at ${this.pos}`);
    }
    // Optional name
    this.skipWS();
    if (isIdentStart(this.src[this.pos] || "")) {
      this.readIdent();
    }
    // Parameter list
    if (!this.match("(")) throw new Error(`Expected '(' at ${this.pos}`);
    const params = [];
    while (this.pos < this.len) {
      this.skipWS();
      if (this.src[this.pos] === ")") {
        this.pos++;
        break;
      }
      const p = this.readIdent();
      if (p) params.push(p);
      this.skipWS();
      if (this.src[this.pos] === ",") this.pos++;
    }

    // Capture body slice by balancing braces (ignoring strings)
    if (!this.match("{")) throw new Error(`Expected '{' at ${this.pos}`);
    const bodyStart = this.pos;
    let depth = 1;
    while (this.pos < this.len && depth > 0) {
      const ch = this.src[this.pos];
      if (ch === '"' || ch === "'") {
        this.readString();
      } else if (ch === "{") {
        depth++;
        this.pos++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) break;
        this.pos++;
      } else {
        this.pos++;
      }
    }
    const body = this.src.slice(bodyStart, this.pos);
    this.match("}");
    if (wrappedInParens) this.match(")");

    const args = this.peek() === "(" ? this.parseCallArgs() : [];
    const localEnv = { ...this.env };
    for (let i = 0; i < params.length; i++) {
      localEnv[params[i]] = args[i];
    }
    return executeBody(body, localEnv);
  }
}

function executeBody(body, env) {
  const parser = new JSExprParser(body, env);
  while (parser.pos < parser.len) {
    parser.skipWS();
    if (parser.pos >= parser.len) break;
    if (parser.src[parser.pos] === ";") {
      parser.pos++;
      continue;
    }

    const saved = parser.pos;
    const kw = parser.readIdent();
    if (kw === "return") {
      const res = parser.parseExpr();
      return res;
    }
    if (kw === "var" || kw === "let" || kw === "const") {
      const name = parser.readIdent();
      if (parser.match("=")) {
        env[name] = parser.parseExpr();
      }
      parser.match(";");
      continue;
    }

    // Assignment: ident.prop = expr;  or  ident[idx] = expr;  or  ident = expr;
    parser.pos = saved;
    const targetName = parser.readIdent();
    if (!targetName) {
      throw new Error(`Unexpected statement in IIFE body at ${parser.pos}`);
    }
    const chain = [];
    while (true) {
      parser.skipWS();
      if (parser.src[parser.pos] === ".") {
        parser.pos++;
        chain.push(parser.readIdent());
      } else if (parser.src[parser.pos] === "[") {
        parser.pos++;
        chain.push(parser.parseExpr());
        parser.match("]");
      } else {
        break;
      }
    }
    if (!parser.match("=")) {
      // Skip non-assignment statement until ';'
      while (parser.pos < parser.len && parser.src[parser.pos] !== ";") parser.pos++;
      parser.match(";");
      continue;
    }
    const value = parser.parseExpr();
    if (chain.length === 0) {
      env[targetName] = value;
    } else {
      let cur = env[targetName];
      for (let i = 0; i < chain.length - 1; i++) {
        if (cur == null) break;
        cur = cur[chain[i]];
      }
      if (cur != null) {
        cur[chain[chain.length - 1]] = value;
      }
    }
    parser.match(";");
  }
  return undefined;
}

/**
 * Parse a standalone JS expression string without eval().
 */
export function parseJSExpr(src, env = {}) {
  const parser = new JSExprParser(src, env);
  return parser.parseExpr();
}

/**
 * Extract and parse all __sveltekit_*.resolve(id, () => <expr>) payloads from HTML.
 * Returns a Map of numeric resolve id -> parsed value (first element of [data, error]).
 */
export function extractSvelteKitResolves(html) {
  const map = new Map();
  const re = /__sveltekit_[A-Za-z0-9_]+\.resolve\(\s*(\d+)\s*,\s*\(\s*\)\s*=>\s*/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const id = Number(m[1]);
    const start = m.index + m[0].length;
    // Slice to the end of the enclosing <script> tag
    const scriptEnd = html.indexOf("</script>", start);
    const exprSrc = html.slice(start, scriptEnd === -1 ? html.length : scriptEnd);
    try {
      const parser = new JSExprParser(exprSrc);
      const val = parser.parseExpr();
      map.set(id, val);
    } catch {
      // Ignore individual blocks that fail to parse
    }
  }
  return map;
}

/**
 * Extract and parse the `items:[...]` array from a miruro.cx /search HTML page.
 */
export function extractSearchItems(html) {
  const marker = "items:[";
  const idx = html.indexOf(marker);
  if (idx === -1) return [];
  const start = idx + "items:".length;
  const scriptEnd = html.indexOf("</script>", start);
  const slice = html.slice(start, scriptEnd === -1 ? html.length : scriptEnd);
  try {
    const items = parseJSExpr(slice);
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}
