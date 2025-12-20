/**
 * Script para instalar el servicio de Windows
 * Ejecutar con privilegios de administrador:
 * > node scripts/install-service.js
 */

const path = require('path');
const Service = require('node-windows').Service;

// Ruta al script principal
const scriptPath = path.join(__dirname, '..', 'src', 'index.js');

// Crear objeto de servicio
const svc = new Service({
  name: 'BalanzaService',
  description: 'Servicio de lectura de balanza por puerto serial - Dipromar',
  script: scriptPath,
  nodeOptions: [],
  workingDirectory: path.join(__dirname, '..'),
  allowServiceLogon: true,
  env: [
    {
      name: 'NODE_ENV',
      value: 'production'
    }
  ]
});

// Eventos
svc.on('install', function() {
  console.log('✅ Servicio instalado correctamente');
  console.log('Iniciando servicio...');
  svc.start();
});

svc.on('start', function() {
  console.log('✅ Servicio iniciado');
  console.log('\nWebSocket disponible en: ws://127.0.0.1:3333');
  console.log('HTTP (diagnóstico):      http://127.0.0.1:3333/health');
  console.log('\nPara verificar el estado, ejecuta:');
  console.log('  sc query BalanzaService');
  console.log('\nPara detener el servicio:');
  console.log('  sc stop BalanzaService');
  console.log('\nPara desinstalar:');
  console.log('  node scripts/uninstall-service.js');
});

svc.on('alreadyinstalled', function() {
  console.log('⚠️  El servicio ya está instalado');
  console.log('Si deseas reinstalar, primero desinstálalo con:');
  console.log('  node scripts/uninstall-service.js');
});

svc.on('invalidinstallation', function() {
  console.error('❌ Instalación inválida detectada');
});

svc.on('error', function(err) {
  console.error('❌ Error:', err);
});

// Verificar si se ejecuta como administrador
const isAdmin = process.platform === 'win32' && 
  (process.env.USERNAME === 'SYSTEM' || 
   require('child_process').execSync('net session', { stdio: 'pipe' }).toString().length > 0);

console.log('='.repeat(50));
console.log('  Instalador del Servicio de Balanza');
console.log('='.repeat(50));
console.log('');
console.log('Script a instalar:', scriptPath);
console.log('');

// Instalar el servicio
console.log('Instalando servicio...');
svc.install();

