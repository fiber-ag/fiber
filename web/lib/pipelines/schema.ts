/** A field name that is a real column (not `words[]` or `window.t0`). */
export const isColumn = (name: string) => /^[a-z_][a-z0-9_]*$/.test(name);

const NOT_COLUMN = new Set(["primary", "unique", "check", "constraint", "foreign", "exclude"]);

/** Each table's columns after running the migrations in order: create table, then add, drop and rename column. */
export function fiberColumns(migrations: string[]): Map<string, Set<string>> {
  const tables = new Map<string, Set<string>>();
  for (const raw of migrations) {
    const sql = raw.replace(/--[^\n]*/g, "");
    for (const stmt of sql.split(";")) {
      const create = /create\s+table\s+(?:if\s+not\s+exists\s+)?(\w+)\s*\(([\s\S]*)\)/i.exec(stmt);
      if (create) {
        const cols = new Set<string>();
        let depth = 0;
        let part = "";
        const parts: string[] = [];
        for (const ch of create[2]) {
          if (ch === "(") depth++;
          if (ch === ")") depth--;
          if (ch === "," && depth === 0) {
            parts.push(part);
            part = "";
          } else part += ch;
        }
        parts.push(part);
        for (const p of parts) {
          const word = /^\s*"?(\w+)"?/.exec(p)?.[1]?.toLowerCase();
          if (word && !NOT_COLUMN.has(word)) cols.add(word);
        }
        tables.set(create[1].toLowerCase(), cols);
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
