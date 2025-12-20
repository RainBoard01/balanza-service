/**
 * Script para desinstalar el servicio de Windows
 * Ejecutar con privilegios de administrador:
 * > node scripts/uninstall-service.js
 */

const path = require('path');
const Service = require('node-windows').Service;

// Ruta al script principal
const scriptPath = path.join(__dirname, '..', 'src', 'index.js');

// Crear objeto de servicio
const svc = new Service({
  name: 'BalanzaService',
  description: 'Servicio de lectura de balanza por puerto serial - Dipromar',
  script: scriptPath
});

// Eventos
svc.on('uninstall', function() {
  console.log('✅ Servicio desinstalado correctamente');
});

svc.on('stop', function() {
  console.log('✅ Servicio detenido');
});

svc.on('error', function(err) {
  console.error('❌ Error:', err);
});

console.log('='.repeat(50));
console.log('  Desinstalador del Servicio de Balanza');
console.log('='.repeat(50));
console.log('');

// Detener y desinstalar
console.log('Deteniendo y desinstalando servicio...');
svc.uninstall();

