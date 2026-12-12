const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createSimulator } = require('../src/printing/simulator');

const id = 'sim:1';
const bytes = Buffer.from('^XA^FDPrueba ñ^FS^XZ');
const evidence = {
	simulated: true,
	byteCount: bytes.length,
	sha256: createHash('sha256').update(bytes).digest('hex'),
};

function promised(value) {
	assert.ok(value instanceof Promise);
	return value;
}

test('contrato asíncrono: observaciones independientes y aceptación simulada', async () => {
	const printer = createSimulator();
	const devices = await promised(printer.discover());
	const { observedAt } = devices[0];
	assert.equal(new Date(observedAt).toISOString(), observedAt);
	assert.deepEqual(devices, [{
		nativeId: id, serial: 'SIM-001', model: 'ZT411 simulada',
		capabilities: ['simulation'], status: 'ready', observedAt,
	}]);
	devices[0].status = 'offline';
	assert.equal(await promised(printer.getStatus(id)), 'ready');
	assert.deepEqual(await promised(printer.sendRaw(id, bytes)), {
		outcome: 'accepted', error: null, evidence,
	});
	await promised(printer.close());
});

const offline = {
	outcome: 'definitelyNotSent', evidence,
	error: { code: 'PRINTER_OFFLINE', message: 'Impresora no disponible.' },
};

test('desconexión USB actualiza inventario y estado; otro ID no redirige', async () => {
	const printer = createSimulator();
	assert.equal(await printer.getStatus('otra'), 'unknown');
	assert.deepEqual(await printer.sendRaw('otra', bytes), offline);
	printer.setConnected(false);
	assert.deepEqual(await printer.discover(), []);
	assert.equal(await printer.getStatus(id), 'offline');
	assert.deepEqual(await printer.sendRaw(id, bytes), offline);
	printer.setConnected(true);
	const [device] = await printer.discover();
	assert.equal(device.serial, 'SIM-001');
	assert.equal(await printer.getStatus(device.nativeId), 'ready');
});

const failures = [
	['preSend', 'definitelyNotSent', 'TRANSPORT_PRE_SEND', 'Fallo antes del envío.'],
	['timeout', 'unknown', 'TRANSPORT_UNKNOWN', 'Tiempo de espera agotado durante el envío.'],
	['partial', 'unknown', 'PARTIAL_SEND', 'Envío parcial.'],
	['ackLost', 'unknown', 'ACK_LOST', 'Confirmación perdida.'],
];

for (const [fault, outcome, code, message] of failures) {
	test(`${fault}: ${outcome} sin payload ni reintento`, async () => {
		const printer = createSimulator({ faults: [fault, 'preSend'] });
		assert.deepEqual(await printer.sendRaw(id, bytes), {
			outcome, error: { code, message }, evidence,
		});
		assert.equal((await printer.sendRaw(id, bytes)).error.code, 'TRANSPORT_PRE_SEND');
		assert.equal((await printer.sendRaw(id, bytes)).outcome, 'accepted');
	});
}

test('sin papel: bloqueo previo, no consume el fallo de transporte', async () => {
	const printer = createSimulator({ faults: ['timeout'] });
	printer.setMediaReady(false);
	assert.equal(await printer.getStatus(id), 'error');
	assert.equal((await printer.discover())[0].status, 'error');
	assert.deepEqual(await printer.sendRaw(id, bytes), {
		outcome: 'definitelyNotSent', evidence,
		error: { code: 'MEDIA_NOT_READY', message: 'Papel no disponible.' },
	});
	printer.setMediaReady(true);
	assert.equal((await printer.sendRaw(id, bytes)).outcome, 'unknown');
});

test('no acepta fallos desconocidos ni texto en lugar de bytes', async () => {
	assert.throws(() => createSimulator({ faults: ['typo'] }), TypeError);
	await assert.rejects(createSimulator().sendRaw(id, bytes.toString()), {
		name: 'TypeError', message: 'Se requieren bytes no vacíos.',
	});
});

test('cierre idempotente: rechaza operaciones posteriores', async () => {
	const printer = createSimulator();
	await printer.close();
	await printer.close();
	const closed = { code: 'ADAPTER_CLOSED', message: 'Adaptador cerrado.' };
	await assert.rejects(printer.discover(), closed);
	await assert.rejects(printer.getStatus(id), closed);
	await assert.rejects(printer.sendRaw(id, bytes), closed);
});
