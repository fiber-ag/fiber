/** A field name that is a real column (not `words[]` or `window.t0`). */
export const isColumn = (name: string) => /^[a-z_][a-z0-9_]*$/.test(name);

const NOT_COLUMN = new Set(["primary", "unique", "check", "constraint", "foreign", "exclude"]);

/** Split a comma-separated SQL list at top-level commas (outside parens and single-quoted strings). */
function splitTopLevel(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inQuote = false;
  let part = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'") {
      if (inQuote && s[i + 1] === "'") {
        part += "''";
        i++;
        continue;
      }
      inQuote = !inQuote;
    } else if (!inQuote) {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if (ch === "," && depth === 0) {
        parts.push(part);
        part = "";
        continue;
      }
    }
    part += ch;
  }
  parts.push(part);
  return parts;
}

/** Extract the SELECT list of a CREATE VIEW statement up to the top-level FROM keyword. */
function viewSelectList(body: string): string {
  let depth = 0;
  let inQuote = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "'") {
      if (inQuote && body[i + 1] === "'") {
        i++;
        continue;
      }
      inQuote = !inQuote;
    } else if (!inQuote) {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if (depth === 0 && /^from\b/i.test(body.slice(i)) && (i === 0 || !/\w/.test(body[i - 1]))) {
        return body.slice(0, i);
      }
    }
  }
  return body;
}

/** Each table or view's columns after running the migrations in order: create table/view, then add, drop and rename column. */
export function fiberColumns(migrations: string[]): Map<string, Set<string>> {
  const tables = new Map<string, Set<string>>();
  for (const raw of migrations) {
    const sql = raw.replace(/--[^\n]*/g, "");
    for (const stmt of sql.split(";")) {
      const create = /create\s+table\s+(?:if\s+not\s+exists\s+)?(\w+)\s*\(([\s\S]*)\)/i.exec(stmt);
      if (create) {
        const cols = new Set<string>();
        for (const p of splitTopLevel(create[2])) {
          const word = /^\s*"?(\w+)"?/.exec(p)?.[1]?.toLowerCase();
          if (word && !NOT_COLUMN.has(word)) cols.add(word);
        }
        tables.set(create[1].toLowerCase(), cols);
        continue;
      }
      const view = /create\s+(?:or\s+replace\s+)?view\s+(\w+)\s+as\s+select\s+([\s\S]*)/i.exec(stmt);
      if (view) {
        const cols = new Set<string>();
        for (const item of splitTopLevel(viewSelectList(view[2]))) {
          const alias = /\bas\s+"?(\w+)"?\s*$/i.exec(item)?.[1];
          const col = alias ?? /(?:\.)?"?(\w+)"?\s*$/.exec(item)?.[1];
          if (col) cols.add(col.toLowerCase());
        }
        tables.set(view[1].toLowerCase(), cols);
        continue;
      }
      const alter = /alter\s+table\s+(?:if\s+exists\s+)?(\w+)([\s\S]*)/i.exec(stmt);
      if (!alter) continue;
      const cols = tables.get(alter[1].toLowerCase());
      if (!cols) continue;
      for (const m of alter[2].matchAll(/add\s+column\s+(?:if\s+not\s+exists\s+)?"?(\w+)/gi)) cols.add(m[1].toLowerCase());
      for (const m of alter[2].matchAll(/drop\s+column\s+(?:if\s+exists\s+)?"?(\w+)/gi)) cols.delete(m[1].toLowerCase());
      for (const m of alter[2].matchAll(/rename\s+column\s+"?(\w+)"?\s+to\s+"?(\w+)/gi)) {
        cols.delete(m[1].toLowerCase());
        cols.add(m[2].toLowerCase());
      }
    }
  }
  return tables;
}
