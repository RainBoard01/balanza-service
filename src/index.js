/**
 * Balanza Service - Servicio de Windows para lectura de balanza
 * Lee el puerto serial y expone los datos vía WebSocket (principal) y HTTP (diagnóstico)
 */

const http = require('http');
const WebSocket = require('ws');
const path = require('path');
const fs = require('fs');

const SerialReader = require('./serial-reader');
const WeightParser = require('./weight-parser');
const Logger = require('./logger');
const { createRunner } = require('./agent/runner');

// Cargar configuración
function loadConfig() {
	const configPaths = [
		path.join(process.cwd(), 'config.json'),
		path.join(__dirname, '..', 'config.json'),
		path.join(
			process.env.PROGRAMDATA || 'C:\\ProgramData',
			'BalanzaService',
			'config.json'
		),
	];

	for (const configPath of configPaths) {
		if (fs.existsSync(configPath)) {
			console.log(`Cargando configuración desde: ${configPath}`);
			return JSON.parse(fs.readFileSync(configPath, 'utf8'));
		}
	}

	console.warn('No se encontró config.json, usando configuración por defecto');
	return {
		serial: {
			port: 'COM1',
			baudRate: 9600,
			dataBits: 8,
			parity: 'none',
			stopBits: 1,
		},
		server: {
			port: 3333,
			host: '127.0.0.1',
		},
		websocket: {
			enabled: true,
			heartbeatInterval: 30000, // 30 segundos
		},
		parser: {
			// Nota: El patrón es opcional, el parser tiene patrones por defecto
			// La unidad siempre se detecta automáticamente del stream (KG, G, LB, OZ, etc.)
		},
		logging: { enabled: true },
	};
}

const config = loadConfig();
const logger = new Logger(config.logging);
const parser = new WeightParser(config.parser);
// T8b: agente de impresión en un hilo aparte, apagado salvo config.agent.enabled === true (docs/agent-config.md).
const agentRunner = createRunner({ config, logger });

// Estado actual del peso
let currentWeight = {
	value: null,
	unit: null, // La unidad se detecta automáticamente del stream
	raw: null,
	stable: false,
	valid: false,
	status: null,
	statusInfo: null,
	type: null,
	typeInfo: null,
	error: null,
	timestamp: null,
};

// Estado de conexión con la balanza
let connectionStatus = {
	connected: false,
	hasData: false,
	port: config.serial.port,
	baudRate: config.serial.baudRate,
	error: null,
	lastUpdate: null,
};

// HTTP Server minimalista (solo para diagnóstico)
const server = http.createServer((req, res) => {
	// CORS headers
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
	res.setHeader('Content-Type', 'application/json');

	if (req.method === 'OPTIONS') {
		res.writeHead(204);
		res.end();
		return;
	}

	const url = req.url.split('?')[0];

	switch (url) {
		case '/':
		case '/health':
			res.writeHead(200);
			res.end(
				JSON.stringify({
					service: 'Balanza Service',
					version: '1.0.0',
					status: connectionStatus.connected ? 'connected' : 'disconnected',
					uptime: process.uptime(),
					websocket: `ws://${config.server.host}:${config.server.port}`,
				})
			);
			break;

		case '/status':
			res.writeHead(200);
			res.end(
				JSON.stringify({
					connection: connectionStatus,
					weight: currentWeight,
				})
			);
			break;

		case '/peso':
		case '/weight':
			res.writeHead(200);
			res.end(JSON.stringify(currentWeight));
			break;

		default:
			res.writeHead(404);
			res.end(JSON.stringify({ error: 'Not found' }));
	}
});

// WebSocket Server (comunicación principal)
const wss = new WebSocket.Server({ server });

// Mapa para tracking de clientes y sus estados
const clients = new Map();

// Heartbeat interval
let heartbeatInterval = null;
let statusHeartbeatInterval = null;

