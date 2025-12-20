/**
 * Script de prueba para verificar la conexión con la balanza
 * Muestra los datos raw recibidos del puerto serial
 */

const { SerialPort } = require('serialport');
const { ReadlineParser } = require('@serialport/parser-readline');
const fs = require('fs');
const path = require('path');

// Cargar configuración
const configPath = path.join(__dirname, '..', 'config.json');
let config;

try {
  config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
} catch (e) {
  console.error('Error al cargar config.json:', e.message);
  config = {
    serial: {
      port: 'COM1',
      baudRate: 9600
    }
  };
}

console.log('='.repeat(50));
console.log('  Test de Conexión con Balanza');
console.log('='.repeat(50));
console.log('');
console.log(`Puerto: ${config.serial.port}`);
console.log(`Baud Rate: ${config.serial.baudRate}`);
console.log('');
console.log('Esperando datos... (Ctrl+C para salir)');
console.log('-'.repeat(50));

const port = new SerialPort({
  path: config.serial.port,
  baudRate: config.serial.baudRate,
  dataBits: config.serial.dataBits || 8,
  parity: config.serial.parity || 'none',
  stopBits: config.serial.stopBits || 1
});

const parser = port.pipe(new ReadlineParser({ delimiter: '\r\n' }));

port.on('open', () => {
  console.log(`✅ Puerto ${config.serial.port} abierto correctamente`);
  console.log('');
});

port.on('error', (err) => {
  console.error(`❌ Error: ${err.message}`);
  process.exit(1);
});

port.on('close', () => {
  console.log('\nPuerto cerrado');
  process.exit(0);
});

// Mostrar datos recibidos
let lineCount = 0;
parser.on('data', (line) => {
  lineCount++;
  const timestamp = new Date().toISOString().split('T')[1].split('.')[0];
  console.log(`[${timestamp}] #${lineCount}: "${line}"`);
  
  // Intentar parsear el peso
  const match = line.match(/ST,([GN][ST]),\s*([-+]?\d*\.?\d+)\s*KG/i);
  if (match) {
    console.log(`         → Peso: ${parseFloat(match[2])} kg (${match[1] === 'GS' ? 'Bruto' : 'Neto'})`);
  }
});

// Manejo de cierre
process.on('SIGINT', () => {
  console.log('\n\nCerrando conexión...');
  port.close();
});

