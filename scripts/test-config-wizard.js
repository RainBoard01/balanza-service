/**
 * Script de prueba para el Config Wizard
 * Inicia un servidor WebSocket local que simula el servicio de balanza
 * con todos los nuevos campos de debugging
 * 
 * Ejecutar: node scripts/test-config-wizard.js
 * Luego abrir: build/config-wizard.html en el navegador
 */

const WebSocket = require('ws');

const wss = new WebSocket.Server({ port: 3333 });

console.log('🚀 Servidor WebSocket de prueba iniciado en ws://127.0.0.1:3333');
console.log('📄 Abre build/config-wizard.html en tu navegador para probar');
console.log('');

// Datos simulados para probar diferentes casos
const testSequences = [
  // Secuencia 1: Peso normal estabilizándose
  { value: 0.125, unit: 'kg', stable: false, valid: true, status: 'US', statusInfo: { name: 'Unstable', description: 'Peso válido pero aún moviéndose' }, type: 'GS', typeInfo: { name: 'Gross', description: 'Peso bruto' }, raw: 'US,GS,    0.125KG' },
  { value: 0.498, unit: 'kg', stable: false, valid: true, status: 'US', statusInfo: { name: 'Unstable', description: 'Peso válido pero aún moviéndose' }, type: 'GS', typeInfo: { name: 'Gross', description: 'Peso bruto' }, raw: 'US,GS,    0.498KG' },
  { value: 0.500, unit: 'kg', stable: true, valid: true, status: 'ST', statusInfo: { name: 'Stable', description: 'Peso OK, estable' }, type: 'GS', typeInfo: { name: 'Gross', description: 'Peso bruto' }, raw: 'ST,GS,    0.500KG' },
  { value: 0.500, unit: 'kg', stable: true, valid: true, status: 'ST', statusInfo: { name: 'Stable', description: 'Peso OK, estable' }, type: 'GS', typeInfo: { name: 'Gross', description: 'Peso bruto' }, raw: 'ST,GS,    0.500KG' },
  
  // Secuencia 2: Peso neto
  { value: 12.345, unit: 'kg', stable: true, valid: true, status: 'ST', statusInfo: { name: 'Stable', description: 'Peso OK, estable' }, type: 'NT', typeInfo: { name: 'Net', description: 'Peso neto' }, raw: 'ST,NT,   12.345KG' },
  { value: 12.345, unit: 'kg', stable: true, valid: true, status: 'ST', statusInfo: { name: 'Stable', description: 'Peso OK, estable' }, type: 'NT', typeInfo: { name: 'Net', description: 'Peso neto' }, raw: 'ST,NT,   12.345KG' },
  
  // Secuencia 3: Tara
  { value: 2.500, unit: 'kg', stable: true, valid: true, status: 'ST', statusInfo: { name: 'Stable', description: 'Peso OK, estable' }, type: 'TR', typeInfo: { name: 'Tare', description: 'Tara' }, raw: 'ST,TR,    2.500KG' },
  
  // Secuencia 4: Diferentes unidades
  { value: 150.5, unit: 'g', stable: true, valid: true, status: 'ST', statusInfo: { name: 'Stable', description: 'Peso OK, estable' }, type: 'GS', typeInfo: { name: 'Gross', description: 'Peso bruto' }, raw: 'ST,GS,  150.500G' },
  { value: 10.5, unit: 'lb', stable: true, valid: true, status: 'ST', statusInfo: { name: 'Stable', description: 'Peso OK, estable' }, type: 'NT', typeInfo: { name: 'Net', description: 'Peso neto' }, raw: 'ST,NT,   10.500LB' },
  { value: 256, unit: 'oz', stable: true, valid: true, status: 'ST', statusInfo: { name: 'Stable', description: 'Peso OK, estable' }, type: 'GS', typeInfo: { name: 'Gross', description: 'Peso bruto' }, raw: 'ST,GS,  256.000OZ' },
  
  // Secuencia 5: SOBRECARGA (OL)
  { value: 195.5, unit: 'kg', stable: false, valid: true, status: 'US', statusInfo: { name: 'Unstable', description: 'Peso válido pero aún moviéndose' }, type: 'GS', typeInfo: { name: 'Gross', description: 'Peso bruto' }, raw: 'US,GS,  195.500KG' },
  { value: 0, unit: 'kg', stable: false, valid: false, status: 'OL', statusInfo: { name: 'Overload', description: 'Fuera de rango+ (sobrecarga)' }, type: 'GS', typeInfo: { name: 'Gross', description: 'Peso bruto' }, error: 'overload', raw: 'OL,GS,    0.000KG' },
  { value: 0, unit: 'kg', stable: false, valid: false, status: 'OL', statusInfo: { name: 'Overload', description: 'Fuera de rango+ (sobrecarga)' }, type: 'GS', typeInfo: { name: 'Gross', description: 'Peso bruto' }, error: 'overload', raw: 'OL,GS,    0.000KG' },
  
  // Secuencia 6: Volver a normal
  { value: 145.2, unit: 'kg', stable: false, valid: true, status: 'US', statusInfo: { name: 'Unstable', description: 'Peso válido pero aún moviéndose' }, type: 'GS', typeInfo: { name: 'Gross', description: 'Peso bruto' }, raw: 'US,GS,  145.200KG' },
  { value: 145.0, unit: 'kg', stable: true, valid: true, status: 'ST', statusInfo: { name: 'Stable', description: 'Peso OK, estable' }, type: 'GS', typeInfo: { name: 'Gross', description: 'Peso bruto' }, raw: 'ST,GS,  145.000KG' },
  
  // Secuencia 7: UNDERLOAD (UL)
  { value: -0.5, unit: 'kg', stable: false, valid: false, status: 'UL', statusInfo: { name: 'Underload', description: 'Fuera de rango- (por debajo de cero)' }, type: 'GS', typeInfo: { name: 'Gross', description: 'Peso bruto' }, error: 'underload', raw: 'UL,GS,   -0.500KG' },
  { value: -0.5, unit: 'kg', stable: false, valid: false, status: 'UL', statusInfo: { name: 'Underload', description: 'Fuera de rango- (por debajo de cero)' }, type: 'GS', typeInfo: { name: 'Gross', description: 'Peso bruto' }, error: 'underload', raw: 'UL,GS,   -0.500KG' },
  
  // Secuencia 8: Volver a cero
  { value: 0, unit: 'kg', stable: true, valid: true, status: 'ST', statusInfo: { name: 'Stable', description: 'Peso OK, estable' }, type: 'GS', typeInfo: { name: 'Gross', description: 'Peso bruto' }, raw: 'ST,GS,    0.000KG' },
];

