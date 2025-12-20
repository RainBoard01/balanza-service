/**
 * Logger - Sistema de logging simple para el servicio
 */

const fs = require('fs');
const path = require('path');

class Logger {
  constructor(config = {}) {
    this.enabled = config.enabled !== false;
    this.logFile = config.file || null;
    this.level = config.level || 'info';
    
    this.levels = {
      'debug': 0,
      'info': 1,
      'warn': 2,
      'error': 3
    };

    // Crear directorio de logs si es necesario
    if (this.logFile) {
      const logDir = path.dirname(this.logFile);
      if (!fs.existsSync(logDir)) {
        try {
          fs.mkdirSync(logDir, { recursive: true });
        } catch (e) {
          console.warn(`No se pudo crear directorio de logs: ${e.message}`);
          this.logFile = null;
        }
      }
    }
  }

  _shouldLog(level) {
    return this.enabled && this.levels[level] >= this.levels[this.level];
  }

  _formatMessage(level, message, ...args) {
    const timestamp = new Date().toISOString();
    const formattedArgs = args.length > 0 ? ' ' + args.map(a => 
      typeof a === 'object' ? JSON.stringify(a) : a
    ).join(' ') : '';
    
    return `[${timestamp}] [${level.toUpperCase()}] ${message}${formattedArgs}`;
  }

  _log(level, message, ...args) {
    if (!this._shouldLog(level)) return;

    const formattedMessage = this._formatMessage(level, message, ...args);
    
    // Escribir a consola
    switch (level) {
      case 'error':
        console.error(formattedMessage);
        break;
      case 'warn':
        console.warn(formattedMessage);
        break;
      case 'debug':
        console.debug(formattedMessage);
        break;
      default:
        console.log(formattedMessage);
    }

    // Escribir a archivo si está configurado
    if (this.logFile) {
      try {
        fs.appendFileSync(this.logFile, formattedMessage + '\n');
      } catch (e) {
        console.warn(`No se pudo escribir al archivo de log: ${e.message}`);
      }
    }
  }

  debug(message, ...args) {
    this._log('debug', message, ...args);
  }

  info(message, ...args) {
    this._log('info', message, ...args);
  }

  warn(message, ...args) {
    this._log('warn', message, ...args);
  }

  error(message, ...args) {
    this._log('error', message, ...args);
  }
}

module.exports = Logger;

