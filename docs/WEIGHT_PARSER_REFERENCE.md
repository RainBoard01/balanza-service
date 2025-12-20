# WeightParser - Referencia Rápida

## Códigos de Estado Soportados

| Código | Nombre     | Estable | Válido | Descripción                           | Acción Recomendada                    |
|--------|------------|---------|--------|---------------------------------------|---------------------------------------|
| `ST`   | Stable     | ✅      | ✅     | Peso OK, estable                      | Usar el valor directamente            |
| `US`   | Unstable   | ❌      | ✅     | Peso válido pero aún moviéndose       | Esperar a que se estabilice           |
| `OL`   | Overload   | ❌      | ❌     | Fuera de rango+ (sobrecarga)          | Reducir peso en la balanza            |
| `UL`   | Underload  | ❌      | ❌     | Fuera de rango- (por debajo de cero)  | Verificar sensor o calibración        |

## Tipos de Peso Soportados

| Código | Nombre | Descripción  |
|--------|--------|--------------|
| `GS`   | Gross  | Peso bruto   |
| `NT`   | Net    | Peso neto    |
| `TR`   | Tare   | Tara         |

## Unidades de Medida Soportadas

Las unidades se reciben en **MAYÚSCULAS** desde el stream:

- `KG` - Kilogramo
- `G` / `GR` - Gramo
- `LB` - Libra
- `OZ` - Onza
- `T` / `TON` - Tonelada métrica
- `MG` - Miligramo

## Formatos de Entrada Soportados

### Formato Completo (Recomendado)
```
ST,GS,    0.500KG
│  │      │     │
│  │      │     └─ Unidad
│  │      └─────── Valor numérico
│  └────────────── Tipo de peso (GS/NT/TR)
└───────────────── Estado (ST/US/OL/UL)
```

### Otros Formatos Compatibles
```
US,   3.456KG          (Sin tipo de peso)
GS,  10.000KG          (Sin estado, asume ST)
    7.890KG            (Solo valor y unidad)
```

## Estructura del Objeto Retornado

```javascript
{
  value: 0.5,           // Valor numérico
  unit: 'kg',           // Unidad (en minúsculas)
  stable: true,         // ¿Es estable?
  valid: true,          // ¿Es válido? (false para OL/UL)
  status: 'ST',         // Código de estado
  statusInfo: {
    name: 'Stable',
    description: 'Peso OK, estable'
  },
  type: 'GS',           // Tipo de peso
  typeInfo: {
    name: 'Gross',
    description: 'Peso bruto'
  },
  error: undefined,     // 'overload' o 'underload' si aplica
  raw: 'ST,GS,    0.500KG'  // Línea original
}
```

## Uso Básico

```javascript
const WeightParser = require('./src/weight-parser');

const parser = new WeightParser();

// Parsear una línea del stream
const result = parser.parse('ST,GS,    0.500KG');

if (result && result.valid) {
  if (result.stable) {
    console.log(`Peso estable: ${result.value} ${result.unit}`);
    // Usar el valor
  } else {
    console.log('Esperando estabilización...');
  }
} else if (result && result.error) {
  console.error(`Error: ${result.error}`);
  // Manejar error de overload/underload
}
```

## Detección de Errores

```javascript
const result = parser.parse(line);

if (!result) {
  console.error('No se pudo parsear la línea');
}

if (result && !result.valid) {
  switch (result.error) {
    case 'overload':
      console.error('⚠️ SOBRECARGA: Reducir peso');
      break;
    case 'underload':
      console.error('⚠️ UNDERLOAD: Verificar sensor');
      break;
  }
}
```

## Conversión de Unidades

```javascript
// Convertir 1 kg a gramos
const grams = WeightParser.convert(1, 'kg', 'g');
console.log(grams); // 1000

// Convertir 16 oz a libras
const pounds = WeightParser.convert(16, 'oz', 'lb');
console.log(pounds); // ~1
```

## Flujo de Trabajo Recomendado

1. **Leer línea del stream** (en mayúsculas como viene)
2. **Parsear con `parser.parse()`**
3. **Verificar `result.valid`**
   - Si es `false`, verificar `result.error`
4. **Si es válido, verificar `result.stable`**
   - Si es `true`, usar el valor
   - Si es `false`, esperar a próxima lectura
5. **Usar `result.type`** para distinguir entre bruto/neto/tara

## Ejemplo: Filtrar Solo Valores Estables y Netos

```javascript
const stream = [
  'US,GS,    0.125KG',
  'US,NT,    0.245KG',
  'ST,NT,    0.500KG',  // ✅ Este
  'ST,GS,    0.750KG',
  'ST,NT,    0.510KG',  // ✅ Este
];

stream.forEach(line => {
  const result = parser.parse(line);
  
  if (result && result.valid && result.stable && result.type === 'NT') {
    console.log(`✅ Peso neto estable: ${result.value} ${result.unit}`);
    // Enviar a la base de datos o API
  }
});
```

## Información de Configuración

```javascript
// Obtener todos los códigos de estado soportados
const statusCodes = parser.getStatusCodes();

// Obtener todos los tipos de peso soportados
const weightTypes = parser.getWeightTypes();

// Obtener todas las unidades soportadas
const units = parser.getSupportedUnits();
```

## Pruebas

Ejecutar el script de pruebas completo:

```bash
node scripts/test-parser.js
```

## Notas Importantes

- ✅ El stream envía los datos en **MAYÚSCULAS**
- ✅ El parser maneja espacios antes y después de los valores
- ✅ Los valores negativos están soportados
- ✅ El parser es tolerante a formatos incompletos
- ⚠️ Los valores con `valid: false` (OL/UL) **no deben usarse** para pesaje
- ⚠️ Los valores con `stable: false` (US) pueden usarse pero están en movimiento