let currentIndex = 0;
let intervalId = null;
let statusIntervalId = null;

wss.on('connection', (ws) => {
  console.log('✅ Cliente conectado');
  
  // Enviar mensaje de bienvenida
  ws.send(JSON.stringify({
    type: 'welcome',
    data: {
      service: 'Balanza Service (TEST MODE)',
      version: '1.0.0-test'
    }
  }));
  
  // Enviar estado inicial
  setTimeout(() => {
    ws.send(JSON.stringify({
      type: 'status',
      data: {
        connected: true,
        hasData: true,
        port: 'COM3',
        baudRate: 9600,
        error: null
      }
    }));
  }, 500);
  
  // Iniciar envío periódico de connection_status (cada 1 segundo)
  statusIntervalId = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'connection_status',
        data: {
          connected: true,
          hasData: true,
          port: 'COM3',
          lastUpdate: new Date().toISOString(),
          error: null
        }
      }));
    }
  }, 1000);
  
  // Iniciar envío de datos simulados
  intervalId = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) {
      const weightData = testSequences[currentIndex];
      
      ws.send(JSON.stringify({
        type: 'weight',
        data: {
          ...weightData,
          timestamp: new Date().toISOString()
        }
      }));
      
      console.log(`📊 [${currentIndex + 1}/${testSequences.length}] ${weightData.status},${weightData.type} ${weightData.value} ${weightData.unit} | Stable:${weightData.stable} Valid:${weightData.valid}`);
      
      currentIndex = (currentIndex + 1) % testSequences.length;
      
      // Reset cuando completamos un ciclo
      if (currentIndex === 0) {
        console.log('🔄 Reiniciando secuencia...\n');
      }
    }
  }, 2000); // Enviar cada 2 segundos
  
  // Manejar mensajes del cliente
  ws.on('message', (message) => {
    try {
      const msg = JSON.parse(message);
      console.log(`📨 Mensaje recibido: ${msg.type}`);
      
      if (msg.type === 'pong') {
        // Cliente respondió al ping
      } else if (msg.type === 'get_status') {
        ws.send(JSON.stringify({
          type: 'status',
          data: {
            connected: true,
            port: 'COM3',
            baudRate: 9600,
            error: null
          }
        }));
      } else if (msg.type === 'get_weight') {
        const weightData = testSequences[currentIndex];
        ws.send(JSON.stringify({
          type: 'weight',
          data: {
            ...weightData,
            timestamp: new Date().toISOString()
          }
        }));
      }
    } catch (e) {
      console.error('❌ Error parseando mensaje:', e.message);
    }
  });
  
  ws.on('close', () => {
    console.log('❌ Cliente desconectado');
    if (intervalId) {
      clearInterval(intervalId);
    }
    if (statusIntervalId) {
      clearInterval(statusIntervalId);
    }
  });
  
  ws.on('error', (error) => {
    console.error('❌ Error WebSocket:', error.message);
  });
});

// Heartbeat cada 30 segundos
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'ping',
        data: {
          timestamp: Date.now()
        }
      }));
    }
  });
}, 30000);

console.log('ℹ️  Presiona Ctrl+C para detener el servidor\n');

