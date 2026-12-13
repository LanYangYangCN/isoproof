// A deliberately tiny SQL subset.
//
// The tool is only honest if it refuses what it cannot model. Anything that
// does not match one of the three shapes below raises UnsupportedStatement,
// which the caller turns into an abstention (IS041) — never into a guess.

export class UnsupportedStatement extends Error {
  constructor(sql, why) {
    super(`unsupported statement (${why}): ${sql}`);
    this.name = 'UnsupportedStatement';
    this.sql = sql;
    this.why = why;
  }
}

const IDENT = '[A-Za-z_][A-Za-z0-9_]*';

function parseLiteral(text) {
  const t = text.trim();
  if (/^-?\d+$/.test(t)) return Number(t);
  const m = /^'([^']*)'$/.exec(t) || /^"([^"]*)"$/.exec(t);
  if (m) return m[1];
  return undefined;
}

function parseWhere(text, sql) {
  if (text == null) return null;
  const m = new RegExp(`^\\s*(${IDENT})\\s*=\\s*(.+?)\\s*$`).exec(text);
  if (!m) throw new UnsupportedStatement(sql, 'WHERE must be a single column = literal');
  const value = parseLiteral(m[2]);
  if (value === undefined) throw new UnsupportedStatement(sql, 'WHERE value is not an integer or quoted string');
  return { column: m[1], value };
}

function parseAssign(text, sql) {
  const t = text.trim();
  const ref = new RegExp(`^@(${IDENT})(?:\\s*([+-])\\s*(\\d+))?$`).exec(t);
  if (ref) {
    const delta = ref[2] ? Number(`${ref[2]}${ref[3]}`) : 0;
    return { kind: 'ref', ref: ref[1], delta };
  }
  const rel = new RegExp(`^(${IDENT})\\s*([+-])\\s*(\\d+)$`).exec(t);
  if (rel) {
    return { kind: 'relative', delta: Number(`${rel[2]}${rel[3]}`) };
  }
  const lit = parseLiteral(t);
  if (lit !== undefined) return { kind: 'literal', value: lit };
  throw new UnsupportedStatement(sql, 'SET value must be <col> ± int, @binding ± int, or a literal');
}

export function parseStatement(sql) {
  if (typeof sql !== 'string' || sql.trim() === '') {
    throw new UnsupportedStatement(String(sql), 'empty statement');
  }
  const text = sql.trim().replace(/\s+/g, ' ');

  let m = new RegExp(
    `^SELECT\\s+(.+?)\\s+FROM\\s+(${IDENT})(?:\\s+WHERE\\s+(.+))?$`,
    'i',
  ).exec(text);
  if (m) {
    const raw = m[1].trim();
    const isCount = /^count\s*\(\s*\*\s*\)$/i.test(raw);
    const columns = isCount ? '*' : raw === '*' ? '*' : raw.split(',').map((c) => c.trim());
    if (columns !== '*') {
      for (const c of columns) {
        if (!new RegExp(`^${IDENT}$`).test(c)) {
          throw new UnsupportedStatement(sql, 'SELECT list must be *, COUNT(*), or plain column names');
        }
      }
    }
    return { kind: 'select', table: m[2], columns, count: isCount, where: parseWhere(m[3], sql) };
  }

  m = new RegExp(
    `^UPDATE\\s+(${IDENT})\\s+SET\\s+(.+?)\\s+WHERE\\s+(${IDENT})\\s*=\\s*(.+)$`,
    'i',
  ).exec(text);
  if (m) {
    const set = new RegExp(`^(${IDENT})\\s*=\\s*(.+)$`).exec(m[2].trim());
    if (!set) throw new UnsupportedStatement(sql, 'SET must assign exactly one column');
    const whereValue = parseLiteral(m[4]);
    if (whereValue === undefined) throw new UnsupportedStatement(sql, 'WHERE value is not an integer or quoted string');
    return {
      kind: 'update',
      table: m[1],
      column: set[1],
      assign: parseAssign(set[2], sql),
      where: { column: m[3], value: whereValue },
    };
  }

  m = new RegExp(
    `^INSERT\\s+INTO\\s+(${IDENT})\\s*\\(([^)]+)\\)\\s*VALUES\\s*\\(([^)]+)\\)$`,
    'i',
  ).exec(text);
  if (m) {
    const columns = m[2].split(',').map((c) => c.trim());
    const rawValues = m[3].split(',').map((v) => v.trim());
    if (columns.length !== rawValues.length) {
      throw new UnsupportedStatement(sql, 'column/value count mismatch');
    }
    const values = rawValues.map((v) => {
      const lit = parseLiteral(v);
      if (lit === undefined) throw new UnsupportedStatement(sql, 'INSERT values must be literals');
      return lit;
    });
    return { kind: 'insert', table: m[1], columns, values };
  }

  throw new UnsupportedStatement(sql, 'only SELECT / UPDATE / INSERT are modelled');
}

export function describeOp(op) {
  if (op.kind === 'select') {
    const cols = op.count ? 'COUNT(*)' : op.columns === '*' ? '*' : op.columns.join(', ');
    const where = op.where ? ` WHERE ${op.where.column} = ${JSON.stringify(op.where.value)}` : '';
    return `SELECT ${cols} FROM ${op.table}${where}`;
  }
  if (op.kind === 'update') {
    const a = op.assign;
    const rhs =
      a.kind === 'relative' ? `${op.column} ${a.delta >= 0 ? '+' : '-'} ${Math.abs(a.delta)}`
        : a.kind === 'ref' ? `@${a.ref}${a.delta ? ` ${a.delta > 0 ? '+' : '-'} ${Math.abs(a.delta)}` : ''}`
          : String(a.value);
    return `UPDATE ${op.table} SET ${op.column} = ${rhs} WHERE ${op.where.column} = ${JSON.stringify(op.where.value)}`;
  }
  return `INSERT INTO ${op.table} (${op.columns.join(', ')}) VALUES (${op.values.map((v) => JSON.stringify(v)).join(', ')})`;
}
