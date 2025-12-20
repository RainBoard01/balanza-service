/**
 * SerialReader - Clase para manejar la conexión y lectura del puerto serial
 */

const { SerialPort } = require('serialport');
const { ReadlineParser } = require('@serialport/parser-readline');
const EventEmitter = require('events');

class SerialReader extends EventEmitter {
	constructor(config, logger) {
		super();
		this.config = config;
		this.logger = logger;
		this.port = null;
		this.parser = null;
		this.reconnectTimer = null;
		this.reconnectInterval = 5000; // 5 segundos
		this.isConnecting = false;
		this.dataTimeout = null;
		this.dataTimeoutInterval = 3000; // 3 segundos sin datos = balanza apagada
		this.lastDataReceived = null;
	}

	async connect() {
		if (this.isConnecting) {
			return;
		}

		this.isConnecting = true;
		this.clearReconnectTimer();

		try {
			// Listar puertos disponibles para debug
			const ports = await SerialPort.list();
			this.logger.debug(
				'Puertos disponibles:',
				ports.map(p => p.path).join(', ')
			);

			// Crear conexión al puerto serial
			this.port = new SerialPort({
				path: this.config.port,
				baudRate: this.config.baudRate,
				dataBits: this.config.dataBits || 8,
				parity: this.config.parity || 'none',
				stopBits: this.config.stopBits || 1,
				autoOpen: false,
			});

			// Parser para leer líneas completas
			this.parser = this.port.pipe(
				new ReadlineParser({
					delimiter: '\r\n',
					includeDelimiter: false,
				})
			);

			// Eventos del puerto
			this.port.on('open', () => {
				this.isConnecting = false;
				this.lastDataReceived = Date.now();
				this.startDataTimeout();
				this.emit('connected');
			});

			this.port.on('close', () => {
				this.isConnecting = false;
				this.emit('disconnected');
				this.scheduleReconnect();
			});

			this.port.on('error', err => {
				this.isConnecting = false;
				this.logger.error(`Error en puerto serial: ${err.message}`);
				this.emit('error', err);
				this.scheduleReconnect();
			});

			// Eventos del parser (datos recibidos)
			this.parser.on('data', line => {
				if (line && line.trim()) {
					this.lastDataReceived = Date.now();
					this.resetDataTimeout();
					this.emit('data', line.trim());
				}
			});

			// Abrir puerto
			this.port.open(err => {
				if (err) {
					this.isConnecting = false;
					this.logger.error(
						`No se pudo abrir el puerto ${this.config.port}: ${err.message}`
					);
					this.emit('error', err);
					this.scheduleReconnect();
				}
			});
		} catch (err) {
			this.isConnecting = false;
			this.logger.error(`Error al conectar: ${err.message}`);
			this.emit('error', err);
			this.scheduleReconnect();
		}
	}

	disconnect() {
		this.clearReconnectTimer();
		this.clearDataTimeout();

		if (this.port && this.port.isOpen) {
			this.port.close(err => {
				if (err) {
					this.logger.error(`Error al cerrar puerto: ${err.message}`);
				}
			});
		}
	}

	reconnect() {
		this.disconnect();
		setTimeout(() => this.connect(), 1000);
	}

	scheduleReconnect() {
		this.clearReconnectTimer();

		this.logger.info(
			`Intentando reconectar en ${this.reconnectInterval / 1000} segundos...`
		);

		// Emitir evento de reconexión
		this.emit('reconnecting');

		this.reconnectTimer = setTimeout(() => {
			this.connect();
		}, this.reconnectInterval);
	}

	clearReconnectTimer() {
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
	}

	/**
	 * Inicia el monitoreo de timeout de datos
	 */
	startDataTimeout() {
		this.clearDataTimeout();

		this.dataTimeout = setInterval(() => {
			const now = Date.now();
			if (
				this.lastDataReceived &&
				now - this.lastDataReceived > this.dataTimeoutInterval
			) {
				// No se han recibido datos en X segundos
				this.emit('no_data');
			}
		}, 1000); // Verificar cada segundo
	}

	/**
	 * Resetea el timeout de datos
	 */
	resetDataTimeout() {
		// Solo resetear si estamos conectados
		if (this.port && this.port.isOpen && !this.dataTimeout) {
			this.startDataTimeout();
		}
	}

	/**
	 * Limpia el timeout de datos
	 */
	clearDataTimeout() {
		if (this.dataTimeout) {
			clearInterval(this.dataTimeout);
			this.dataTimeout = null;
		}
	}

	/**
	 * Lista los puertos seriales disponibles en el sistema
	 */
	static async listPorts() {
		return await SerialPort.list();
	}
}

module.exports = SerialReader;