wss.on('connection', (ws, req) => {
	const clientId = `${req.socket.remoteAddress}:${Date.now()}`;
	clients.set(ws, { id: clientId, isAlive: true });

	logger.info(`Cliente WebSocket conectado: ${clientId}`);

	// Enviar estado inicial al conectar
	sendToClient(ws, 'welcome', {
		service: 'Balanza Service',
		version: '1.0.0',
	});

	sendToClient(ws, 'status', connectionStatus);

	if (currentWeight.value !== null) {
		sendToClient(ws, 'weight', currentWeight);
	}

	// Manejar pong del cliente (respuesta a ping)
	ws.on('pong', () => {
		const client = clients.get(ws);
		if (client) {
			client.isAlive = true;
		}
	});

	// Manejar mensajes del cliente
	ws.on('message', rawMessage => {
		try {
			const message = JSON.parse(rawMessage.toString());

			switch (message.type) {
				case 'ping':
					sendToClient(ws, 'pong', { timestamp: Date.now() });
					break;

				case 'get_status':
					sendToClient(ws, 'status', connectionStatus);
					break;

				case 'get_weight':
					sendToClient(ws, 'weight', currentWeight);
					break;

				case 'reconnect':
					logger.info('Solicitud de reconexión desde cliente WebSocket');
					serialReader.reconnect();
					break;

				default:
					logger.debug(`Mensaje desconocido: ${message.type}`);
			}
		} catch (e) {
			logger.debug(`Mensaje no-JSON recibido: ${rawMessage}`);
		}
	});

	ws.on('close', () => {
		logger.info(`Cliente WebSocket desconectado: ${clientId}`);
		clients.delete(ws);
	});

	ws.on('error', err => {
		logger.error(`Error en cliente WebSocket ${clientId}: ${err.message}`);
		clients.delete(ws);
	});
});

// Función para enviar mensaje a un cliente específico
function sendToClient(ws, type, data) {
	if (ws.readyState === WebSocket.OPEN) {
		ws.send(JSON.stringify({ type, data, timestamp: Date.now() }));
	}
}

// Broadcast a todos los clientes WebSocket
function broadcast(type, data) {
	const message = JSON.stringify({ type, data, timestamp: Date.now() });

	wss.clients.forEach(client => {
		if (client.readyState === WebSocket.OPEN) {
			client.send(message);
		}
	});
}

// Heartbeat: ping a todos los clientes cada N segundos
function startHeartbeat() {
	const interval = config.websocket.heartbeatInterval || 30000;

	heartbeatInterval = setInterval(() => {
		wss.clients.forEach(ws => {
			const client = clients.get(ws);

			if (client && !client.isAlive) {
				// Cliente no respondió al ping anterior, cerrar conexión
				logger.info(`Cliente ${client.id} no responde, cerrando conexión`);
				ws.terminate();
				clients.delete(ws);
				return;
			}

			if (client) {
				client.isAlive = false;
			}

			// Enviar ping
			if (ws.readyState === WebSocket.OPEN) {
				ws.ping();
				sendToClient(ws, 'ping', { timestamp: Date.now() });
			}
		});
	}, interval);
}

// Heartbeat de estado: enviar actualización cada 1 segundo
function startStatusHeartbeat() {
	if (statusHeartbeatInterval) {
		clearInterval(statusHeartbeatInterval);
	}

	statusHeartbeatInterval = setInterval(() => {
		// Enviar estado actual a todos los clientes
		broadcast('connection_status', {
			connected: connectionStatus.connected,
			hasData: connectionStatus.hasData !== false,
			port: connectionStatus.port,
			lastUpdate: connectionStatus.lastUpdate,
			error: connectionStatus.error,
		});
	}, 1000); // Cada 1 segundo
}

// Inicializar lector serial
const serialReader = new SerialReader(config.serial, logger);

serialReader.on('data', rawLine => {
	const parsed = parser.parse(rawLine);

	if (parsed) {
		// Actualizar que estamos recibiendo datos (sea peso o evento)
		if (!connectionStatus.hasData) {
			connectionStatus.hasData = true;
			connectionStatus.error = null;
			connectionStatus.lastUpdate = new Date().toISOString();
			broadcast('status', connectionStatus);
		}

		// Manejo de eventos (mensajes no numéricos como 'save', 'print', etc.)
		if (parsed.isEvent) {
			logger.info(`Evento balanza recibido: ${parsed.name} (${parsed.raw})`);
			broadcast('scale_event', parsed);
			return; // No actualizar currentWeight para no borrar el último peso válido
		}

		currentWeight = {
			value: parsed.value,
			unit: parsed.unit,
			raw: rawLine,
			stable: parsed.stable,
			valid: parsed.valid,
			status: parsed.status,
			statusInfo: parsed.statusInfo,
			type: parsed.type,
			typeInfo: parsed.typeInfo,
			error: parsed.error,
			timestamp: new Date().toISOString(),
		};

		logger.debug(
			`[${parsed.status}][${parsed.type}] ${parsed.value} ${parsed.unit} | Stable:${parsed.stable} Valid:${parsed.valid}${parsed.error ? ` Error:${parsed.error}` : ''}`
		);

		// Broadcast peso a todos los clientes WebSocket
		broadcast('weight', currentWeight);
	}
});

