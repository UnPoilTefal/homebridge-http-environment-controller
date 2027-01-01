// Essais des accessoires avec le vrai HAP et un faux serveur HTTP local.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import * as hap from '@homebridge/hap-nodejs';
import plugin from '../dist/index.js';

const { Characteristic, Service } = hap;
const REFRESH_S = 0.05;

const accessories = {};
plugin({ hap, registerAccessory: (_plugin, name, ctor) => (accessories[name] = ctor) });

const timers = [];
const ticks = [];
const realSetInterval = globalThis.setInterval;
let server;
let base;
const routes = new Map();

before(async () => {
  globalThis.setInterval = (...args) => {
    const timer = realSetInterval(...args);
    timers.push(timer);
    ticks.push(args[0]);
    return timer;
  };
  server = createServer((req, res) => {
    const route = routes.get(req.url);
    route.hits++;
    const head = () => res.writeHead(route.status, { 'Content-Type': 'application/json' });
    const payload = JSON.stringify(route.body);
    if (route.stall) {
      // Réponse commencée, jamais terminée
      route.open++;
      res.on('close', () => route.open--);
      head();
      res.write(payload.slice(0, 5));
    } else if (route.delay) {
      // Réponse lente mais complète : en-têtes à mi-délai, corps à la fin
      setTimeout(() => {
        head();
        res.flushHeaders();
      }, route.delay / 2);
      setTimeout(() => res.end(payload), route.delay);
    } else {
      head();
      res.end(payload);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  timers.forEach(clearInterval);
  globalThis.setInterval = realSetInterval;
  server.closeAllConnections();
  server.close();
});

// Attend que plusieurs relevés aient été demandés, donc qu'au moins un soit appliqué.
async function polled(route) {
  const target = route.hits + 4;
  while (route.hits < target) {
    await sleep(10);
  }
  await sleep(20);
}

async function start(type, body, status = 200, config = {}) {
  const path = `/${routes.size}`;
  const route = { body, status, hits: 0 };
  routes.set(path, route);
  const logs = [];
  const log = (message) => logs.push(message);
  log.info = log.warn = log.error = log;
  const services = new accessories[type](log, { name: 'Essai', url: base + path, refresh: REFRESH_S, ...config }).getServices();
  await polled(route);
  return { route, services, logs };
}

// Valeur lue par HomeKit, ou 'erreur' si la lecture est refusée.
async function read(service, characteristic) {
  try {
    return await service.getCharacteristic(characteristic).handleGetRequest();
  } catch {
    return 'erreur';
  }
}

async function sensor(body, status) {
  const accessory = await start('HttpTemperatureHumiditySensor', body, status);
  const temperature = accessory.services.find((s) => s.UUID === Service.TemperatureSensor.UUID);
  const humidity = accessory.services.find((s) => s.UUID === Service.HumiditySensor.UUID);
  const published = [];
  for (const [service, characteristic] of [
    [temperature, Characteristic.CurrentTemperature],
    [humidity, Characteristic.CurrentRelativeHumidity],
  ]) {
    service.getCharacteristic(characteristic).on('change', (change) => published.push(change.newValue));
  }
  return {
    ...accessory,
    published,
    async set(next, nextStatus = 200) {
      accessory.route.body = next;
      accessory.route.status = nextStatus;
      await polled(accessory.route);
    },
    // Valeurs en cache, telles que poussées vers HomeKit par le rafraîchissement.
    // À vérifier avant read() : une lecture remplit ce même cache.
    pushed: () => ({
      temperature: temperature.getCharacteristic(Characteristic.CurrentTemperature).value,
      humidity: humidity.getCharacteristic(Characteristic.CurrentRelativeHumidity).value,
      temperatureActive: temperature.getCharacteristic(Characteristic.StatusActive).value,
      humidityActive: humidity.getCharacteristic(Characteristic.StatusActive).value,
    }),
    read: async () => ({
      temperature: await read(temperature, Characteristic.CurrentTemperature),
      humidity: await read(humidity, Characteristic.CurrentRelativeHumidity),
      temperatureActive: await read(temperature, Characteristic.StatusActive),
      humidityActive: await read(humidity, Characteristic.StatusActive),
    }),
  };
}

const OK = { temperature: 24.5, humidity: 45 };
const NOMINAL = { temperature: 24.5, humidity: 45, temperatureActive: true, humidityActive: true };
const INACTIVE = { temperature: 24.5, humidity: 45, temperatureActive: false, humidityActive: false };

for (const [label, body] of [['faults absent', OK], ['faults vide', { ...OK, faults: [] }]]) {
  test(`nominal, ${label} : valeurs publiées, services actifs`, async () => {
    const s = await sensor(body);
    assert.deepEqual(s.pushed(), NOMINAL);
    assert.deepEqual(await s.read(), NOMINAL);
    await s.set({ ...body, temperature: -3, humidity: 80 });
    assert.deepEqual(s.pushed(), { ...NOMINAL, temperature: -3, humidity: 80 });
  });
}

for (const [label, body, status] of [
  ['temperature null', { temperature: null, humidity: 50 }],
  ['temperature absente', { humidity: 50 }],
  ['temperature chaîne', { temperature: '30', humidity: 50 }],
  ['faults non vide avec valeurs numériques', { temperature: 30, humidity: 50, faults: ['env_shield'] }],
  ['mode dégradé de la station', { temperature: null, humidity: null, faults: ['env_shield'] }],
  ['code HTTP 500 avec valeurs numériques', { temperature: 30, humidity: 50 }, 500],
  ['code HTTP 404', { error: 'not found' }, 404],
]) {
  test(`panne, ${label} : inactif, dernière valeur gardée, puis rétablissement`, async () => {
    const s = await sensor(OK);
    await s.set(body, status);
    assert.deepEqual(s.pushed(), INACTIVE);
    assert.deepEqual(await s.read(), INACTIVE);
    assert.deepEqual(s.published.filter((value) => value !== 24.5 && value !== 45), []);

    await s.set({ temperature: 22, humidity: 40, faults: [] });
    const recovered = { temperature: 22, humidity: 40, temperatureActive: true, humidityActive: true };
    assert.deepEqual(s.pushed(), recovered);
    assert.deepEqual(await s.read(), recovered);
  });
}

test('humidity seule invalide : température active et à jour, humidité inactive', async () => {
  const s = await sensor(OK);
  await s.set({ temperature: 30, humidity: null });
  const expected = { temperature: 30, humidity: 45, temperatureActive: true, humidityActive: false };
  assert.deepEqual(s.pushed(), expected);
  assert.deepEqual(await s.read(), expected);
});

test('humidity seule invalide : une ligne dans le journal, pas une par relevé', async () => {
  const s = await sensor(OK);
  const lines = () => s.logs.filter((line) => line.includes('humidity=')).length;
  assert.equal(lines(), 0);
  await s.set({ temperature: 30, humidity: null });
  await polled(s.route);
  assert.equal(lines(), 1);

  // Nouvelle panne après un rétablissement : de nouveau signalée
  await s.set(OK);
  await s.set({ temperature: 30 });
  assert.equal(lines(), 2);
});

test('disableHumidity, humidity absente : rien dans le journal', async () => {
  const s = await start('HttpTemperatureHumiditySensor', { temperature: 24.5 }, 200, { disableHumidity: true });
  assert.deepEqual(s.logs.filter((line) => line.includes('humidity=')), []);
});

test('panne dès le premier relevé : erreur à la lecture, aucune valeur publiée, puis rétablissement', async () => {
  const s = await sensor({ temperature: null, humidity: null, faults: ['env_shield'] });
  assert.deepEqual(await s.read(), {
    temperature: 'erreur', humidity: 'erreur', temperatureActive: false, humidityActive: false,
  });
  await polled(s.route);
  assert.deepEqual(s.published, []);

  await s.set(OK);
  assert.deepEqual(s.pushed(), NOMINAL);
  assert.deepEqual(await s.read(), NOMINAL);
});

test('ventilateur : failsafe écrit une fois dans le journal, mode inchangé', async () => {
  const fan = await start('HttpFanController', { mode: 'auto', speed_pct: 100, failsafe: true });
  const warnings = () => fan.logs.filter((line) => line.includes('failsafe')).length;
  assert.equal(warnings(), 1);
  const service = fan.services.find((s) => s.UUID === Service.Fanv2.UUID);
  assert.equal(await read(service, Characteristic.TargetFanState), Characteristic.TargetFanState.AUTO);
  assert.equal(await read(service, Characteristic.Active), Characteristic.Active.ACTIVE);
});

// ---------------------------------------------------------------------------
// Réponses lentes ou jamais terminées (délai réel de 5 s)
// ---------------------------------------------------------------------------

const PAST_TIMEOUT_MS = 5500;

// Accessoire dont les relevés périodiques sont déclenchés à la main : un seul appel à la fois.
async function manual(type, body) {
  const path = `/${routes.size}`;
  const route = { body, status: 200, hits: 0, open: 0 };
  routes.set(path, route);
  const log = () => {};
  log.info = log.warn = log.error = log;
  const index = ticks.length;
  const services = new accessories[type](log, { name: 'Essai', url: base + path, refresh: 3600 }).getServices();
  await sleep(200);
  // Déclenche le relevé suivant et lui laisse le temps d'aboutir
  const tick = async (wait = 200) => {
    ticks[index]();
    await sleep(wait);
  };
  await tick();
  return { route, services, tick };
}

async function manualSensor() {
  const accessory = await manual('HttpTemperatureHumiditySensor', OK);
  const temperature = accessory.services.find((s) => s.UUID === Service.TemperatureSensor.UUID);
  const humidity = accessory.services.find((s) => s.UUID === Service.HumiditySensor.UUID);
  const pushed = () => ({
    temperature: temperature.getCharacteristic(Characteristic.CurrentTemperature).value,
    humidity: humidity.getCharacteristic(Characteristic.CurrentRelativeHumidity).value,
    temperatureActive: temperature.getCharacteristic(Characteristic.StatusActive).value,
    humidityActive: humidity.getCharacteristic(Characteristic.StatusActive).value,
  });
  assert.deepEqual(pushed(), NOMINAL);
  return { ...accessory, pushed };
}

for (const status of [200, 500]) {
  test(`corps jamais terminé, code ${status} : inactif après le délai, connexion fermée, puis rétablissement`, async () => {
    const s = await manualSensor();
    Object.assign(s.route, { stall: true, status });
    await s.tick(PAST_TIMEOUT_MS);
    assert.deepEqual(s.pushed(), INACTIVE);
    assert.equal(s.route.open, 0);

    Object.assign(s.route, { stall: false, status: 200, body: { temperature: 22, humidity: 40 } });
    await s.tick();
    assert.deepEqual(s.pushed(), { temperature: 22, humidity: 40, temperatureActive: true, humidityActive: true });
  });
}

test('réponse lente mais complète dans le délai : acceptée', async () => {
  const s = await manualSensor();
  Object.assign(s.route, { delay: 4000, body: { temperature: 22, humidity: 40 } });
  await s.tick(4500);
  assert.deepEqual(s.pushed(), { temperature: 22, humidity: 40, temperatureActive: true, humidityActive: true });
});

test('ventilateur, corps jamais terminé : inactif après le délai, puis rétablissement', async () => {
  const fan = await manual('HttpFanController', { mode: 'auto', speed_pct: 40 });
  const service = fan.services.find((s) => s.UUID === Service.Fanv2.UUID);
  const active = () => service.getCharacteristic(Characteristic.Active).value;
  assert.equal(active(), Characteristic.Active.ACTIVE);

  fan.route.stall = true;
  await fan.tick(PAST_TIMEOUT_MS);
  assert.equal(active(), Characteristic.Active.INACTIVE);
  assert.equal(fan.route.open, 0);

  fan.route.stall = false;
  await fan.tick();
  assert.equal(active(), Characteristic.Active.ACTIVE);
});

test('ventilateur, commande dont la réponse ne se termine pas : rend la main après le délai', async () => {
  const fan = await manual('HttpFanController', { mode: 'auto', speed_pct: 40 });
  const service = fan.services.find((s) => s.UUID === Service.Fanv2.UUID);
  fan.route.stall = true;
  let done = false;
  service.getCharacteristic(Characteristic.RotationSpeed).handleSetRequest(70).then(() => (done = true), () => (done = true));
  await sleep(PAST_TIMEOUT_MS);
  assert.equal(done, true);
  assert.equal(fan.route.open, 0);
});
