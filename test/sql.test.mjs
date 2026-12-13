import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStatement, UnsupportedStatement, describeOp } from '../src/sql.mjs';

test('SELECT 单列 + id 谓词', () => {
  const op = parseStatement('SELECT balance FROM accounts WHERE id = 1');
  assert.equal(op.kind, 'select');
  assert.equal(op.table, 'accounts');
  assert.deepEqual(op.columns, ['balance']);
  assert.deepEqual(op.where, { column: 'id', value: 1 });
  assert.equal(op.count, false);
});

test('SELECT 星号与无谓词', () => {
  const op = parseStatement('select * from t');
  assert.equal(op.columns, '*');
  assert.equal(op.where, null);
});

test('SELECT COUNT(*) 与字符串谓词', () => {
  const op = parseStatement("SELECT COUNT(*) FROM orders WHERE status = 'open'");
  assert.equal(op.count, true);
  assert.deepEqual(op.where, { column: 'status', value: 'open' });
});

test('SELECT 多列', () => {
  const op = parseStatement('SELECT id, status FROM orders WHERE id = 3');
  assert.deepEqual(op.columns, ['id', 'status']);
});

test('UPDATE 相对赋值', () => {
  const op = parseStatement('UPDATE accounts SET balance = balance - 100 WHERE id = 1');
  assert.equal(op.kind, 'update');
  assert.deepEqual(op.assign, { kind: 'relative', delta: -100 });
});

test('UPDATE 绑定赋值（正负号都认）', () => {
  const a = parseStatement('UPDATE accounts SET balance = @b1 - 100 WHERE id = 1');
  assert.deepEqual(a.assign, { kind: 'ref', ref: 'b1', delta: -100 });
  const b = parseStatement('UPDATE accounts SET balance = @b1+7 WHERE id = 1');
  assert.deepEqual(b.assign, { kind: 'ref', ref: 'b1', delta: 7 });
  const c = parseStatement('UPDATE accounts SET balance = @b1 WHERE id = 1');
  assert.deepEqual(c.assign, { kind: 'ref', ref: 'b1', delta: 0 });
});

test('UPDATE 字面量赋值', () => {
  const op = parseStatement('UPDATE doctors SET on_call = 0 WHERE id = 1');
  assert.deepEqual(op.assign, { kind: 'literal', value: 0 });
});

test('INSERT 解析', () => {
  const op = parseStatement("INSERT INTO orders (id, customer, status) VALUES (2, 7, 'open')");
  assert.equal(op.kind, 'insert');
  assert.deepEqual(op.columns, ['id', 'customer', 'status']);
  assert.deepEqual(op.values, [2, 7, 'open']);
});

test('不支持：JOIN', () => {
  assert.throws(() => parseStatement('SELECT a FROM t JOIN u ON t.id = u.id'), UnsupportedStatement);
});

test('不支持：DELETE', () => {
  assert.throws(() => parseStatement('DELETE FROM t WHERE id = 1'), UnsupportedStatement);
});

test('不支持：OR 谓词', () => {
  assert.throws(() => parseStatement('SELECT a FROM t WHERE id = 1 OR id = 2'), UnsupportedStatement);
});

test('不支持：空语句', () => {
  assert.throws(() => parseStatement('   '), UnsupportedStatement);
});

test('不支持：SET 两个列', () => {
  assert.throws(() => parseStatement('UPDATE t SET a = 1, b = 2 WHERE id = 1'), UnsupportedStatement);
});

test('describeOp 还原可读语句', () => {
  assert.equal(describeOp(parseStatement('SELECT COUNT(*) FROM t WHERE id = 1')), 'SELECT COUNT(*) FROM t WHERE id = 1');
  assert.equal(
    describeOp(parseStatement('UPDATE t SET a = @x - 3 WHERE id = 2')),
    'UPDATE t SET a = @x - 3 WHERE id = 2',
  );
});