serialReader.on('connected', () => {
	connectionStatus = {
		connected: true,
		hasData: true,
		port: config.serial.port,
		baudRate: config.serial.baudRate,
		error: null,
		lastUpdate: new Date().toISOString(),
	};

	logger.info(`Conectado al puerto ${config.serial.port}`);
	broadcast('status', connectionStatus);
});

serialReader.on('disconnected', error => {
	connectionStatus = {
		connected: false,
		hasData: false,
		port: config.serial.port,
		baudRate: config.serial.baudRate,
		error: error?.message || 'Desconectado',
		lastUpdate: new Date().toISOString(),
	};

	logger.error(`Desconectado: ${connectionStatus.error}`);
	broadcast('status', connectionStatus);
});

serialReader.on('error', error => {
	connectionStatus = {
		connected: false,
		hasData: false,
		port: config.serial.port,
		baudRate: config.serial.baudRate,
		error: error.message,
		lastUpdate: new Date().toISOString(),
	};

	logger.error(`Error: ${error.message}`);
	broadcast('error', { message: error.message });
	broadcast('status', connectionStatus);
});

serialReader.on('reconnecting', () => {
	broadcast('reconnecting', {
		port: config.serial.port,
		timestamp: new Date().toISOString(),
	});
});

// Evento cuando no llegan datos (balanza apagada)
serialReader.on('no_data', () => {
	connectionStatus = {
		connected: true,
		hasData: false,
		port: config.serial.port,
		baudRate: config.serial.baudRate,
		error: 'No se reciben datos de la balanza. ¿Está apagada?',
		lastUpdate: new Date().toISOString(),
	};

	logger.warn('No se reciben datos de la balanza (posiblemente apagada)');
	broadcast('status', connectionStatus);
});

// Iniciar servidor
server.listen(config.server.port, config.server.host, () => {
	logger.info(
		`Servidor iniciado en http://${config.server.host}:${config.server.port}`
	);
	logger.info(
		`WebSocket disponible en ws://${config.server.host}:${config.server.port}`
	);

	// Iniciar heartbeat
	startHeartbeat();
	startStatusHeartbeat();

	// Iniciar lectura serial
	serialReader.connect();

	// Agente de impresión (T8b): después de la balanza; un fallo del agente nunca la detiene.
	agentRunner.start();
});

// Manejo de señales para cierre limpio
process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

async function gracefulShutdown() {
	logger.info('Cerrando servicio...');

	// T8b: corte total a los 19,5 s, dentro de la ventana de 20 s de NSSM (AppStopMethod*).
	setTimeout(() => process.exit(1), 19500).unref();
	// El agente drena hasta 15 s (se corta a los 18 s) mientras la balanza sigue; después, el cierre de siempre.
	await agentRunner.stop();

	// Detener heartbeat
	if (heartbeatInterval) {
		clearInterval(heartbeatInterval);
	}
	if (statusHeartbeatInterval) {
		clearInterval(statusHeartbeatInterval);
	}

	// Notificar a clientes
	broadcast('shutdown', { message: 'Servicio cerrándose' });

	// Desconectar serial
	serialReader.disconnect();

	// Cerrar conexiones WebSocket
	wss.clients.forEach(client => {
		client.close(1001, 'Servidor cerrándose');
	});

	// Cerrar servidor HTTP
	server.close(() => {
		logger.info('Servidor cerrado');
		process.exit(0);
	});

	// Forzar cierre después de 5 segundos
	setTimeout(() => {
		process.exit(1);
	}, 5000);
}

module.exports = { server, wss };
