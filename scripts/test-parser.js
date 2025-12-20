/**
 * Script de prueba para el WeightParser con todos los códigos soportados
 * 
 * Ejecutar con: node scripts/test-parser.js
 */

const WeightParser = require('../src/weight-parser');

// Crear una instancia del parser
const parser = new WeightParser();

console.log('=== TEST DE WEIGHT PARSER ===\n');

// Mostrar información de configuración
console.log('📋 CÓDIGOS DE ESTADO SOPORTADOS:');
const statusCodes = parser.getStatusCodes();
for (const [code, info] of Object.entries(statusCodes)) {
  console.log(`   ${code}: ${info.name} - ${info.description}`);
}

console.log('\n📦 TIPOS DE PESO SOPORTADOS:');
const weightTypes = parser.getWeightTypes();
for (const [code, info] of Object.entries(weightTypes)) {
  console.log(`   ${code}: ${info.name} - ${info.description}`);
}

console.log('\n⚖️  UNIDADES SOPORTADAS:');
console.log(`   ${parser.getSupportedUnits().join(', ')}`);

console.log('\n\n=== PRUEBAS DE PARSEO ===\n');

// Casos de prueba con diferentes formatos
const testCases = [
  // Formato completo con diferentes estados
  'ST,GS,    0.000KG',
  'ST,NT,   12.345KG',
  'US,GS,    5.678KG',
  'OL,GS,    0.000KG',
  'UL,GS,   -0.001KG',
  
  // Con tara
  'ST,TR,    2.500KG',
  
  // Diferentes unidades
  'ST,GS,  150.500G',
  'ST,NT,   10.500LB',
  'ST,GS,  256.000OZ',
  'ST,GS,    1.500T',
  'ST,NT,  500.000MG',
  
  // Formatos alternativos
  'US,   3.456KG',
  'GS,  10.000KG',
  '    7.890KG',
  
  // Casos especiales
  'ST,GS,    0.000KG  ',  // con espacios al final
  'OL,NT, 9999.999KG',    // sobrecarga con neto
  'UL,TR,   -1.000KG',    // underload con tara
  
  // Valores negativos
  'ST,GS,   -0.500KG',
  
  // Sin espacios
  'ST,GS,10.5KG',
  
  // Formato inválido (para probar robustez)
  'INVALID_DATA',
  'ABC123XYZ',
  '   ',
];

testCases.forEach((testCase, index) => {
  console.log(`Test #${index + 1}: "${testCase}"`);
  const result = parser.parse(testCase);
  
  if (result) {
    console.log('   ✅ Parseado exitosamente:');
    console.log(`      Valor: ${result.value} ${result.unit}`);
    console.log(`      Estado: ${result.status} (${result.statusInfo.name}) - ${result.statusInfo.description}`);
    console.log(`      Tipo: ${result.type} (${result.typeInfo.name}) - ${result.typeInfo.description}`);
    console.log(`      Estable: ${result.stable ? 'Sí' : 'No'}`);
    console.log(`      Válido: ${result.valid ? 'Sí' : 'No'}`);
    if (result.error) {
      console.log(`      ⚠️  ERROR: ${result.error.toUpperCase()}`);
    }
  } else {
    console.log('   ❌ No se pudo parsear');
  }
  console.log('');
});

console.log('\n=== PRUEBAS DE CONVERSIÓN DE UNIDADES ===\n');

const conversionTests = [
  { value: 1, from: 'kg', to: 'g' },
  { value: 1000, from: 'g', to: 'kg' },
  { value: 1, from: 'kg', to: 'lb' },
  { value: 1, from: 'lb', to: 'kg' },
  { value: 16, from: 'oz', to: 'lb' },
  { value: 1, from: 't', to: 'kg' },
  { value: 1000, from: 'kg', to: 't' },
  { value: 1000000, from: 'mg', to: 'kg' },
];

conversionTests.forEach(test => {
  const result = WeightParser.convert(test.value, test.from, test.to);
  console.log(`${test.value} ${test.from} = ${result.toFixed(6)} ${test.to}`);
});

console.log('\n=== SIMULACIÓN DE FLUJO DE DATOS REAL ===\n');

// Simular un stream de datos como vendría de la balanza
const streamData = [
  'US,GS,    0.125KG',  // Inestable, poniendo algo
  'US,GS,    0.245KG',  // Aún inestable
  'US,GS,    0.498KG',  // Sigue moviéndose
  'ST,GS,    0.500KG',  // Estable!
  'ST,GS,    0.500KG',  // Confirmado
  'US,GS,    0.505KG',  // Se movió
  'ST,GS,    0.510KG',  // Estable nuevamente
];

console.log('Simulando lectura continua de la balanza:\n');
streamData.forEach((line, index) => {
  const result = parser.parse(line);
  if (result) {
    const icon = result.stable ? '✓' : '↻';
    const status = result.stable ? 'ESTABLE' : 'INESTABLE';
    console.log(`[${index + 1}] ${icon} ${status}: ${result.value} ${result.unit} (${result.type})`);
    
    if (result.stable) {
      console.log(`    → Valor listo para usar: ${result.value} ${result.unit}`);
    }
  }
});

console.log('\n=== CASOS DE ERROR ===\n');

const errorCases = [
  'OL,GS,    0.000KG',  // Sobrecarga
  'UL,GS,   -0.500KG',  // Por debajo de rango
];

errorCases.forEach(line => {
  const result = parser.parse(line);
  if (result) {
    console.log(`Entrada: "${line}"`);
    console.log(`   Estado: ${result.statusInfo.name}`);
    console.log(`   Descripción: ${result.statusInfo.description}`);
    console.log(`   Válido: ${result.valid ? 'Sí' : 'No'}`);
    if (result.error) {
      console.log(`   ⚠️  ACCIÓN REQUERIDA: ${result.error === 'overload' ? 'Reducir peso en la balanza' : 'Verificar sensor o calibración'}`);
    }
    console.log('');
  }
});

console.log('=== FIN DE PRUEBAS ===\n');

