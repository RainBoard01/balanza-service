/**
 * Script para listar los puertos seriales disponibles
 * Útil para identificar el puerto correcto de la balanza
 */

const { SerialPort } = require('serialport');

async function listPorts() {
  console.log('='.repeat(50));
  console.log('  Puertos Seriales Disponibles');
  console.log('='.repeat(50));
  console.log('');

  try {
    const ports = await SerialPort.list();
    
    if (ports.length === 0) {
      console.log('No se encontraron puertos seriales.');
      console.log('Asegúrate de que el adaptador USB-Serial esté conectado.');
      return;
    }

    ports.forEach((port, index) => {
      console.log(`[${index + 1}] ${port.path}`);
      if (port.manufacturer) console.log(`    Fabricante: ${port.manufacturer}`);
      if (port.serialNumber) console.log(`    Número de serie: ${port.serialNumber}`);
      if (port.pnpId) console.log(`    PnP ID: ${port.pnpId}`);
      if (port.vendorId) console.log(`    Vendor ID: ${port.vendorId}`);
      if (port.productId) console.log(`    Product ID: ${port.productId}`);
      console.log('');
    });

    console.log('Para cambiar el puerto, edita config.json y modifica serial.port');

  } catch (err) {
    console.error('Error al listar puertos:', err.message);
  }
}

listPorts();

