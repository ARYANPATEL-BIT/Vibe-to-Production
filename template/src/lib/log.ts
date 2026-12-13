// Structured logs: one JSON object per line, so your host can search and filter them.
// Log the fields you choose, never whole request bodies or headers. As a safety net,
// values under keys that usually hold secrets, and strings shaped like tokens, become "[redacted]".
type Fields = Record<string, unknown>;

const SECRET_KEY = /passw(or)?d|^pass$|passphrase|secret|token|authorization|cookie|api[-_]?key|session|credential|private[-_]?key/i;
const SECRET_VALUE = /^Bearer\s|^eyJ[\w-]+\.[\w-]+\.[\w-]*$/; // bearer headers and JWTs

function redact(value: unknown, depth: number, parents: WeakSet<object>): unknown {
  if (typeof value === "string") return SECRET_VALUE.test(value) ? "[redacted]" : value;
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (value === null || typeof value !== "object") return value;
  if (parents.has(value)) return "[circular]";
  if (depth >= 5) return "[too deep]";
  parents.add(value);
  const out = Array.isArray(value)
    ? value.map((v) => redact(v, depth + 1, parents))
    : Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, SECRET_KEY.test(k) ? "[redacted]" : redact(v, depth + 1, parents)]),
      );
  parents.delete(value);
  return out;
}

export function redactFields(fields: Fields): Fields {
  return redact(fields, 0, new WeakSet()) as Fields;
}

function write(level: "info" | "warn" | "error", msg: string, fields: Fields = {}) {
  const line = JSON.stringify({ level, msg, time: new Date().toISOString(), ...redactFields(fields) });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export const log = {
  info: (msg: string, fields?: Fields) => write("info", msg, fields),
  warn: (msg: string, fields?: Fields) => write("warn", msg, fields),
  error: (msg: string, fields?: Fields) => write("error", msg, fields),
};
