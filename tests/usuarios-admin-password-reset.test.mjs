import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import express from 'express';
import nodemailer from 'nodemailer';
import pg from 'pg';
import pool from '../config/db-connection.js';

const actorId = 1;
const permission = 'USUARIOS_PASSWORD_RESETEAR';

const queries = [
  ['permission', /FROM roles_usuarios ru\b/],
  ['capabilities', /FROM information_schema\.columns\b/],
  ['lock', /FOR UPDATE\b/],
  ['email', /\bAS correo\b/],
  ['user', /FROM usuarios u\b/],
  ['hash', /\bAS hash\b/],
  ['password', /^\s*UPDATE usuarios\b/],
  ['sessions', /^\s*UPDATE sesiones_activas\b/],
  ['log-insert', /^\s*INSERT INTO log_correos_enviados\b/],
  ['log-update', /^\s*UPDATE log_correos_enviados\b/],
];

const createDatabase = ({ max = 5, missingUser = false, failSessions = false, failRollback = false, failSmtp = false }) => {
  const transactions = [];
  const byUser = new Map();
  let openTransactions = 0;
  let peakTransactions = 0;
  let capabilityReads = 0;
  let capabilitiesDuringTransaction = 0;
  let firstWave;

  class FixtureClient extends EventEmitter {
    _queryable = true;
    _ending = false;
    transaction = null;

    connect(callback) { queueMicrotask(() => callback()); }

    end(callback) {
      this._ending = true;
      queueMicrotask(() => {
        this.emit('end');
        callback?.();
      });
    }

    query(sql, parameters, callback) {
      const result = this.execute(sql, parameters);
      if (callback) {
        result.then((value) => callback(null, value), callback);
        return;
      }
      return result;
    }

    async execute(sql, parameters) {
      const operation = queries.find(([, pattern]) => pattern.test(sql))?.[0] ?? sql;
      const tx = this.transaction;
      switch (operation) {
        case 'permission':
          return { rows: [{ permisos: parameters[0] === actorId ? [permission] : [], roles: [] }] };
        case 'capabilities':
          capabilityReads++;
          if (openTransactions) capabilitiesDuringTransaction++;
          return { rows: [{ column_name: 'must_change_password' }] };
        case 'BEGIN':
          this.transaction = { events: ['BEGIN'], rollbackError: null, released: 0 };
          transactions.push(this.transaction);
          peakTransactions = Math.max(peakTransactions, ++openTransactions);
          return { rows: [] };
        case 'lock': {
          const id = parameters[0];
          tx.events.push('lock');
          byUser.set(id, tx);
          if (firstWave?.remaining > 0 && --firstWave.remaining === 0) firstWave.resolve();
          if (firstWave) await firstWave.promise;
          return { rows: missingUser ? [] : [{ id_usuario: id }] };
        }
        case 'user':
          tx.events.push('user');
          return { rows: [{ id_usuario: parameters[0], nombre_usuario: 'fixture' }] };
        case 'hash':
          tx.events.push('hash');
          return { rows: [{ hash: 'fixture-hash' }] };
        case 'password':
          tx.events.push('password');
          assert.match(sql, /must_change_password = TRUE/);
          assert.equal(parameters[0], 'fixture-hash');
          return { rowCount: 1 };
        case 'sessions':
          tx.events.push('sessions');
          assert.equal(byUser.get(parameters[0]), tx);
          assert.equal(parameters[1], 'password_reset');
          if (failSessions) throw new Error('fallo sintético de sesiones');
          return { rowCount: 2 };
        case 'COMMIT':
        case 'ROLLBACK':
          tx.events.push(operation);
          if (operation === 'ROLLBACK' && failRollback) throw new Error('rollback sintético fallido');
          return { rows: [] };
        case 'email':
          byUser.get(parameters[0]).events.push('email');
          return { rows: [{ correo: 'fixture-' + parameters[0] + '@example.invalid' }] };
        case 'log-insert':
          return { rows: [{ id_log: 1 }] };
        case 'log-update':
          return { rowCount: 1 };
        default:
          assert.fail('Consulta inesperada en el reset administrativo');
      }
    }
  }

  const driver = new pg.Pool({ Client: FixtureClient, max, connectionTimeoutMillis: 750, idleTimeoutMillis: 0 });
  driver.on('release', (error, client) => {
    const tx = client.transaction;
    if (!tx) return;
    tx.events.push('release');
    tx.released++;
    tx.rollbackError = error?.message ?? null;
    client.transaction = null;
    openTransactions--;
  });

  return {
    driver,
    transactions,
    startWave(count) {
      firstWave = { ...Promise.withResolvers(), remaining: Math.min(max, count) };
      peakTransactions = 0;
    },
    metrics: () => ({ peakTransactions, capabilityReads, capabilitiesDuringTransaction, openTransactions }),
    async sendMail({ to }) {
      const id = Number(to.match(/^fixture-(\d+)@example\.invalid$/)?.[1]);
      byUser.get(id).events.push('smtp');
      if (failSmtp) throw new Error('fallo sintético de SMTP');
      return { messageId: 'fixture' };
    },
    assertDrained() {
      assert.equal(openTransactions, 0);
      assert.equal(driver.waitingCount, 0);
      assert.equal(driver.idleCount, driver.totalCount);
      assert.ok(transactions.every((tx) => tx.released === 1));
    },
  };
};

const committedFlow = ['BEGIN', 'lock', 'user', 'hash', 'password', 'sessions', 'COMMIT', 'release', 'email', 'smtp'];
const rolledBackFlow = ['BEGIN', 'lock', 'user', 'hash', 'password', 'sessions', 'ROLLBACK', 'release'];

