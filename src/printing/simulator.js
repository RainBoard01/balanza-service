const { createHash } = require('node:crypto');

/**
 * @typedef {Object} PrinterAdapter
 * @property {() => Promise<Array<{nativeId: string, serial: string, model: string,
 *   status: string, capabilities: string[], observedAt: string}>>} discover
 * @property {(nativeId: string) => Promise<string>} getStatus
 * @property {(nativeId: string, bytes: Uint8Array, options?: {signal?: AbortSignal}) => Promise<{
 *   outcome: 'accepted'|'definitelyNotSent'|'unknown',
 *   error: {code: string, message: string}|null,
 *   evidence: {simulated: boolean, byteCount: number, sha256: string}
 * }>} sendRaw
 * @property {() => Promise<void>} close
 *
 * sendRaw timeout (T8a): the agent aborts `signal` after 10 s and stops waiting
 * 1 s later (reported `uncertain`). On abort an adapter answers
 * `definitelyNotSent` only if no byte left; once any may have, `unknown`.
 */

const simulators = new WeakSet();
const nativeId = 'sim:1';
const transportErrors = new Map([
	['preSend', { code: 'TRANSPORT_PRE_SEND', message: 'Fallo antes del envío.' }],
	['timeout', { code: 'TRANSPORT_UNKNOWN', message: 'Tiempo de espera agotado durante el envío.' }],
	['partial', { code: 'PARTIAL_SEND', message: 'Envío parcial.' }],
	['ackLost', { code: 'ACK_LOST', message: 'Confirmación perdida.' }],
]);
// A transport that never answers: `hang` after bytes left, `hangPreSend` before
// any did (both answer the abort), `stuck` ignores the abort.
const hanging = new Set(['hang', 'hangPreSend', 'stuck']);

/**
 * @returns {PrinterAdapter & {
 *   setConnected: (value: boolean) => void, setMediaReady: (value: boolean) => void
 * }}
 */
function createSimulator({ faults = [], devices } = {}) {
	// Discovery fixtures are data, never a user-supplied implementation.
	const snapshot = structuredClone(devices);
	const pending = [...faults];
	if (pending.some(fault => !transportErrors.has(fault) && !hanging.has(fault))) {
		throw new TypeError('Fallo de simulación desconocido.');
	}

	let sends = 0;
	let connected = true;
	let mediaReady = true;
	let closed = false;

	function checkOpen() {
		if (closed) {
			throw Object.assign(new Error('Adaptador cerrado.'), { code: 'ADAPTER_CLOSED' });
		}
	}

	function status(id) {
		if (snapshot !== undefined) {
			if (!Array.isArray(snapshot) || typeof id !== 'string' || !/^sim:\d+$/.test(id)) return 'unknown';
			const matches = snapshot.filter(device => device?.nativeId === id);
			if (matches.length !== 1) return 'unknown';
			if (matches[0].status !== 'ready') return matches[0].status === 'offline' ? 'offline' : 'unknown';
		} else if (id !== nativeId) return 'unknown';
		if (!connected) return 'offline';
		return mediaReady ? 'ready' : 'error';
	}

	const adapter = {
		sendCount: () => sends,
		setConnected(value) {
			checkOpen();
			connected = value;
		},

		setMediaReady(value) {
			checkOpen();
			mediaReady = value;
		},

		async discover() {
			checkOpen();
			if (!connected) return [];
			if (snapshot !== undefined) return structuredClone(snapshot);
			return [{
				nativeId,
				serial: 'SIM-001',
				model: 'ZT411 simulada',
				status: status(nativeId),
				capabilities: ['simulation'],
				observedAt: new Date().toISOString(),
			}];
		},

		async getStatus(id) {
			checkOpen();
			return status(id);
		},

		async sendRaw(id, bytes, { signal } = {}) {
			checkOpen();
			if (!(bytes instanceof Uint8Array) || !bytes.byteLength) {
				throw new TypeError('Se requieren bytes no vacíos.');
			}
			sends++;
			const evidence = {
				simulated: true,
				byteCount: bytes.byteLength,
				sha256: createHash('sha256').update(bytes).digest('hex'),
			};
			const state = status(id);
			if (state !== 'ready') {
				const error = state === 'error'
					? { code: 'MEDIA_NOT_READY', message: 'Papel no disponible.' }
					: { code: 'PRINTER_OFFLINE', message: 'Impresora no disponible.' };
				return { outcome: 'definitelyNotSent', error, evidence };
			}

			const fault = pending.shift();
			if (!fault) return { outcome: 'accepted', error: null, evidence };
			if (hanging.has(fault)) {
				return new Promise(resolve => {
					if (fault === 'stuck') return;
					const answer = () => resolve(fault === 'hang'
						? { outcome: 'unknown', error: { ...transportErrors.get('timeout') }, evidence }
						: { outcome: 'definitelyNotSent', error: { ...transportErrors.get('preSend') }, evidence });
					if (signal?.aborted) answer();
					else signal?.addEventListener('abort', answer, { once: true });
				});
			}
			// Solo un fallo anterior al transporte prueba que no se enviaron bytes.
			return {
				outcome: fault === 'preSend' ? 'definitelyNotSent' : 'unknown',
				error: { ...transportErrors.get(fault) },
				evidence,
			};
		},

		async close() {
			closed = true;
		},
	};
	simulators.add(adapter);
	return Object.freeze(adapter);
}

module.exports = { createSimulator, isSimulator: adapter => simulators.has(adapter) };