test('reset administrativo con Express, pg-pool y PostgreSQL y SMTP simulados', { timeout: 30_000 }, async (t) => {
  let database;
  let router;
  let scenario = 0;
  const fixtureEnv = {
    NODE_ENV: 'test',
    JWT_SECRET: 'fake-reset-fixture-secret',
    SMTP_FROM: 'fixture@example.invalid',
    SUPABASE_URL: 'http://127.0.0.1:1',
    SUPABASE_SERVICE_KEY: 'fake-reset-fixture-key',
  };
  const envBefore = Object.fromEntries(Object.keys(fixtureEnv).map((key) => [key, process.env[key]]));
  Object.assign(process.env, fixtureEnv);
  t.after(() => {
    for (const [key, value] of Object.entries(envBefore)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  t.mock.method(pool, 'connect', (...args) => database.driver.connect(...args));
  t.mock.method(pool, 'query', (...args) => database.driver.query(...args));
  t.mock.method(nodemailer, 'createTransport', () => ({ sendMail: (message) => database.sendMail(message) }));

  const app = express();
  app.use((req, res, next) => {
    req.user = { id_usuario: Number(req.get('x-fixture-actor')) };
    return router(req, res, next);
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;

  const setup = async (subtest, options = {}) => {
    const fixture = createDatabase(options);
    database = fixture;
    subtest.after(() => fixture.driver.end());
    // A fresh router gives each scenario its own capabilities cache.
    ({ default: router } = await import('../routers/usuarios.js?admin-reset=' + ++scenario));
    return fixture;
  };

  const reset = async (target, actor = actorId) => {
    const res = await fetch(origin + '/usuarios/v2/reset-password/' + target, {
      method: 'POST',
      headers: { 'x-fixture-actor': String(actor) }
    });
    return { status: res.status, cache: res.headers.get('cache-control'), body: await res.json() };
  };

  for (const [max, requests] of [[1, 1], [5, 1], [5, 4], [5, 5], [5, 10]]) {
    for (const warm of [false, true]) {
      await t.test('pool ' + max + ', ' + requests + ' reset(s), caché ' + (warm ? 'caliente' : 'fría'), async (subtest) => {
        const fixture = await setup(subtest, { max });
        if (warm) assert.equal((await reset(99)).status, 200);
        const readsBefore = fixture.metrics().capabilityReads;
        const transactionsBefore = fixture.transactions.length;
        fixture.startWave(requests);
        const results = await Promise.all(Array.from({ length: requests }, (_, i) => reset(100 + i)));

        assert.deepEqual(results.map(({ status, cache, body }) => ({
          status, cache, sessions: body.sesiones_cerradas,
          sent: body.email_notification?.sent, fallback: Object.hasOwn(body, 'temp_password')
        })), Array.from({ length: requests }, () => ({
          status: 200, cache: 'no-store', sessions: 2, sent: true, fallback: false
        })));
        assert.equal(fixture.metrics().capabilityReads - readsBefore, warm ? 0 : 2);
        assert.equal(fixture.metrics().capabilitiesDuringTransaction, 0);
        assert.equal(fixture.metrics().peakTransactions, Math.min(max, requests));
        assert.deepEqual(fixture.transactions.slice(transactionsBefore).map((tx) => tx.events),
          Array.from({ length: requests }, () => committedFlow));
        fixture.assertDrained();
      });
    }
  }

  await t.test('el fallo al cerrar sesiones revierte el cambio de contraseña', async (subtest) => {
    const fixture = await setup(subtest, { max: 1, failSessions: true });
    assert.equal((await reset(100)).status, 500);
    assert.deepEqual(fixture.transactions.map((tx) => tx.events), [rolledBackFlow]);
    fixture.assertDrained();
  });

  await t.test('un rollback fallido descarta la conexión sin devolverla al pool', async (subtest) => {
    const fixture = await setup(subtest, { max: 1, failSessions: true, failRollback: true });
    assert.equal((await reset(100)).status, 500);
    assert.deepEqual(fixture.transactions.map((tx) => tx.events), [rolledBackFlow]);
    assert.equal(fixture.transactions[0].rollbackError, 'rollback sintético fallido');
    assert.equal(fixture.driver.totalCount, 0);
    fixture.assertDrained();
  });

  await t.test('el fallo SMTP conserva el commit y devuelve el respaldo no-store', async (subtest) => {
    const fixture = await setup(subtest, { max: 1, failSmtp: true });
    const { status, cache, body } = await reset(100);
    assert.equal(status, 200);
    assert.equal(cache, 'no-store');
    assert.equal(body.sesiones_cerradas, 2);
    assert.equal(body.email_notification.reason, 'SMTP_SEND_FAILED');
    assert.ok(typeof body.temp_password === 'string' && body.temp_password.length > 0);
    assert.deepEqual(fixture.transactions.map((tx) => tx.events), [committedFlow]);
    fixture.assertDrained();
  });

  await t.test('permiso, bloqueo del autorreset y liberación al devolver 404', async (subtest) => {
    const fixture = await setup(subtest, { max: 1, missingUser: true });
    assert.equal((await reset(100, 2)).status, 403);
    const self = await reset(actorId);
    assert.equal(self.status, 400);
    assert.equal(self.body.code, 'SELF_PASSWORD_RESET_NOT_ALLOWED');
    assert.equal(fixture.metrics().capabilityReads, 0);
    assert.deepEqual(fixture.transactions, []);

    assert.equal((await reset(100)).status, 404);
    assert.deepEqual(fixture.transactions.map((tx) => tx.events), [['BEGIN', 'lock', 'ROLLBACK', 'release']]);
    fixture.assertDrained();
  });
});
